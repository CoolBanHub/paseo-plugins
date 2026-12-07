import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  DSH_DEFAULT_PERMISSION,
  ISSUE_STATUS_VALUES,
  isDshProvider,
  type BotValues,
  type ChatBinding,
} from "../shared/settings.ts";
import type { LarkMessageEvent } from "./lark-events.ts";
import { parseLarkJson, readMessageDetail, readRawContent, resolveLarkCli, type LarkPayload, type MessageDetail } from "./lark.ts";
import { sanitizeTopicText } from "./format.ts";
import type { IssueClassification } from "./issue-classifier.ts";
import type { LocalModelConfig } from "./local-model.ts";
import type { SessionPaseoApi, SessionWorkspaceHandle } from "./sessions.ts";
import { collectImageKeys, downloadMessageResource } from "./media.ts";

const execFileAsync = promisify(execFile);
const CLI_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const CLI_MAX_BUFFER = 8 * 1024 * 1024;
const ISSUE_TIME_ZONE = "Asia/Shanghai";
const MAX_RECORDS = 1_000;
const ACTIVITY_WRITE_MS = 10 * 60_000;
const RECORD_STORE_VERSION = 1;
/** Attachment column the topic media is appended to. */
export const ISSUE_ATTACHMENT_FIELD = "附件";
/** Feishu caps one attachment cell at 50 files. */
const MAX_ATTACHMENT_FILES = 50;
/** Images per message we are willing to mirror into the ledger. */
const MAX_IMAGES_PER_MESSAGE = 9;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Status order matters for the flow, not for the API: the ledger is a single
 * select. "已修复" means the fix was accepted; "已发布" means it is live.
 * Those are deliberately different states — a fix is not a release.
 */
export const ISSUE_STATUSES = ISSUE_STATUS_VALUES;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const ISSUE_TYPES = ["问题", "需求", "咨询"] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

/**
 * Provider/model for the issue AI passes (classify + status review). Dedicated
 * fields win; when unset both AI passes follow the binding's main model.
 */
export function issueAiModelChoice(binding: ChatBinding): { provider: string; model: string } {
  return binding.issueAiProvider
    ? { provider: binding.issueAiProvider, model: binding.issueAiModel }
    : { provider: binding.provider, model: binding.model };
}

/**
 * agents.create() config for a tracking AI one-shot. The dedicated
 * `issueAi*` fields override the binding's main agent for this pass; when
 * they are empty the binding's values are used for the same provider, and
 * dsh otherwise falls back to its documented defaults (deepest effort and
 * full access). Without this, dsh helpers were created with the provider
 * defaults (no explicit effort, workspace-write) and did not match the main
 * agent configured in the binding editor.
 */
export function issueAiHelperConfig(
  binding: ChatBinding,
  provider: string,
): {
  provider: string;
  thinkingOptionId?: string;
  modeId?: string;
  providerOptions?: Record<string, unknown>;
} {
  const config: {
    provider: string;
    thinkingOptionId?: string;
    modeId?: string;
    providerOptions?: Record<string, unknown>;
  } = { provider };
  const sameProvider =
    provider.split("/", 1)[0] === binding.provider.split("/", 1)[0];
  const thinking =
    binding.issueAiThinkingOptionId.trim() ||
    (sameProvider ? binding.thinkingOptionId.trim() : "");
  const permission =
    binding.issueAiPermission.trim() ||
    (sameProvider ? binding.permission.trim() : "");
  if (isDshProvider(provider)) {
    config.thinkingOptionId = thinking || "max";
    config.providerOptions = {
      paseo_dsh_permission_preset: permission || DSH_DEFAULT_PERMISSION,
    };
    return config;
  }
  if (thinking) config.thinkingOptionId = thinking;
  if (permission) config.modeId = permission;
  return config;
}

/**
 * Where a tracking AI pass runs (classification, consultation review,
 * acceptance review). With `local` the pass is one plain request to the
 * local endpoint; otherwise a throwaway agent on a Paseo provider inside the
 * chat's helper workspace.
 */
export type IssueAiTarget =
  | {
      local: LocalModelConfig;
      /** Injectable for tests; defaults to the global fetch. */
      fetchImpl?: typeof fetch;
      paseo?: undefined;
      workspace?: undefined;
      provider?: undefined;
      cwd?: undefined;
      thinkingOptionId?: undefined;
      modeId?: undefined;
      providerOptions?: undefined;
    }
  | {
      local?: undefined;
      fetchImpl?: undefined;
      paseo: SessionPaseoApi;
      /** Topic workspace; helpers never create a standalone workspace. */
      workspace?: SessionWorkspaceHandle | null;
      /** Resolved provider id in `provider/model` form. */
      provider: string;
      cwd: string;
      /** dsh reasoning effort; omitted for providers without one. */
      thinkingOptionId?: string;
      /** Provider mode (non-dsh permission); omitted when unset. */
      modeId?: string;
      /** Provider-specific feature values (dsh permission preset). */
      providerOptions?: Record<string, unknown>;
    };

/**
 * Cheap first-pass classification for topic titles. It is deliberately local
 * (no model call) and only fills an empty type; humans can correct it via the
 * Base or `/issue type`.
 */
export function classifyIssueType(text: string): IssueType {
  const value = text.toLowerCase();
  const count = (haystack: string, words: readonly string[], weight = 1): number =>
    words.reduce((score, word) => score + (haystack.includes(word) ? weight : 0), 0);
  const problem = count(
    value,
    [
      "bug",
      "报错",
      "异常",
      "错误",
      "失败",
      "无法",
      "不能",
      "不显示",
      "没有",
      "不足",
      "闪退",
      "崩溃",
      "卡顿",
      "掉线",
      "不对",
      "有误",
      "重复",
      "驳回",
      "锁单",
      "少了",
      "缺失",
      "未",
      "禁止",
    ],
    2,
  ) + count(value, ["问题", "故障", "退款", "申诉"], 1);
  // "不显示/没有显示" is a bug phrase, not a requirement to add a display.
  const requirementText = value.replace(/不显示|没有显示|未显示/gu, "");
  const requirement = count(requirementText, ["改为", "改成"], 3) + count(
    requirementText,
    [
      "新增",
      "增加",
      "加个",
      "加一个",
      "支持",
      "希望",
      "优化",
      "建议",
      "调整",
      "能否",
      "可否",
      "需要",
      "功能",
      "不用",
      "无需",
      "接入",
    ],
    2,
  ) + count(requirementText, ["页面", "显示", "评价", "原因", "恢复", "使用"], 1);
  const question = count(value, ["怎么", "如何", "为什么", "咨询"], 2) + (/[?？]/u.test(value) ? 2 : 0);
  if (problem === 0 && question > 0 && question > requirement + 1) return "咨询";
  if (problem === 0 && requirement === 0 && question > 0) return "咨询";
  return requirement > problem ? "需求" : "问题";
}

export const ISSUE_TABLE_NAME = "问题与需求";
const DEFAULT_BASE_NAME = "问题跟踪";
const OPEN_STATUSES: IssueStatus[] = ["待处理", "处理中", "待验收", "已修复"];
/** `skipped` reason for a topic whose root the sender recalled. */
const WITHDRAWN_REASON = "话题根消息已撤回";

function isTerminalStatus(
  status: IssueStatus | null | undefined,
): status is "已修复" | "已发布" | "已关闭" {
  return status === "已修复" || status === "已发布" || status === "已关闭";
}

export const ISSUE_FIELD_NAMES = [
  "标题",
  "状态",
  "类型",
  "提出人",
  "提出人ID",
  "群",
  "群ID",
  "根消息ID",
  "话题ID",
  "最近进展",
  "附件",
  "处理人",
  "Paseo 会话",
  "最后活跃",
  "是否跟踪",
  "验收人",
  "验收时间",
  "创建时间",
  "更新时间",
] as const;

/** Fixed schema used by `base +base-create --fields`. */
export const ISSUE_FIELD_DEFINITIONS: Record<string, unknown>[] = [
  { type: "text", name: "标题" },
  {
    type: "select",
    name: "状态",
    multiple: false,
    options: [
      { name: "待处理", hue: "Blue" },
      { name: "处理中", hue: "Orange" },
      { name: "待验收", hue: "Yellow" },
      { name: "已修复", hue: "Green" },
      { name: "已发布", hue: "Purple" },
      { name: "已关闭", hue: "Gray" },
    ],
  },
  {
    type: "select",
    name: "类型",
    multiple: false,
    options: [
      { name: "问题", hue: "Red" },
      { name: "需求", hue: "Blue" },
      { name: "咨询", hue: "Gray" },
    ],
  },
  { type: "user", name: "提出人", multiple: false },
  { type: "text", name: "提出人ID" },
  { type: "text", name: "群" },
  { type: "text", name: "群ID" },
  { type: "text", name: "根消息ID" },
  { type: "text", name: "话题ID" },
  { type: "text", name: "最近进展" },
  { type: "attachment", name: "附件" },
  { type: "user", name: "处理人", multiple: false },
  { type: "text", name: "Paseo 会话" },
  { type: "datetime", name: "最后活跃", style: { format: "yyyy-MM-dd HH:mm" } },
  { type: "checkbox", name: "是否跟踪" },
  { type: "user", name: "验收人", multiple: false },
  { type: "datetime", name: "验收时间", style: { format: "yyyy-MM-dd HH:mm" } },
  { type: "created_at", name: "创建时间" },
  { type: "updated_at", name: "更新时间", style: { format: "yyyy/MM/dd HH:mm" } },
];

export const issueBaseConfigSchema = z.object({
  version: z.number().default(1),
  baseToken: z.string().min(1),
  tableId: z.string().min(1),
  baseUrl: z.string().default(""),
  name: z.string().default(DEFAULT_BASE_NAME),
  createdAt: z.number().default(0),
});
export type IssueBaseConfig = z.output<typeof issueBaseConfigSchema>;

/** Per-chat auto-created Base coordinates; explicit binding fields win. */
const baseStoreEnvelopeSchema = z.object({
  version: z.number().default(1),
  bases: z.record(z.string(), z.unknown()).default({}),
});

const issueRecordSchema = z.object({
  recordId: z.string().min(1),
  chatId: z.string().min(1),
  rootMessageId: z.string().min(1),
  threadId: z.string().nullable().default(null),
  requesterOpenId: z.string().nullable().default(null),
  title: z.string().default(""),
  status: z.enum(ISSUE_STATUSES).default("待处理"),
  /** Base that owns this record; survives a later binding re-point. */
  baseToken: z.string().default(""),
  tableId: z.string().default(""),
  lastActiveAt: z.number().default(0),
  messageCount: z.number().default(1),
  /** Message ids whose media was already appended to the 附件 column. */
  mediaSynced: z.array(z.string()).default([]),
  updatedAt: z.number().default(0),
  /**
   * When the plugin registered the topic (ms); near the root's send time for
   * topics recorded live. Unset for rows only rediscovered in the Base.
   */
  createdAt: z.number().optional(),
});
export type IssueRecord = z.output<typeof issueRecordSchema>;

const skippedTopicSchema = z.object({
  chatId: z.string().min(1),
  topicKey: z.string().min(1),
  reason: z.string().default(""),
  at: z.number().default(0),
  /**
   * Set aside as a pure consultation rather than rejected: no record until
   * the discussion turns into a problem or a change request.
   */
  consultation: z.boolean().default(false),
});
type SkippedTopic = z.output<typeof skippedTopicSchema>;

const recordStoreEnvelopeSchema = z.object({
  version: z.number().default(RECORD_STORE_VERSION),
  records: z.array(z.unknown()).default([]),
  skipped: z.array(z.unknown()).default([]),
});

export interface IssueQueryItem {
  recordId: string;
  title: string;
  status: IssueStatus;
  type: string;
  lastActive: string;
  progress: string;
  url: string;
}

export interface IssueQueryResult {
  items: IssueQueryItem[];
  total: number;
  error: string | null;
}

export interface IssueTrackerOptions {
  readValues: () => Promise<BotValues>;
  /** Topic → record mapping; omitted keeps the mapping in memory only. */
  storePath?: string;
  /**
   * Per-chat auto-created Base coordinates (`{ bases: { chatId: config } }`).
   * Explicit binding fields win; this file keeps auto-created tables usable
   * before the settings screen saves them.
   */
  baseStorePath?: string;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
  /** Injectable lark-cli runner for tests. */
  run?: (cliPath: string, args: string[], label: string) => Promise<LarkPayload>;
  /** Injectable raw message reader (attachment sync); defaults to lark.ts. */
  readRaw?: (cliPath: string, messageId: string) => Promise<Record<string, unknown> | null>;
  /** Injectable thread-root reader (media backfill); defaults to lark.ts. */
  readRoot?: (cliPath: string, messageId: string) => Promise<MessageDetail | null>;
  /** Injectable media downloader (attachment sync); defaults to media.ts. */
  download?: (options: {
    cliPath: string;
    messageId: string;
    fileKey: string;
    type: "image" | "file";
    maxBytes?: number;
  }) => Promise<{ bytes: Buffer; extension: string }>;
  /** Optional one-shot model gate; null means fall back to keyword/track all. */
  classify?: (input: {
    text: string;
    binding: ChatBinding;
    values: BotValues;
    topicKey: string;
  }) => Promise<IssueClassification | null>;
}

export interface IssueTracker {
  /** Record every new topic root; no agent turn is started here. */
  observe(event: LarkMessageEvent, binding: ChatBinding, values?: BotValues): void;
  /** First @ in a topic: 待处理 → 处理中 (never reopens a closed item). */
  markWorking(event: LarkMessageEvent, binding: ChatBinding, values?: BotValues): void;
  /** Force-register the current topic, bypassing the AI gate; `type` skips the keyword classifier too. */
  registerTopic(
    event: LarkMessageEvent,
    binding: ChatBinding,
    values?: BotValues,
    options?: { type?: IssueType },
  ): Promise<IssueRecord | null>;
  /** A turn finished: update the progress column, leave the status alone. */
  updateProgress(input: {
    chatId: string;
    topicKey: string;
    summary: string | null;
    agentId?: string | null;
    values?: BotValues;
  }): void;
  /** Agent/helper says the fix is done: move to 待验收. */
  markDone(input: {
    chatId: string;
    topicKey: string;
    summary: string | null;
    agentId?: string | null;
    values?: BotValues;
  }): Promise<IssueRecord | null>;
  accept(recordId: string, operatorOpenId: string, values?: BotValues): Promise<IssueRecord | null>;
  reject(
    recordId: string,
    operatorOpenId: string,
    note: string | null,
    values?: BotValues,
  ): Promise<IssueRecord | null>;
  release(recordId: string, operatorOpenId: string, values?: BotValues): Promise<IssueRecord | null>;
  /**
   * Re-read the authoritative Base status before a card action runs. Returns
   * null when the record is unknown or the Base cannot be read (fail closed),
   * so callers do not act on a potentially stale local mapping.
   */
  statusFor(recordId: string, values?: BotValues): Promise<IssueStatus | null>;
  close(recordId: string, operatorOpenId: string, reason: string | null, values?: BotValues): Promise<IssueRecord | null>;
  /**
   * The sender recalled a topic root: its record is deleted from the Base and
   * the topic is set aside so nothing re-registers it. "none" when the topic
   * has no record, "kept" when the Base shows the record as finished
   * (已修复/已发布/已关闭): recalling a message must not erase finished work.
   * Rejects when the Base cannot be read or the delete fails, so the caller
   * can retry instead of leaving a half-removed record.
   */
  withdraw(input: {
    chatId: string;
    rootMessageId: string;
    values?: BotValues;
  }): Promise<"none" | "kept" | "deleted">;
  /**
   * Roots of the records that are still open, with the time each was
   * registered: what the recall watch reads to notice a recalled root.
   */
  openRecords(): Array<{ chatId: string; rootMessageId: string; registeredAt: number }>;
  query(
    chatId: string,
    filter: "open" | "mine" | "pending" | "all",
    senderId: string,
    values?: BotValues,
  ): Promise<IssueQueryResult>;
  recordFor(recordId: string): IssueRecord | null;
  recordForTopic(chatId: string, topicKey: string): IssueRecord | null;
  /**
   * True when the topic was classified as a consultation and therefore has
   * no record. Such a topic stays out of the ledger until it is registered
   * with a 问题/需求 type (see `registerTopic`).
   */
  isConsultation(chatId: string, topicKey: string): boolean;
  /** The one ledger for this chat (binding config first, auto-created next). */
  config(chatId: string, values?: BotValues): Promise<IssueBaseConfig | null>;
  /** Create the fixed ledger with the bot identity and grant chat access. */
  createBase(values: BotValues, chatIds?: string[]): Promise<IssueBaseConfig>;
  /** Validate that a chat's table has every required field. */
  verifyBase(values: BotValues, chatId: string): Promise<{ ok: boolean; missing: string[] }>;
  /** Fill 类型 for records that have none; -1 means the chat has no ledger. */
  backfillTypes(values: BotValues, chatId: string): Promise<number>;
  /** Human correction for one record's type. */
  setType(recordId: string, type: string, values?: BotValues): Promise<IssueRecord | null>;
  /** Unlink an auto-created Base from this chat; the Feishu Base is untouched. */
  forgetBase(chatId: string): void;
  flush(): void;
}

function defaultLog(message: string, detail?: unknown): void {
  console.log("[lark-bot] " + message, detail === undefined ? "" : detail);
}

function clip(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit - 1) + "…" : flat;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Base datetime cell value in the tenant's configured time zone. */
export function formatIssueDateTime(ms: number, timeZone = ISSUE_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

type JsonFileResult =
  | { status: "missing" }
  | { status: "ok"; data: unknown }
  | { status: "corrupt"; reason: string }
  | { status: "io-error"; reason: string };

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function readJsonFile(path: string | undefined): JsonFileResult {
  if (!path) return { status: "missing" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return { status: "missing" };
    return { status: "io-error", reason: errorDetail(error) };
  }
  try {
    return { status: "ok", data: JSON.parse(text) as unknown };
  } catch (error) {
    return { status: "corrupt", reason: errorDetail(error) };
  }
}

/** Rename a corrupt store file aside so a subsequent save never overwrites it. */
function backupCorruptFile(path: string, timestamp: number): string | null {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const suffix = attempt === 0 ? String(timestamp) : `${timestamp}-${attempt}`;
    const target = `${path}.corrupt-${suffix}`;
    if (existsSync(target)) continue;
    try {
      renameSync(path, target);
      return target;
    } catch {
      return null;
    }
  }
  return null;
}

function writeJsonAtomic(path: string | undefined, value: unknown): void {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // The caller logs; a failed store write must not break chat handling.
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Extract a useful message from lark-cli's JSON error or raw output. */
function payloadError(payload: LarkPayload, stderr: string, stdout: string): string {
  const message = payload.error?.message;
  if (message) return payload.error?.hint ? `${message} — ${payload.error.hint}` : message;
  return stderr.trim() || stdout.trim() || "lark-cli 无输出";
}

function recordIdOf(payload: LarkPayload): string | null {
  const data = payload.data as Record<string, unknown> | undefined;
  const ids = data?.record_id_list;
  if (Array.isArray(ids) && typeof ids[0] === "string") return ids[0];
  return null;
}

function baseCoordinates(payload: LarkPayload): { baseToken: string; baseUrl: string; tableId: string | null } {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const base = (data.base ?? {}) as Record<string, unknown>;
  const table = (data.table ?? {}) as Record<string, unknown>;
  const token =
    (typeof base.base_token === "string" && base.base_token) ||
    (typeof data.base_token === "string" && data.base_token) ||
    "";
  const url = (typeof base.url === "string" && base.url) || "";
  const tableId =
    (typeof table.id === "string" && table.id) ||
    (typeof data.table_id === "string" && data.table_id) ||
    (typeof data.default_table_id === "string" && data.default_table_id) ||
    null;
  return { baseToken: token, baseUrl: url, tableId };
}

function parseRecordMatrix(payload: LarkPayload): {
  fields: string[];
  rows: unknown[][];
  ids: string[];
  hasMore: boolean;
} {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const fields = Array.isArray(data.fields) ? data.fields.filter((item): item is string => typeof item === "string") : [];
  const rows = Array.isArray(data.data)
    ? data.data.filter((row): row is unknown[] => Array.isArray(row))
    : [];
  const ids = Array.isArray(data.record_id_list)
    ? data.record_id_list.filter((id): id is string => typeof id === "string")
    : [];
  return { fields, rows, ids, hasMore: data.has_more === true };
}

function cell(row: unknown[], fields: string[], name: string): unknown {
  const index = fields.indexOf(name);
  return index >= 0 ? row[index] : undefined;
}

function cellText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map((entry) => cellText(entry)).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.name === "string") return record.name;
    if (typeof record.id === "string") return record.id;
  }
  return "";
}

function cellStatus(value: unknown): IssueStatus {
  const text = cellText(value);
  return (ISSUE_STATUSES as readonly string[]).includes(text) ? (text as IssueStatus) : "待处理";
}

/**
 * Owns the "topic → Base record" lifecycle. It never starts an agent; the
 * dispatcher calls observe() for every bound-chat message and markWorking()
 * only when an @ actually queues a turn.
 */
export function createIssueTracker(options: IssueTrackerOptions): IssueTracker {
  const now = options.now ?? Date.now;
  const log = options.log ?? defaultLog;
  const run =
    options.run ??
    (async (cliPath: string, args: string[], label: string): Promise<LarkPayload> => {
      try {
        const { stdout, stderr } = await execFileAsync(cliPath, args, {
          timeout: args.includes("+base-create") ? CREATE_TIMEOUT_MS : CLI_TIMEOUT_MS,
          maxBuffer: CLI_MAX_BUFFER,
        });
        const payload = parseLarkJson(stdout);
        if (payload?.ok === true) return payload;
        throw new Error(`${label}失败：${payload ? payloadError(payload, stderr, stdout) : stderr.trim() || "lark-cli 无输出"}`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(label)) throw error;
        throw new Error(`${label}失败：${errorDetail(error)}`);
      }
    });

  const records = new Map<string, IssueRecord>();
  const byThread = new Map<string, IssueRecord>();
  const byRoot = new Map<string, IssueRecord>();
  const byRecord = new Map<string, IssueRecord>();
  /** In-flight topic registrations keyed by chatId:rootMessageId and chatId:threadId. */
  const creating = new Map<string, Promise<IssueRecord | null>>();
  const lastActivityWrite = new Map<string, number>();
  const backfilledChats = new Set<string>();
  const backfillInFlight = new Set<string>();
  const skipped = new Map<string, SkippedTopic>();
  /** Tables whose 附件 column was checked (and created when missing). */
  const attachmentFieldChecked = new Set<string>();
  /** recordId:messageId pairs currently uploading, to keep sync single-shot. */
  const mediaInFlight = new Set<string>();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let storeWriteBlocked = false;
  let warnedMissingBase = false;
  const readRaw = options.readRaw ?? readRawContent;
  const download = options.download ?? downloadMessageResource;

  function quarantineCorruptStore(path: string, label: string, reason: string): boolean {
    const backup = backupCorruptFile(path, now());
    if (backup) {
      log(`${label}损坏，已备份后重置`, { path, backup, reason });
      return true;
    }
    log(`${label}损坏且备份失败，已禁止覆盖原文件`, { path, reason });
    return false;
  }

  function loadRecordStore(): void {
    const path = options.storePath;
    const raw = readJsonFile(path);
    if (raw.status === "missing") return;
    if (raw.status === "io-error") {
      storeWriteBlocked = true;
      log("读取问题记录文件失败，已禁止覆盖保存", { path, reason: raw.reason });
      return;
    }
    if (raw.status === "corrupt") {
      if (path && !quarantineCorruptStore(path, "问题记录文件", raw.reason)) {
        storeWriteBlocked = true;
      }
      return;
    }
    const envelope = recordStoreEnvelopeSchema.safeParse(raw.data);
    if (!envelope.success || envelope.data.version !== RECORD_STORE_VERSION) {
      const reason = envelope.success
        ? `不支持的存储版本：${envelope.data.version}`
        : envelope.error.issues[0]?.message ?? "顶层结构无效";
      if (path && !quarantineCorruptStore(path, "问题记录文件", reason)) {
        storeWriteBlocked = true;
      }
      return;
    }
    let droppedRecords = 0;
    const validRecords: IssueRecord[] = [];
    for (const item of envelope.data.records) {
      const parsed = issueRecordSchema.safeParse(item);
      if (parsed.success) validRecords.push(parsed.data);
      else droppedRecords += 1;
    }
    let droppedSkipped = 0;
    const validSkipped: Array<z.output<typeof skippedTopicSchema>> = [];
    for (const item of envelope.data.skipped) {
      const parsed = skippedTopicSchema.safeParse(item);
      if (parsed.success) validSkipped.push(parsed.data);
      else droppedSkipped += 1;
    }
    if (droppedRecords > 0 || droppedSkipped > 0) {
      log("问题记录文件包含无效条目，已跳过损坏项并保留其余记录", {
        path,
        droppedRecords,
        droppedSkipped,
      });
    }
    for (const record of validRecords.slice(-MAX_RECORDS)) {
      register(record, false);
    }
    for (const entry of validSkipped.slice(-MAX_RECORDS)) {
      skipped.set(`${entry.chatId}:${entry.topicKey}`, entry);
    }
  }

  loadRecordStore();

  function register(record: IssueRecord, persist = true): void {
    records.set(record.recordId, record);
    byRecord.set(record.recordId, record);
    if (record.threadId) byThread.set(record.threadId, record);
    byRoot.set(record.rootMessageId, record);
    if (records.size > MAX_RECORDS) {
      const oldest = records.keys().next().value;
      if (oldest && oldest !== record.recordId) {
        const removed = records.get(oldest);
        records.delete(oldest);
        if (removed) {
          byRecord.delete(removed.recordId);
          byRoot.delete(removed.rootMessageId);
          if (removed.threadId) byThread.delete(removed.threadId);
        }
      }
    }
    if (persist) scheduleSave();
  }

  /** Drop one record from every in-memory index; the Base row is untouched. */
  function forget(record: IssueRecord): void {
    records.delete(record.recordId);
    byRecord.delete(record.recordId);
    // A re-created row may already own the root/thread index entries.
    if (byRoot.get(record.rootMessageId) === record) byRoot.delete(record.rootMessageId);
    if (record.threadId && byThread.get(record.threadId) === record) byThread.delete(record.threadId);
    lastActivityWrite.delete(record.recordId);
    scheduleSave();
  }

  function scheduleSave(): void {
    if (!options.storePath || storeWriteBlocked || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, 300);
    saveTimer.unref?.();
  }

  function flush(): void {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!options.storePath || storeWriteBlocked) return;
    writeJsonAtomic(options.storePath, {
      version: RECORD_STORE_VERSION,
      records: [...records.values()].slice(-MAX_RECORDS),
      skipped: [...skipped.values()].slice(-MAX_RECORDS),
    });
  }

  function find(chatId: string, topicKey: string): IssueRecord | null {
    for (const record of [byThread.get(topicKey), byRoot.get(topicKey), byRecord.get(topicKey)]) {
      if (record && record.chatId === chatId) return record;
    }
    return null;
  }

  function isSkipped(chatId: string, keys: Array<string | null | undefined>): boolean {
    return keys.some((key) => key && skipped.has(`${chatId}:${key}`));
  }

  function markSkipped(
    chatId: string,
    keys: Array<string | null | undefined>,
    reason: string,
    consultation = false,
  ): void {
    const at = now();
    for (const key of keys) {
      if (key) skipped.set(`${chatId}:${key}`, { chatId, topicKey: key, reason, at, consultation });
    }
    while (skipped.size > MAX_RECORDS) {
      const oldest = skipped.keys().next().value;
      if (!oldest) break;
      skipped.delete(oldest);
    }
    scheduleSave();
  }

  function isConsultation(chatId: string, topicKey: string): boolean {
    return skipped.get(`${chatId}:${topicKey}`)?.consultation === true;
  }

  function clearSkipped(chatId: string, keys: Array<string | null | undefined>): void {
    let changed = false;
    for (const key of keys) {
      if (key && skipped.delete(`${chatId}:${key}`)) changed = true;
    }
    if (changed) scheduleSave();
  }

  function allForChat(chatId: string): IssueRecord[] {
    return [...records.values()].filter((record) => record.chatId === chatId);
  }

  async function valuesFor(values?: BotValues): Promise<BotValues> {
    return values ?? options.readValues();
  }

  async function cliPath(values: BotValues): Promise<string> {
    const path = resolveLarkCli(values.larkCliPath);
    if (!path) throw new Error("找不到 lark-cli，请先在全局设置填写路径");
    return path;
  }

  async function call(values: BotValues, args: string[], label: string): Promise<LarkPayload> {
    return run(await cliPath(values), args, label);
  }

  function configFromBinding(binding: ChatBinding): IssueBaseConfig | null {
    const baseToken = (binding.issueBaseToken ?? "").trim();
    const tableId = (binding.issueTableId ?? "").trim();
    if (!baseToken || !tableId) return null;
    return {
      version: 1,
      baseToken,
      tableId,
      baseUrl: (binding.issueBaseUrl ?? "").trim(),
      name: DEFAULT_BASE_NAME,
      createdAt: 0,
    };
  }

  function readBaseStore(): {
    store: { version: number; bases: Record<string, IssueBaseConfig> };
    writable: boolean;
  } {
    const empty = { version: 1, bases: {} as Record<string, IssueBaseConfig> };
    const path = options.baseStorePath;
    const raw = readJsonFile(path);
    if (raw.status === "missing") return { store: empty, writable: true };
    if (raw.status === "io-error") {
      log("读取问题跟踪表配置文件失败，已禁止覆盖保存", { path, reason: raw.reason });
      return { store: empty, writable: false };
    }
    if (raw.status === "corrupt") {
      const backedUp = path ? quarantineCorruptStore(path, "问题跟踪表配置文件", raw.reason) : true;
      return { store: empty, writable: backedUp };
    }
    const envelope = baseStoreEnvelopeSchema.safeParse(raw.data);
    if (!envelope.success || envelope.data.version !== 1) {
      const reason = envelope.success
        ? `不支持的存储版本：${envelope.data.version}`
        : envelope.error.issues[0]?.message ?? "顶层结构无效";
      const backedUp = path ? quarantineCorruptStore(path, "问题跟踪表配置文件", reason) : true;
      return { store: empty, writable: backedUp };
    }
    const bases: Record<string, IssueBaseConfig> = {};
    let dropped = 0;
    for (const [chatId, entry] of Object.entries(envelope.data.bases)) {
      const parsed = issueBaseConfigSchema.safeParse(entry);
      if (parsed.success) bases[chatId] = parsed.data;
      else dropped += 1;
    }
    if (dropped > 0) {
      log("问题跟踪表配置文件包含无效条目，已跳过损坏项并保留其余配置", { path, dropped });
    }
    return { store: { version: 1, bases }, writable: true };
  }

  async function loadConfig(values?: BotValues, chatId = ""): Promise<IssueBaseConfig | null> {
    const current = await valuesFor(values);
    const binding = current.chats.find((chat) => chat.chatId === chatId);
    const fromBinding = binding ? configFromBinding(binding) : null;
    if (fromBinding) return fromBinding;
    return readBaseStore().store.bases[chatId] ?? null;
  }

  function saveLocalConfig(config: IssueBaseConfig, chatId: string): void {
    const { store, writable } = readBaseStore();
    if (!writable) return;
    store.bases[chatId] = config;
    writeJsonAtomic(options.baseStorePath, store);
  }

  function forgetBase(chatId: string): void {
    const { store, writable } = readBaseStore();
    if (!writable) return;
    if (!(chatId in store.bases)) return;
    delete store.bases[chatId];
    writeJsonAtomic(options.baseStorePath, store);
  }

  async function ensureBase(values: BotValues, chatId: string): Promise<IssueBaseConfig | null> {
    const existing = await loadConfig(values, chatId);
    if (existing) return existing;
    if (!values.issueAutoCreate) return null;
    try {
      log("未配置问题跟踪表，正在用机器人身份创建");
      return await createBase(values, [chatId]);
    } catch (error) {
      if (!warnedMissingBase) {
        warnedMissingBase = true;
        log("自动创建问题跟踪表失败", errorDetail(error));
      }
      return null;
    }
  }

  async function findBaseRecord(
    values: BotValues,
    config: IssueBaseConfig,
    rootMessageId: string,
    threadId: string | null,
  ): Promise<{ recordId: string; title: string; status: IssueStatus } | null> {
    const lookups: Array<[string, string]> = [["根消息ID", rootMessageId]];
    if (threadId && threadId !== rootMessageId) lookups.push(["话题ID", threadId]);
    for (const [field, value] of lookups) {
      try {
        const payload = await call(
          values,
          [
            "base",
            "+record-list",
            "--base-token",
            config.baseToken,
            "--table-id",
            config.tableId,
            "--as",
            "bot",
            "--format",
            "json",
            "--limit",
            "1",
            "--filter-json",
            JSON.stringify({ logic: "and", conditions: [[field, "==", value]] }),
            "--field-id",
            "标题",
            "--field-id",
            "状态",
          ],
          "查询问题记录",
        );
        const { fields, rows, ids } = parseRecordMatrix(payload);
        if (rows[0] && ids[0]) {
          return {
            recordId: ids[0],
            title: cellText(cell(rows[0], fields, "标题")),
            status: cellStatus(cell(rows[0], fields, "状态")),
          };
        }
      } catch (error) {
        log(`按 ${field} 查询问题记录失败`, errorDetail(error));
      }
    }
    return null;
  }

  async function createRecord(
    values: BotValues,
    config: IssueBaseConfig,
    input: {
      chatId: string;
      chatName: string;
      rootMessageId: string;
      threadId: string | null;
      title: string;
      senderOpenId: string | null;
      at: number;
      /** Model type when available; keyword fallback otherwise. */
      type?: IssueType;
    },
  ): Promise<IssueRecord | null> {
    const fields: Record<string, unknown> = {
      标题: input.title,
      状态: ["待处理"],
      类型: [input.type ?? classifyIssueType(input.title)],
      提出人ID: input.senderOpenId ?? "",
      群: input.chatName,
      群ID: input.chatId,
      根消息ID: input.rootMessageId,
      话题ID: input.threadId ?? "",
      最近进展: "",
      最后活跃: formatIssueDateTime(input.at),
      是否跟踪: true,
    };
    if (input.senderOpenId?.startsWith("ou_")) {
      fields["提出人"] = [{ id: input.senderOpenId }];
    }
    const create = async (payloadFields: Record<string, unknown>) =>
      call(
        values,
        [
          "base",
          "+record-batch-create",
          "--base-token",
          config.baseToken,
          "--table-id",
          config.tableId,
          "--as",
          "bot",
          "--json",
          JSON.stringify({ create_records: [payloadFields] }),
        ],
        "创建问题记录",
      );
    let payload: LarkPayload;
    try {
      payload = await create(fields);
    } catch (error) {
      // A cross-tenant user field can reject the whole record; the open_id
      // text column is the durable fallback.
      if (!fields["提出人"]) throw error;
      log("写入提出人失败，改为只记录 open_id", errorDetail(error));
      delete fields["提出人"];
      payload = await create(fields);
    }
    const recordId = recordIdOf(payload);
    if (!recordId) {
      log("创建问题记录失败：lark-cli 未返回 record_id");
      return null;
    }
    const record: IssueRecord = {
      recordId,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      threadId: input.threadId,
      requesterOpenId: input.senderOpenId,
      title: input.title,
      status: "待处理",
      baseToken: config.baseToken,
      tableId: config.tableId,
      lastActiveAt: input.at,
      messageCount: 1,
      mediaSynced: [],
      updatedAt: now(),
      createdAt: input.at,
    };
    register(record);
    log(`已登记话题到问题跟踪表：${input.title}`);
    return record;
  }

  /**
   * Decide whether a new topic belongs in the ledger and with which type.
   * A pure consultation is not a ledger item, so it is set aside (under both
   * topic ids, so a later event carrying either one finds it) instead of
   * rejected: a change request later in the same topic can still register it.
   * The keyword classifier only fills an empty type (AI off, or the model
   * unsure) and reads the short title, like the `类型` backfill.
   */
  async function gateTopic(input: {
    text: string;
    title: string;
    binding: ChatBinding;
    values: BotValues;
    topicKey: string;
    /** Raw root/thread ids a set-aside marker should answer to. */
    skipKeys: Array<string | null | undefined>;
  }): Promise<{ skip: boolean; type?: IssueType }> {
    const { binding } = input;
    let type: IssueType | undefined;
    let reason = "咨询类话题";
    if (binding.issueAiClassify && options.classify) {
      const classification = await options.classify({
        text: input.text,
        binding,
        values: input.values,
        topicKey: input.topicKey,
      });
      if (classification && !classification.track) {
        markSkipped(binding.chatId, [input.topicKey], classification.reason);
        log(`AI 判断不纳入问题跟踪：${clip(input.text, 60)}`);
        return { skip: true };
      }
      type = classification?.type ?? undefined;
      if (classification?.reason) reason = classification.reason;
    }
    type ??= classifyIssueType(input.title);
    if (type === "咨询") {
      markSkipped(binding.chatId, input.skipKeys, reason, true);
      log(`咨询类话题不登记到问题跟踪：${clip(input.text, 60)}`);
      return { skip: true };
    }
    return { skip: false, type };
  }

  function creationKeys(chatId: string, rootMessageId: string, threadId: string | null): string[] {
    const keys = [`${chatId}:${rootMessageId}`];
    if (threadId && threadId !== rootMessageId) keys.push(`${chatId}:${threadId}`);
    return keys;
  }

  function inFlightCreation(keys: string[]): Promise<IssueRecord | null> | null {
    for (const key of keys) {
      const pending = creating.get(key);
      if (pending) return pending;
    }
    return null;
  }

  function runCreation(
    keys: string[],
    force: boolean,
    task: () => Promise<IssueRecord | null>,
  ): Promise<IssueRecord | null> {
    const pending = inFlightCreation(keys);
    if (pending) {
      if (!force) return pending;
      return pending.then((result) => {
        if (result) return result;
        return runCreation(keys, false, task);
      });
    }
    const promise = task().finally(() => {
      for (const key of keys) {
        if (creating.get(key) === promise) creating.delete(key);
      }
    });
    for (const key of keys) creating.set(key, promise);
    return promise;
  }

  async function ensureRecord(
    event: LarkMessageEvent,
    binding: ChatBinding,
    values: BotValues,
    mode: { force?: boolean; type?: IssueType } = {},
  ): Promise<IssueRecord | null> {
    const rootMessageId = event.root_id || event.message_id;
    const threadId = event.thread_id || null;
    const key = threadId || rootMessageId;
    const existing = find(event.chat_id, key) ?? find(event.chat_id, rootMessageId);
    if (existing) return existing;
    if (!mode.force && isSkipped(event.chat_id, [threadId, rootMessageId, event.message_id])) {
      return null;
    }
    const keys = creationKeys(event.chat_id, rootMessageId, threadId);
    return runCreation(keys, Boolean(mode.force), async () => {
      const already = find(event.chat_id, key) ?? find(event.chat_id, rootMessageId);
      if (already) return already;
      if (mode.force) clearSkipped(event.chat_id, [threadId, rootMessageId, event.message_id]);
      const title = sanitizeTopicText(event.content, 60) || "未命名话题";
      try {
        const gate = mode.force
          ? { skip: false, type: mode.type }
          : await gateTopic({
              text: sanitizeTopicText(event.content, 1200),
              title,
              binding,
              values,
              topicKey: key,
              skipKeys: [rootMessageId, threadId],
            });
        if (gate.skip) return null;
        // The gate is a model call: the root may have been recalled meanwhile.
        if (!mode.force && isSkipped(event.chat_id, [threadId, rootMessageId, event.message_id])) return null;
        const config = await ensureBase(values, event.chat_id);
        if (!config) return null;
        const found = await findBaseRecord(values, config, rootMessageId, threadId);
        if (found) {
          const record: IssueRecord = {
            recordId: found.recordId,
            chatId: event.chat_id,
            rootMessageId,
            threadId,
            requesterOpenId: event.sender_id.startsWith("ou_") ? event.sender_id : null,
            title: found.title,
            status: found.status,
            baseToken: config.baseToken,
            tableId: config.tableId,
            lastActiveAt: now(),
            messageCount: 1,
            mediaSynced: [],
            updatedAt: now(),
          };
          register(record);
          return record;
        }
        return await createRecord(values, config, {
          chatId: event.chat_id,
          chatName: binding.chatName,
          rootMessageId,
          threadId,
          title,
          senderOpenId: event.sender_id.startsWith("ou_") ? event.sender_id : null,
          at: now(),
          ...(gate.type ? { type: gate.type } : {}),
        });
      } catch (error) {
        log("登记话题失败", errorDetail(error));
        return null;
      }
    });
  }

  async function ensureFromRootMessage(
    event: LarkMessageEvent,
    binding: ChatBinding,
    values: BotValues,
    rootMessageId: string,
    mode: { force?: boolean; type?: IssueType } = {},
  ): Promise<IssueRecord | null> {
    const threadId = event.thread_id || null;
    const existing = find(event.chat_id, rootMessageId) ?? (threadId ? find(event.chat_id, threadId) : null);
    if (existing) return existing;
    if (
      !mode.force &&
      isSkipped(event.chat_id, [rootMessageId, threadId, event.message_id])
    ) {
      return null;
    }
    const keys = creationKeys(event.chat_id, rootMessageId, threadId);
    return runCreation(keys, Boolean(mode.force), async () => {
      const already = find(event.chat_id, rootMessageId) ?? (threadId ? find(event.chat_id, threadId) : null);
      if (already) return already;
      if (mode.force) clearSkipped(event.chat_id, [rootMessageId, threadId, event.message_id]);
      try {
        const cli = await cliPath(values);
        const readRoot = options.readRoot ?? readMessageDetail;
        const detail = await readRoot(cli, rootMessageId);
        const title = sanitizeTopicText(detail?.text ?? "", 60) || "未命名话题";
        const gate = mode.force
          ? { skip: false, type: mode.type }
          : await gateTopic({
              text: sanitizeTopicText(detail?.text ?? "", 1200),
              title,
              binding,
              values,
              topicKey: rootMessageId,
              skipKeys: [rootMessageId, threadId],
            });
        if (gate.skip) return null;
        // The gate is a model call: the root may have been recalled meanwhile.
        if (!mode.force && isSkipped(event.chat_id, [threadId, rootMessageId, event.message_id])) return null;
        const config = await ensureBase(values, event.chat_id);
        if (!config) return null;
        const found = await findBaseRecord(values, config, rootMessageId, threadId);
        if (found) {
          const record: IssueRecord = {
            recordId: found.recordId,
            chatId: event.chat_id,
            rootMessageId,
            threadId,
            requesterOpenId: detail?.senderOpenId ?? null,
            title: found.title,
            status: found.status,
            baseToken: config.baseToken,
            tableId: config.tableId,
            lastActiveAt: now(),
            messageCount: 1,
            mediaSynced: [],
            updatedAt: now(),
          };
          register(record);
          queueMediaSync(values, record, rootMessageId, detail?.messageType);
          return record;
        }
        const created = await createRecord(values, config, {
          chatId: event.chat_id,
          chatName: binding.chatName,
          rootMessageId,
          threadId,
          title,
          senderOpenId: detail?.senderOpenId ?? null,
          at: now(),
          ...(gate.type ? { type: gate.type } : {}),
        });
        if (created) queueMediaSync(values, created, rootMessageId, detail?.messageType);
        return created;
      } catch (error) {
        log("补建话题记录失败", errorDetail(error));
        return null;
      }
    });
  }

  async function registerTopic(
    event: LarkMessageEvent,
    binding: ChatBinding,
    values?: BotValues,
    options: { type?: IssueType } = {},
  ): Promise<IssueRecord | null> {
    const current = await valuesFor(values);
    const rootMessageId = event.root_id || event.message_id;
    const threadId = event.thread_id || null;
    clearSkipped(event.chat_id, [threadId, rootMessageId, event.message_id]);
    const mode = { force: true, ...options };
    if (event.root_id) {
      return ensureFromRootMessage(event, binding, current, event.root_id, mode);
    }
    return ensureRecord(event, binding, current, mode);
  }

  async function noteActivity(
    event: LarkMessageEvent,
    binding: ChatBinding,
    values: BotValues,
  ): Promise<IssueRecord | null> {
    const key = event.thread_id || event.root_id || "";
    let record = key ? find(event.chat_id, key) : null;
    if (!record && event.root_id) {
      record = await ensureFromRootMessage(event, binding, values, event.root_id);
    }
    if (!record) return null;
    record.messageCount += 1;
    record.lastActiveAt = now();
    record.updatedAt = now();
    const last = lastActivityWrite.get(record.recordId) ?? 0;
    if (now() - last < ACTIVITY_WRITE_MS) {
      scheduleSave();
      return record;
    }
    lastActivityWrite.set(record.recordId, now());
    try {
      await updateRecord(values, record, {
        最后活跃: formatIssueDateTime(record.lastActiveAt),
      });
    } catch (error) {
      log("更新话题活跃时间失败", errorDetail(error));
    }
    scheduleSave();
    return record;
  }

  // ── Topic media → 附件 column ───────────────────────────────────────────

  /** Message types whose media is mirrored into the 附件 column. */
  function carriesMedia(messageType: string | null | undefined): messageType is string {
    return messageType === "image" || messageType === "media" || messageType === "post";
  }

  /** Fire-and-forget media sync; failures only log. */
  function queueMediaSync(
    values: BotValues,
    record: IssueRecord,
    messageId: string,
    messageType: string | null | undefined,
  ): void {
    if (!carriesMedia(messageType)) return;
    void syncMessageMedia(values, record, messageId, messageType).catch((error) =>
      log("同步话题媒体失败", errorDetail(error)),
    );
  }

  function markMediaSynced(record: IssueRecord, messageId: string): void {
    if (record.mediaSynced.includes(messageId)) return;
    record.mediaSynced.push(messageId);
    // The list doubles as a dedup log; keep it bounded alongside the cell cap.
    if (record.mediaSynced.length > MAX_ATTACHMENT_FILES * 2) {
      record.mediaSynced.splice(0, record.mediaSynced.length - MAX_ATTACHMENT_FILES * 2);
    }
    record.updatedAt = now();
    scheduleSave();
  }

  /**
   * Make sure the ledger table has the 附件 column. Pre-attachment tables are
   * upgraded in place; the check runs once per table per process.
   */
  async function ensureAttachmentField(
    values: BotValues,
    config: { baseToken: string; tableId: string },
  ): Promise<void> {
    const key = `${config.baseToken}:${config.tableId}`;
    if (attachmentFieldChecked.has(key)) return;
    attachmentFieldChecked.add(key);
    try {
      await call(
        values,
        [
          "base",
          "+field-get",
          "--base-token",
          config.baseToken,
          "--table-id",
          config.tableId,
          "--field-id",
          ISSUE_ATTACHMENT_FIELD,
          "--as",
          "bot",
          "--format",
          "json",
        ],
        "读取附件字段",
      );
      return;
    } catch {
      // Missing on tables created before attachment sync; create it below.
    }
    try {
      await call(
        values,
        [
          "base",
          "+field-create",
          "--base-token",
          config.baseToken,
          "--table-id",
          config.tableId,
          "--as",
          "bot",
          "--json",
          JSON.stringify({ name: ISSUE_ATTACHMENT_FIELD, type: "attachment" }),
        ],
        "补建附件字段",
      );
      log("已为问题跟踪表补建附件字段");
    } catch (error) {
      log("补建附件字段失败，话题媒体暂不上传", errorDetail(error));
    }
  }

  /**
   * Mirror one message's images / video into the record's 附件 column:
   * download via lark-cli, then append with +record-upload-attachment. A
   * message is marked synced only after the upload lands, so transient
   * failures stay retryable when the topic becomes active again.
   */
  async function syncMessageMedia(
    values: BotValues,
    record: IssueRecord,
    messageId: string,
    messageType: string,
  ): Promise<void> {
    if (record.mediaSynced.includes(messageId)) return;
    if (record.mediaSynced.length >= MAX_ATTACHMENT_FILES) return;
    const inFlightKey = `${record.recordId}:${messageId}`;
    if (mediaInFlight.has(inFlightKey)) return;
    mediaInFlight.add(inFlightKey);
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-issue-media-"));
    try {
      const cli = await cliPath(values);
      const raw = await readRaw(cli, messageId);
      if (!raw) {
        markMediaSynced(record, messageId);
        return;
      }
      const requests: Array<{ fileKey: string; type: "image" | "file"; maxBytes: number }> = [];
      if (messageType === "media" && typeof raw.file_key === "string" && raw.file_key) {
        requests.push({ fileKey: raw.file_key, type: "file", maxBytes: VIDEO_MAX_BYTES });
      } else {
        const keys = new Set<string>();
        if (typeof raw.image_key === "string" && raw.image_key.startsWith("img_")) {
          keys.add(raw.image_key);
        }
        collectImageKeys(raw, keys);
        for (const fileKey of [...keys].slice(0, MAX_IMAGES_PER_MESSAGE)) {
          requests.push({ fileKey, type: "image", maxBytes: IMAGE_MAX_BYTES });
        }
      }
      if (requests.length === 0) {
        markMediaSynced(record, messageId);
        return;
      }
      const config =
        record.baseToken && record.tableId
          ? { baseToken: record.baseToken, tableId: record.tableId }
          : await loadConfig(values, record.chatId);
      if (!config) return;
      await ensureAttachmentField(values, config);
      const files: string[] = [];
      let index = 0;
      for (const request of requests) {
        const resource = await download({
          cliPath: cli,
          messageId,
          fileKey: request.fileKey,
          type: request.type,
          maxBytes: request.maxBytes,
        });
        index += 1;
        const extension = resource.extension || (request.type === "image" ? ".png" : ".mp4");
        const path = join(dir, `${messageId}-${index}${extension}`);
        writeFileSync(path, resource.bytes);
        files.push(path);
      }
      const args = [
        "base",
        "+record-upload-attachment",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--record-id",
        record.recordId,
        "--field-id",
        ISSUE_ATTACHMENT_FIELD,
        "--as",
        "bot",
      ];
      for (const file of files) args.push("--file", file);
      await call(values, args, "上传话题媒体");
      markMediaSynced(record, messageId);
      log(`已同步 ${files.length} 个话题媒体到问题跟踪表`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      mediaInFlight.delete(inFlightKey);
    }
  }

  async function updateRecord(
    values: BotValues,
    record: IssueRecord,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const config =
      record.baseToken && record.tableId
        ? { baseToken: record.baseToken, tableId: record.tableId }
        : await loadConfig(values, record.chatId);
    if (!config) throw new Error("问题跟踪表未配置");
    await call(
      values,
      [
        "base",
        "+record-batch-update",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--as",
        "bot",
        "--json",
        JSON.stringify({ update_records: { [record.recordId]: fields } }),
      ],
      "更新问题记录",
    );
  }

  /** Read the authoritative status from the Base (local mapping may be stale). */
  async function readRecordStatus(
    values: BotValues,
    record: IssueRecord,
  ): Promise<IssueStatus | null> {
    const config =
      record.baseToken && record.tableId
        ? { baseToken: record.baseToken, tableId: record.tableId }
        : await loadConfig(values, record.chatId);
    if (!config) return null;
    const payload = await call(
      values,
      [
        "base",
        "+record-get",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--record-id",
        record.recordId,
        "--field-id",
        "状态",
        "--as",
        "bot",
        "--format",
        "json",
      ],
      "读取问题状态",
    );
    const { fields, rows } = parseRecordMatrix(payload);
    if (!rows[0]) return null;
    return cellStatus(cell(rows[0], fields, "状态"));
  }

  /**
   * Status and 根消息ID of the Base row a local mapping points at. Used
   * before an irreversible delete: the status decides whether the row may go
   * at all, and the root id proves the row is the one this mapping created.
   * Null when the row is already gone.
   */
  async function readRecordIdentity(
    values: BotValues,
    record: IssueRecord,
  ): Promise<{ status: IssueStatus; rootMessageId: string } | null> {
    const config =
      record.baseToken && record.tableId
        ? { baseToken: record.baseToken, tableId: record.tableId }
        : await loadConfig(values, record.chatId);
    if (!config) throw new Error("问题跟踪表未配置");
    const payload = await call(
      values,
      [
        "base",
        "+record-get",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--record-id",
        record.recordId,
        "--field-id",
        "状态",
        "--field-id",
        "根消息ID",
        "--as",
        "bot",
        "--format",
        "json",
      ],
      "读取问题记录",
    );
    const { fields, rows } = parseRecordMatrix(payload);
    if (!rows[0]) return null;
    return {
      status: cellStatus(cell(rows[0], fields, "状态")),
      rootMessageId: cellText(cell(rows[0], fields, "根消息ID")).trim(),
    };
  }

  async function setStatus(
    values: BotValues,
    record: IssueRecord,
    status: IssueStatus,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await updateRecord(values, record, { 状态: [status], ...extra });
    record.status = status;
    record.updatedAt = now();
    scheduleSave();
  }

  function createBaseViews(config: IssueBaseConfig, values: BotValues): void {
    const base = ["base", "--base-token", config.baseToken, "--table-id", config.tableId, "--as", "bot"];
    const view = async (args: string[], label: string) => {
      try {
        await call(values, [...base, ...args], label);
      } catch (error) {
        log(`${label}失败（不影响台账使用）`, errorDetail(error));
      }
    };
    void (async () => {
      await view(["+view-create", "--json", JSON.stringify({ name: "问题看板", type: "kanban" })], "创建看板视图");
      await view(["+view-set-group", "--view-id", "问题看板", "--json", JSON.stringify({ group_config: [{ field: "状态", desc: false }] })], "配置看板分组");
      await view(
        ["+view-set-visible-fields", "--view-id", "问题看板", "--json", JSON.stringify({ visible_fields: ["标题", "类型", "提出人", "最后活跃", "最近进展"] })],
        "配置看板字段",
      );
      await view(["+view-create", "--json", JSON.stringify({ name: "待验收", type: "grid" })], "创建待验收视图");
      await view(
        ["+view-set-filter", "--view-id", "待验收", "--json", JSON.stringify({ logic: "and", conditions: [["状态", "intersects", ["待验收"]]] })],
        "配置待验收筛选",
      );
      await view(
        ["+view-set-visible-fields", "--view-id", "待验收", "--json", JSON.stringify({ visible_fields: ["标题", "提出人", "最后活跃", "最近进展"] })],
        "配置待验收字段",
      );
      await view(["+view-create", "--json", JSON.stringify({ name: "已修复待发布", type: "grid" })], "创建待发布视图");
      await view(
        ["+view-set-filter", "--view-id", "已修复待发布", "--json", JSON.stringify({ logic: "and", conditions: [["状态", "intersects", ["已修复"]]] })],
        "配置待发布筛选",
      );
      await view(
        ["+view-set-visible-fields", "--view-id", "已修复待发布", "--json", JSON.stringify({ visible_fields: ["标题", "类型", "提出人", "最后活跃", "最近进展"] })],
        "配置待发布字段",
      );
      await view(["+view-create", "--json", JSON.stringify({ name: "未关闭", type: "grid" })], "创建未关闭视图");
      await view(
        ["+view-set-filter", "--view-id", "未关闭", "--json", JSON.stringify({ logic: "and", conditions: [["状态", "intersects", ["待处理", "处理中", "待验收", "已修复"]]] })],
        "配置未关闭筛选",
      );
      await view(
        ["+view-set-visible-fields", "--view-id", "未关闭", "--json", JSON.stringify({ visible_fields: ["标题", "状态", "类型", "提出人", "最后活跃", "最近进展"] })],
        "配置未关闭字段",
      );
    })();
  }

  async function createBase(values: BotValues, chatIds: string[] = []): Promise<IssueBaseConfig> {
    const name = values.issueBaseName.trim() || DEFAULT_BASE_NAME;
    const payload = await call(
      values,
      [
        "base",
        "+base-create",
        "--name",
        name,
        "--table-name",
        ISSUE_TABLE_NAME,
        "--time-zone",
        ISSUE_TIME_ZONE,
        "--as",
        "bot",
        "--fields",
        JSON.stringify(ISSUE_FIELD_DEFINITIONS),
      ],
      "创建问题跟踪表",
    );
    const coordinates = baseCoordinates(payload);
    if (!coordinates.baseToken) throw new Error("创建成功但 lark-cli 未返回 base_token");
    let tableId = coordinates.tableId;
    if (!tableId) {
      const tables = await call(
        values,
        ["base", "+table-list", "--base-token", coordinates.baseToken, "--as", "bot", "--format", "json"],
        "读取问题跟踪表",
      );
      const data = (tables.data ?? {}) as Record<string, unknown>;
      const list = Array.isArray(data.tables) ? data.tables : [];
      const match = list.find(
        (item) => item && typeof item === "object" && (item as Record<string, unknown>).name === ISSUE_TABLE_NAME,
      ) as Record<string, unknown> | undefined;
      const first = (match ?? (list[0] as Record<string, unknown> | undefined))?.id;
      if (typeof first === "string" && first) tableId = first;
    }
    if (!tableId) throw new Error("创建成功但找不到首表 table_id");
    const config: IssueBaseConfig = {
      version: 1,
      baseToken: coordinates.baseToken,
      tableId,
      baseUrl: coordinates.baseUrl,
      name,
      createdAt: now(),
    };
    const targets = chatIds.length > 0
      ? chatIds
      : values.chats.filter((chat) => chat.issueTracking === "auto").map((chat) => chat.chatId);
    for (const chatId of [...new Set(targets)]) {
      saveLocalConfig(config, chatId);
      if (!chatId.startsWith("oc_")) continue;
      try {
        await call(
          values,
          [
            "drive",
            "+member-add",
            "--token",
            config.baseToken,
            "--type",
            "bitable",
            "--member-type",
            "openchat",
            "--member-id",
            chatId,
            "--perm",
            "edit",
            "--as",
            "bot",
            "--yes",
          ],
          "授权群访问问题跟踪表",
        );
      } catch (error) {
        log(`授权群 ${chatId} 访问问题跟踪表失败`, errorDetail(error));
      }
    }
    createBaseViews(config, values);
    return config;
  }

  async function verifyBase(values: BotValues, chatId: string): Promise<{ ok: boolean; missing: string[] }> {
    const config = await loadConfig(values, chatId);
    if (!config) return { ok: false, missing: [...ISSUE_FIELD_NAMES] };
    const payload = await call(
      values,
      ["base", "+field-list", "--base-token", config.baseToken, "--table-id", config.tableId, "--as", "bot", "--format", "json"],
      "检查问题跟踪表字段",
    );
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const list = Array.isArray(data.fields) ? data.fields : [];
    const names = new Set(
      list
        .map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>).name : null))
        .filter((name): name is string => typeof name === "string"),
    );
    const missing = ISSUE_FIELD_NAMES.filter((name) => !names.has(name));
    return { ok: missing.length === 0, missing };
  }

  /** Fill the `类型` column for records that predate the classifier. */
  async function backfillTypes(values: BotValues, chatId: string): Promise<number> {
    const config = await loadConfig(values, chatId);
    if (!config) return -1;
    const payload = await call(
      values,
      [
        "base",
        "+record-list",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--as",
        "bot",
        "--format",
        "json",
        "--limit",
        "200",
        "--field-id",
        "标题",
        "--field-id",
        "类型",
      ],
      "读取待分类问题",
    );
    const { fields, rows, ids, hasMore } = parseRecordMatrix(payload);
    const updates: Record<string, Record<string, unknown>> = {};
    for (let index = 0; index < rows.length; index += 1) {
      const recordId = ids[index];
      if (!recordId) continue;
      if (cellText(cell(rows[index]!, fields, "类型"))) continue;
      const title = cellText(cell(rows[index]!, fields, "标题"));
      updates[recordId] = { 类型: [classifyIssueType(title)] };
    }
    const count = Object.keys(updates).length;
    if (count === 0) return 0;
    await call(
      values,
      [
        "base",
        "+record-batch-update",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--as",
        "bot",
        "--json",
        JSON.stringify({ update_records: updates }),
      ],
      "补齐问题类型",
    );
    log(`已为 ${count} 条问题补齐类型${hasMore ? "（只处理了前 200 条）" : ""}`);
    return count;
  }

  async function setType(
    recordId: string,
    type: string,
    values?: BotValues,
  ): Promise<IssueRecord | null> {
    const normalized = type.trim();
    if (!(ISSUE_TYPES as readonly string[]).includes(normalized)) return null;
    const record = byRecord.get(recordId);
    if (!record) return null;
    const current = await valuesFor(values);
    await updateRecord(current, record, { 类型: [normalized] });
    return record;
  }

  function scheduleTypeBackfill(values: BotValues, chatId: string): void {
    if (backfilledChats.has(chatId) || backfillInFlight.has(chatId)) return;
    backfillInFlight.add(chatId);
    void backfillTypes(values, chatId)
      .then((count) => {
        // -1 means no ledger yet; retry on the next message after it exists.
        if (count >= 0) backfilledChats.add(chatId);
      })
      .catch((error) => log("补齐问题类型失败", errorDetail(error)))
      .finally(() => backfillInFlight.delete(chatId));
  }

  function observe(event: LarkMessageEvent, binding: ChatBinding, values?: BotValues): void {
    if (binding.issueTracking !== "auto") return;
    if (event.sender_type === "bot" || event.message_type === "system") return;
    const isRoot = !event.root_id && !event.reply_to && Boolean(event.thread_id);
    void (async () => {
      const current = await valuesFor(values);
      scheduleTypeBackfill(current, event.chat_id);
      if (isRoot) {
        const record = await ensureRecord(event, binding, current);
        if (record) queueMediaSync(current, record, event.message_id, event.message_type);
        return;
      }
      const record = await noteActivity(event, binding, current);
      if (record) queueMediaSync(current, record, event.message_id, event.message_type);
    })().catch((error) => log("问题跟踪采集失败", errorDetail(error)));
  }

  function markWorking(event: LarkMessageEvent, binding: ChatBinding, values?: BotValues): void {
    if (binding.issueTracking !== "auto") return;
    if (event.sender_type === "bot") return;
    void (async () => {
      const current = await valuesFor(values);
      const existing = find(event.chat_id, event.thread_id || event.root_id || event.message_id);
      const record =
        existing ??
        (event.root_id
          ? await ensureFromRootMessage(event, binding, current, event.root_id)
          : await ensureRecord(event, binding, current));
      if (!record) return;
      if (isTerminalStatus(record.status)) return;
      if (existing) {
        // Local status can lag behind a manual Base edit; verify the
        // authoritative status before writing so closed/fixed/released items
        // are never reopened. Fail closed when the read fails.
        let baseStatus: IssueStatus | null = null;
        try {
          baseStatus = await readRecordStatus(current, record);
        } catch (error) {
          log("读取 Base 状态失败，跳过更新为处理中", errorDetail(error));
          return;
        }
        if (!baseStatus) {
          log("未能从 Base 读到问题状态，跳过更新为处理中", record.recordId);
          return;
        }
        if (isTerminalStatus(baseStatus)) {
          record.status = baseStatus;
          record.updatedAt = now();
          scheduleSave();
          return;
        }
      }
      const fields: Record<string, unknown> = {
        状态: ["处理中"],
        最后活跃: formatIssueDateTime(now()),
      };
      await updateRecord(current, record, fields);
      record.status = "处理中";
      record.updatedAt = now();
      scheduleSave();
    })().catch((error) => log("更新问题状态为处理中失败", errorDetail(error)));
  }

  function updateProgress(input: {
    chatId: string;
    topicKey: string;
    summary: string | null;
    agentId?: string | null;
    values?: BotValues;
  }): void {
    void (async () => {
      const current = await valuesFor(input.values);
      const record = find(input.chatId, input.topicKey);
      if (!record) return;
      const summary = clip(input.summary ?? "", 500);
      const fields: Record<string, unknown> = {
        最后活跃: formatIssueDateTime(now()),
      };
      if (summary) fields["最近进展"] = summary;
      if (input.agentId) fields["Paseo 会话"] = input.agentId;
      let promoteToWorking = false;
      if (record.status === "待处理") {
        let baseStatus: IssueStatus | null = null;
        try {
          baseStatus = await readRecordStatus(current, record);
        } catch (error) {
          log("更新进展前读取 Base 状态失败，跳过状态变更", errorDetail(error));
        }
        if (baseStatus === "待处理") {
          fields["状态"] = ["处理中"];
          promoteToWorking = true;
        } else if (baseStatus) {
          record.status = baseStatus;
        }
      }
      await updateRecord(current, record, fields);
      if (promoteToWorking) record.status = "处理中";
      record.updatedAt = now();
      scheduleSave();
    })().catch((error) => log("更新问题进展失败", errorDetail(error)));
  }

  async function markDone(input: {
    chatId: string;
    topicKey: string;
    summary: string | null;
    agentId?: string | null;
    values?: BotValues;
  }): Promise<IssueRecord | null> {
    const current = await valuesFor(input.values);
    const record = find(input.chatId, input.topicKey);
    if (!record) return null;
    if (isTerminalStatus(record.status)) {
      return null;
    }
    // A manual Base change may be ahead of the local mapping; never regress a
    // human-confirmed fix/release back to 待验收. A failed read falls back to
    // the local status instead of blocking the normal turn-end flow.
    let baseStatus: IssueStatus | null = null;
    try {
      baseStatus = await readRecordStatus(current, record);
    } catch (error) {
      log("读取 Base 状态失败，按本地状态继续", errorDetail(error));
    }
    if (isTerminalStatus(baseStatus)) {
      record.status = baseStatus;
      record.updatedAt = now();
      scheduleSave();
      return null;
    }
    const summary = clip(input.summary ?? "", 500) || "已处理完成，等待验收";
    const fields: Record<string, unknown> = {
      状态: ["待验收"],
      最近进展: summary,
      最后活跃: formatIssueDateTime(now()),
    };
    if (input.agentId) fields["Paseo 会话"] = input.agentId;
    await updateRecord(current, record, fields);
    record.status = "待验收";
    record.updatedAt = now();
    scheduleSave();
    return record;
  }

  function recordFor(recordId: string): IssueRecord | null {
    return byRecord.get(recordId) ?? null;
  }

  function recordForTopic(chatId: string, topicKey: string): IssueRecord | null {
    return find(chatId, topicKey);
  }

  async function accept(recordId: string, operatorOpenId: string, values?: BotValues): Promise<IssueRecord | null> {
    const current = await valuesFor(values);
    const record = byRecord.get(recordId);
    if (!record) return null;
    // The Base is authoritative: a manual status change or a stale local
    // mapping must not let an old card/reaction accept a closed record.
    const status = await readRecordStatus(current, record);
    if (status !== "待验收") return null;
    const fields: Record<string, unknown> = {
      状态: ["已修复"],
      验收人: operatorOpenId.startsWith("ou_") ? [{ id: operatorOpenId }] : [],
      验收时间: formatIssueDateTime(now()),
      最近进展: clip(`${record.title} · 提出人已验收`, 500),
    };
    await updateRecord(current, record, fields);
    record.status = "已修复";
    record.updatedAt = now();
    scheduleSave();
    return record;
  }

  async function reject(
    recordId: string,
    operatorOpenId: string,
    note: string | null,
    values?: BotValues,
  ): Promise<IssueRecord | null> {
    const current = await valuesFor(values);
    const record = byRecord.get(recordId);
    if (!record || record.status !== "待验收") return null;
    const reason = clip(note ?? "提出人验收未通过", 400);
    await updateRecord(current, record, {
      状态: ["处理中"],
      最近进展: reason,
      最后活跃: formatIssueDateTime(now()),
      验收人: [],
      验收时间: null,
    });
    void operatorOpenId;
    record.status = "处理中";
    record.updatedAt = now();
    scheduleSave();
    return record;
  }

  async function release(recordId: string, operatorOpenId: string, values?: BotValues): Promise<IssueRecord | null> {
    const current = await valuesFor(values);
    const record = byRecord.get(recordId);
    if (!record) return null;
    if (record.status !== "待验收" && record.status !== "已修复") return null;
    void operatorOpenId;
    await updateRecord(current, record, {
      状态: ["已发布"],
      最近进展: clip("已发布上线，等待线上验证", 500),
      最后活跃: formatIssueDateTime(now()),
    });
    record.status = "已发布";
    record.updatedAt = now();
    scheduleSave();
    return record;
  }

  async function statusFor(recordId: string, values?: BotValues): Promise<IssueStatus | null> {
    const current = await valuesFor(values);
    const record = byRecord.get(recordId);
    if (!record) return null;
    try {
      const status = await readRecordStatus(current, record);
      if (!status) {
        log("未能从 Base 读到问题状态，不回退本地缓存", recordId);
        return null;
      }
      if (record.status !== status) {
        record.status = status;
        record.updatedAt = now();
        scheduleSave();
      }
      return status;
    } catch (error) {
      log("读取 Base 状态失败，不回退本地缓存", errorDetail(error));
      return null;
    }
  }

  async function close(
    recordId: string,
    operatorOpenId: string,
    reason: string | null,
    values?: BotValues,
  ): Promise<IssueRecord | null> {
    const current = await valuesFor(values);
    const record = byRecord.get(recordId);
    if (!record) return null;
    void operatorOpenId;
    await updateRecord(current, record, {
      状态: ["已关闭"],
      最近进展: clip(reason ?? "已关闭", 500),
      最后活跃: formatIssueDateTime(now()),
    });
    record.status = "已关闭";
    record.updatedAt = now();
    scheduleSave();
    return record;
  }

  /**
   * A recalled topic root withdraws its record. The Base decides, as it does
   * for every status change: the row is read back first, so a record a human
   * already moved to 已修复/已发布/已关闭 is kept, and the root id on the row
   * proves it is the one this mapping created before anything is deleted.
   * The topic is set aside first, so a registration that was still running
   * its AI gate, or a later reply, cannot bring the record back.
   */
  async function withdraw(input: {
    chatId: string;
    rootMessageId: string;
    values?: BotValues;
  }): Promise<"none" | "kept" | "deleted"> {
    const current = await valuesFor(input.values);
    markSkipped(input.chatId, [input.rootMessageId], WITHDRAWN_REASON);
    // A registration that started before the recall may still land.
    await (creating.get(`${input.chatId}:${input.rootMessageId}`) ?? Promise.resolve(null)).catch(
      () => null,
    );
    const record = find(input.chatId, input.rootMessageId);
    if (!record) return "none";
    markSkipped(record.chatId, [record.rootMessageId, record.threadId], WITHDRAWN_REASON);
    const row = await readRecordIdentity(current, record);
    if (row === null) {
      // Already removed in the Base; only the local mapping is left.
      forget(record);
      log("已撤回话题的问题记录在跟踪表中已不存在，已清理本地映射", record.recordId);
      return "deleted";
    }
    if (isTerminalStatus(row.status)) {
      record.status = row.status;
      record.updatedAt = now();
      clearSkipped(record.chatId, [record.rootMessageId, record.threadId]);
      log(`话题根消息已撤回，但问题记录已是「${row.status}」，保留不删：${record.title}`);
      return "kept";
    }
    if (row.rootMessageId && row.rootMessageId !== record.rootMessageId) {
      throw new Error(
        `跟踪表记录 ${record.recordId} 的根消息ID（${row.rootMessageId}）与本地映射（${record.rootMessageId}）不一致，未删除`,
      );
    }
    const config =
      record.baseToken && record.tableId
        ? { baseToken: record.baseToken, tableId: record.tableId }
        : await loadConfig(current, record.chatId);
    if (!config) throw new Error("问题跟踪表未配置");
    await call(
      current,
      [
        "base",
        "+record-delete",
        "--base-token",
        config.baseToken,
        "--table-id",
        config.tableId,
        "--record-id",
        record.recordId,
        "--as",
        "bot",
        "--yes",
      ],
      "删除已撤回话题的问题记录",
    );
    forget(record);
    log(`话题根消息已撤回，已从问题跟踪表删除：${record.title}`);
    return "deleted";
  }

  /** Roots the recall watch has to read: one per record that is still open. */
  function openRecords(): Array<{ chatId: string; rootMessageId: string; registeredAt: number }> {
    const result: Array<{ chatId: string; rootMessageId: string; registeredAt: number }> = [];
    for (const record of records.values()) {
      if (isTerminalStatus(record.status)) continue;
      result.push({
        chatId: record.chatId,
        rootMessageId: record.rootMessageId,
        registeredAt: record.createdAt ?? record.lastActiveAt ?? record.updatedAt,
      });
    }
    return result;
  }

  async function query(
    chatId: string,
    filter: "open" | "mine" | "pending" | "all",
    senderId: string,
    values?: BotValues,
  ): Promise<IssueQueryResult> {
    const current = await valuesFor(values);
    const config = await loadConfig(current, chatId);
    if (!config) return { items: [], total: 0, error: "本会话还没有配置问题跟踪表" };
    const conditions: unknown[][] = [["群ID", "==", chatId]];
    if (filter === "pending") conditions.push(["状态", "intersects", ["待验收"]]);
    if (filter === "open") conditions.push(["状态", "intersects", OPEN_STATUSES]);
    if (filter === "mine") conditions.push(["提出人ID", "==", senderId]);
    try {
      const payload = await call(
        current,
        [
          "base",
          "+record-list",
          "--base-token",
          config.baseToken,
          "--table-id",
          config.tableId,
          "--as",
          "bot",
          "--format",
          "json",
          "--limit",
          "50",
          "--filter-json",
          JSON.stringify({ logic: "and", conditions }),
          "--sort-json",
          JSON.stringify([{ field: "最后活跃", desc: true }]),
          "--field-id",
          "标题",
          "--field-id",
          "状态",
          "--field-id",
          "类型",
          "--field-id",
          "最近进展",
          "--field-id",
          "最后活跃",
        ],
        "查询问题列表",
      );
      const { fields, rows, ids, hasMore } = parseRecordMatrix(payload);
      const items: IssueQueryItem[] = rows
        .map((row, index) => {
          const recordId = ids[index];
          if (!recordId) return null;
          return {
            recordId,
            title: cellText(cell(row, fields, "标题")),
            status: cellStatus(cell(row, fields, "状态")),
            type: cellText(cell(row, fields, "类型")),
            lastActive: cellText(cell(row, fields, "最后活跃")),
            progress: cellText(cell(row, fields, "最近进展")),
            url: issueRecordUrl(config, recordId),
          } satisfies IssueQueryItem;
        })
        .filter((item): item is IssueQueryItem => item !== null);
      return { items, total: hasMore ? items.length + 1 : items.length, error: null };
    } catch (error) {
      return { items: [], total: 0, error: errorDetail(error) };
    }
  }

  return {
    observe,
    markWorking,
    registerTopic,
    updateProgress,
    markDone,
    accept,
    reject,
    release,
    statusFor,
    close,
    withdraw,
    openRecords,
    query,
    recordFor,
    recordForTopic,
    isConsultation,
    config: (chatId: string, values?: BotValues) => loadConfig(values, chatId),
    createBase,
    verifyBase,
    backfillTypes,
    setType,
    forgetBase,
    flush,
  };
}

/** Construct a clickable Base record URL from the configured coordinates. */
export function issueRecordUrl(config: IssueBaseConfig, recordId: string): string {
  const base = config.baseUrl.trim() || `https://feishu.cn/base/${config.baseToken}`;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}table=${encodeURIComponent(config.tableId)}&record=${encodeURIComponent(recordId)}`;
}

/** Human-readable list for `/issues`; keeps the command layer thin. */
export function formatIssueList(result: IssueQueryResult, filter: string): string {
  if (result.error) return `查询问题失败：${result.error}`;
  if (result.items.length === 0) return "没有匹配的问题。";
  const label =
    filter === "mine" ? "我提的问题" : filter === "pending" ? "待验收" : filter === "all" ? "全部问题" : "未关闭";
  const lines = [`**${label}（${result.items.length}${result.total > result.items.length ? "+" : ""}）**`];
  for (const item of result.items.slice(0, 10)) {
    const meta = [item.status, item.type].filter(Boolean).join(" · ");
    lines.push(`- \`${meta}\` ${item.title || "未命名"}`);
    if (item.progress) lines.push(`  ${clip(item.progress, 80)}`);
    lines.push(`  ${item.url}`);
  }
  if (result.items.length > 10) lines.push(`…还有 ${result.items.length - 10} 条，打开跟踪表查看。`);
  return lines.join("\n");
}

// ── Helper installed into the agent's PATH ────────────────────────────────

const ISSUE_HELPER_SCRIPT = "lark-bot-issue.mjs";
const ISSUE_HELPER_WRAPPER = "lark-bot-issue";

function issueHelperSource(): string {
  return [
    "// Generated by paseo-lark-bot. Queues one issue-status update into the plugin outbox.",
    "import { mkdirSync, renameSync, writeFileSync } from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const args = process.argv.slice(2);",
    "let summary = '';",
    "let chatId = process.env.LARK_BOT_CHAT_ID || '';",
    "let topicKey = process.env.LARK_BOT_TOPIC || '';",
    "let outbox = process.env.LARK_BOT_ISSUE_OUTBOX || '';",
    "let action = 'done';",
    "for (let i = 0; i < args.length; i += 1) {",
    "  const arg = args[i];",
    "  const value = args[i + 1];",
    "  if (arg === '--help' || arg === '-h') {",
    "    console.log('usage: lark-bot-issue [done] [--summary TEXT] [--chat CHAT_ID] [--topic TOPIC_KEY]');",
    "    process.exit(0);",
    "  }",
    "  if (arg === 'done') { action = 'done'; continue; }",
    "  if (value === undefined) { console.error('missing value for ' + arg); process.exit(2); }",
    "  if (arg === '--summary' || arg === '-s') { summary = value; i += 1; continue; }",
    "  if (arg === '--chat') { chatId = value; i += 1; continue; }",
    "  if (arg === '--topic') { topicKey = value; i += 1; continue; }",
    "  if (arg === '--outbox') { outbox = value; i += 1; continue; }",
    "  console.error('unknown option: ' + arg); process.exit(2);",
    "}",
    "if (!outbox) {",
    "  const root = dirname(dirname(fileURLToPath(import.meta.url)));",
    "  outbox = join(root, 'outbox', 'issues');",
    "}",
    "if (!chatId) { console.error('missing chat id (--chat or LARK_BOT_CHAT_ID)'); process.exit(2); }",
    "if (!topicKey) { console.error('missing topic key (--topic or LARK_BOT_TOPIC)'); process.exit(2); }",
    "mkdirSync(outbox, { recursive: true });",
    "const target = join(outbox, randomUUID() + '.json');",
    "const temporary = target + '.tmp';",
    "writeFileSync(temporary, JSON.stringify({ version: 1, action, chatId, topicKey, summary: summary.trim() || null }), { mode: 0o600 });",
    "renameSync(temporary, target);",
    "console.log('queued: ' + target);",
  ].join("\n") + "\n";
}

/** Install the small helper the agent calls when it believes the fix is done. */
export function installIssueHelper(root: string, execPath: string): string {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, ISSUE_HELPER_SCRIPT);
  writeFileSync(script, issueHelperSource(), { mode: 0o644 });
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  const wrapper = join(binDir, ISSUE_HELPER_WRAPPER);
  writeFileSync(wrapper, `#!/bin/sh\nexec ${quote(execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);
  return wrapper;
}

export const issueHelperRequestSchema = z.object({
  version: z.number().default(1),
  action: z.enum(["done"]).default("done"),
  chatId: z.string().min(1),
  topicKey: z.string().min(1),
  summary: z.string().nullable().default(null),
});
export type IssueHelperRequest = z.output<typeof issueHelperRequestSchema>;

export interface IssueOutboxWatcher {
  tick(): Promise<void>;
  start(): void;
  stop(): void;
}

/** Poll the helper outbox; requests are tiny and idempotent at the topic level. */
export function createIssueOutboxWatcher(options: {
  dir: string;
  onRequest: (request: IssueHelperRequest) => Promise<void>;
  log?: (message: string, detail?: unknown) => void;
  intervalMs?: number;
}): IssueOutboxWatcher {
  const log = options.log ?? defaultLog;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let processing = false;

  async function processFile(file: string): Promise<void> {
    const path = join(options.dir, file);
    let request: IssueHelperRequest;
    try {
      const parsed = issueHelperRequestSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!parsed.success) {
        log("忽略无效的问题状态请求", parsed.error.issues[0]?.message ?? file);
        renameSync(path, join(options.dir, file.replace(/\.json$/, ".failed")));
        return;
      }
      request = parsed.data;
    } catch (error) {
      log("读取问题状态请求失败", errorDetail(error));
      try {
        renameSync(path, join(options.dir, file.replace(/\.json$/, ".failed")));
      } catch {
        // Already gone.
      }
      return;
    }
    try {
      await options.onRequest(request);
      renameSync(path, join(options.dir, file.replace(/\.json$/, ".done")));
    } catch (error) {
      log("处理问题状态请求失败", errorDetail(error));
      try {
        renameSync(path, join(options.dir, file.replace(/\.json$/, ".failed")));
      } catch {
        // Already gone.
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped || processing) return;
    processing = true;
    try {
      const { readdirSync } = await import("node:fs");
      let files: string[];
      try {
        files = readdirSync(options.dir)
          .filter((name) => name.endsWith(".json"))
          .sort()
          .slice(0, 5);
      } catch {
        return;
      }
      for (const file of files) await processFile(file);
    } finally {
      processing = false;
    }
  }

  return {
    tick,
    start(): void {
      if (timer || stopped) return;
      void tick();
      timer = setInterval(() => void tick(), options.intervalMs ?? 2_000);
      timer.unref?.();
    },
    stop(): void {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
