import { mkdirSync } from "node:fs";
import { zcodeFailurePresentation } from "./zcode-error-present";
import { readFailoverEnabled } from "./failover-settings-store";
import {
  AUTO_PROVIDER_ID,
  FAILOVER_RESUME_TEXT,
  FailoverCooldowns,
  UNKNOWN_RESET_COOLDOWN_MS,
  automaticAccounts,
  describeResetTime,
  exhaustedWindow,
  fetchAccountQuotas,
  groupFailoverPools,
  parseQuotaExhaustion,
  readFailoverAccounts,
  rankFailoverCandidates,
  type AccountQuota,
  type FailoverAccount,
} from "./zcode-failover";
import { homedir, } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_PROTOCOL_VERSION,
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderCatalog,
  type ProviderCommand,
  type ProviderContent,
  type ProviderModel,
  type ProviderMode,
  type ProviderPermissionResponse,
  type ProviderSessionSummary,
  type ProviderThinkingOption,
  type ProviderToolCallDetail,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import {
  ZcodeProtocolClient,
  resolveBuiltinProviderConfig,
  resolveNodePath,
  resolveZcodeCliPath,
  type ZcodeServerRequest,
  type ZcodeSessionEvent,
} from "./zcode-protocol";
import {
  builtinRevisionFor,
  readAccountProviders,
  readBuiltinRevision,
  readLastTurnFailure,
  registerAccountProviders,
  type AccountProvider,
} from "./zcode-account";
import { ZcodeTaskIndex } from "./zcode-task-index";
import { zcodeCatalogCacheKey } from "./zcode-catalog-key";
import { readZcodeRevert, selectActiveBranch } from "./zcode-branch";
import {
  readZcodeHistoryImages,
  readZcodeToolParts,
  withZcodeImageSizes,
  zcodeImageItems,
  zcodeToolSourceFile,
  type ZcodeToolImage,
} from "./zcode-images";
import { resolveZcodeSessionMcpServers, type ZcodeSessionMcpServer } from "./zcode-mcp-servers";
import { requestSkillCatalog, type ZcodeCatalogRequest, type ZcodeSkillsRegistry } from "./zcode-skills";
import { ZCODE_SKILLS_OPTION_KEY } from "../shared/zcode-skills";
import { composerPillLabel } from "./composer-labels";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "session.list",
  "session.persistence",
  "session.configure",
  "session.revert.conversation",
  "session.revert.files",
  "session.revert.both",
  "session.archive",
  "session.unarchive",
  "permission",
  "session.subsession",
] as const;

/** Tools whose execution spawns a ZCode subagent child session. */
const AGENT_TOOL_NAMES = new Set(["Agent", "Task"]);

/** The tool ZCode loads skills with; without it ZCode injects no skills listing either. */
const SKILL_TOOL_NAME = "Skill";

/** What the composer setting writes to the option key for each of its choices. */
const SKILLS_ON = "true";
const SKILLS_OFF = "false";

/**
 * The composer setting for skills, drawn by Paseo from the option key. A
 * two-choice select, so the Features sheet spells the current choice out:
 * Paseo draws a toggle for a provider setting as an icon whose state only
 * shows in its tooltip. ZCode builds the skills listing only when the session
 * has the Skill tool.
 */
const SKILLS_CONTROL = {
  type: "select",
  key: ZCODE_SKILLS_OPTION_KEY,
  label: "注入 Skills",
  description: "把可用 skills 的清单放进模型上下文，并让模型能按需加载 skill",
  icon: "Sparkles",
  defaultValue: SKILLS_ON,
  choices: [
    { value: SKILLS_ON, label: composerPillLabel("Skills 开") },
    { value: SKILLS_OFF, label: composerPillLabel("Skills 关") },
  ],
} as const;

/** A choice of the setting, from the string a select writes or the boolean a client that cached an older shape still sends. */
function skillsOnOff(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === SKILLS_ON || value === SKILLS_OFF) return value === SKILLS_ON;
  return undefined;
}

/** The Skills setting as Paseo delivers it; on until it is switched off. */
function readSkillsInjected(config: {
  settings?: Readonly<Record<string, unknown>>;
  providerOptions?: Readonly<Record<string, unknown>>;
}): boolean {
  const value = { ...config.settings, ...config.providerOptions }[ZCODE_SKILLS_OPTION_KEY];
  return skillsOnOff(value) ?? true;
}

/**
 * Delays for the `session/subagents` reconciliation passes. A subagent child
 * session only exists shortly after the Agent tool call starts executing, so
 * discovery is scheduled after the tool call streams in and revisited once the
 * call settles. The app-server does not push child session events to
 * subscribers, so adopted children are polled at `subagentPollMs`. Exposed for
 * tests.
 */
export const subagentSyncTiming = {
  spawnMs: 1200,
  spawnFollowUpMs: 6000,
  settledMs: 400,
  subagentPollMs: 2000,
  /** Delay before re-reading a just-ended child to catch late-persisted rows. */
  backfillMs: 2500,
  /** Safety re-read while a background turn is open, in case its end was not pushed. */
  backgroundPollMs: 15000,
  /**
   * How long an interrupt may be followed by the prompt that replaces the
   * turn before its leftover background tasks are cancelled.
   */
  stopGraceMs: 2000,
};

/**
 * When the session store is read for the images of tool calls that have
 * settled. The result event carries only the text beside an image, and ZCode
 * files the parts of a whole step, with their attachments, once the step's
 * last call has settled — after the slowest of its calls. So the store is
 * asked again as calls settle, and again while calls are still waiting.
 * Exposed for tests.
 */
export const toolImageTiming = {
  /** Delay of each read after the one before it; the last is repeated while calls are still waiting. */
  readDelays: [0, 200, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
  /** How far before the oldest waiting call's result a read reaches back; ZCode writes a part with its attachments moments after the last result of its step. */
  writtenBeforeMs: 5_000,
};

// Labels and descriptions mirror the ZCode desktop app's zh-CN strings
// (mode.label.glm.* / mode.description.glm.*); ids stay protocol-level.
const ZCODE_MODES: ProviderMode[] = [
  { id: "plan", label: "计划模式", description: "编辑前先出计划。" },
  { id: "build", label: "变更前确认", description: "改文件前先问我。" },
  { id: "edit", label: "自动编辑", description: "自动编辑文件。" },
  { id: "guarded", label: "自主模式", description: "在有风险时询问" },
  { id: "yolo", label: "完全访问", description: "减少确认次数。", isUnattended: true },
];

const ZCODE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

interface ZcodeImageAttachment {
  kind: "image";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  dataBase64: string;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/avif": "avif",
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

function imageMimeType(mimeType: string, data: string): string {
  if (mimeType !== "image/*") return mimeType;
  const bytes = Buffer.from(data.slice(0, 64), "base64");
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/jpeg";
}

function toZcodeImageAttachment(part: Extract<ProviderContent, { type: "image" }>, index: number): ZcodeImageAttachment {
  let mimeType = part.mimeType.trim().toLowerCase().split(";", 1)[0];
  let data = part.data.trim();
  const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/iu.exec(data);
  if (dataUrl) {
    data = dataUrl[2];
    if (mimeType === "image/*") mimeType = dataUrl[1].toLowerCase();
  } else if (data.startsWith("data:")) {
    throw new Error("ZCode image attachments must use a base64 data URL");
  }
  mimeType = imageMimeType(mimeType, data);
  if (!/^image\/[a-z0-9.+-]+$/u.test(mimeType)) {
    throw new Error("Unsupported ZCode image MIME type: " + part.mimeType);
  }

  const compact = data.replace(/\s+/gu, "");
  const unpadded = compact.replace(/=+$/u, "");
  if (!unpadded || !/^[A-Za-z0-9+/]+$/u.test(unpadded) || unpadded.length % 4 === 1) {
    throw new Error("ZCode image data is not valid base64");
  }
  const dataBase64 = unpadded + "=".repeat((4 - unpadded.length % 4) % 4);
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length === 0) throw new Error("ZCode image data is empty");
  if (bytes.length > ZCODE_IMAGE_MAX_BYTES) {
    throw new Error("ZCode images must be 20 MiB or smaller (received " + (bytes.length / 1024 / 1024).toFixed(1) + " MiB)");
  }
  return {
    kind: "image",
    filename: "image-" + (index + 1) + "." + (IMAGE_EXTENSIONS[mimeType] ?? "img"),
    mimeType,
    sizeBytes: bytes.length,
    dataBase64: bytes.toString("base64"),
  };
}

export function prepareZcodePrompt(content: ProviderContent[]): {
  text: string;
  attachments?: ZcodeImageAttachment[];
} {
  const text: string[] = [];
  const attachments: ZcodeImageAttachment[] = [];
  for (const part of content) {
    if (part.type === "text") {
      text.push(part.text);
    } else if (part.type === "image") {
      attachments.push(toZcodeImageAttachment(part, attachments.length));
    } else if (part.type === "uploaded_file" && part.mimeType.toLowerCase().startsWith("image/")) {
      throw new Error("This image was uploaded as a file without readable image data; attach it as an image instead");
    }
  }
  return {
    text: text.join("").trim(),
    ...(attachments.length ? { attachments } : {}),
  };
}

interface ZcodeModelSelection {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel: string };
}

/** One entry of the model list a snapshot's settings carry. */
interface ZcodeAvailableModel {
  ref: { providerId: string; modelId: string };
  label: string;
  providerLabel?: string;
  contextWindow?: number;
  reasoning?: { levels?: Array<{ value: string; label?: string }>; defaultLevel?: string };
}

interface ZcodeTarget {
  targetID?: string;
  objective?: string;
  summaryTitle?: string | null;
  status?: "active" | "paused" | "budget_limited" | "complete";
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
}

interface ZcodeSlashCommand {
  name: string;
  description: string;
  inputHint?: string;
  source?: "builtin" | "custom";
}

interface CreateOrResumeResult {
  session: {
    sessionId: string;
    sessionKind?: string;
    status?: string;
    mode?: string;
    title?: string;
    model?: ZcodeModelSelection | null;
    target?: ZcodeTarget | null;
    workspace?: { workspacePath?: string; workspaceKey?: string };
  };
  settings?: {
    mode?: { current?: string };
    model?: {
      current?: ZcodeModelSelection | null;
      available?: ZcodeAvailableModel[];
    };
    thoughtLevel?: { current?: string };
  };
  runtime?: {
    stateRevision?: number;
    eventSeq?: number;
    activeTurnKind?: "regular" | "compact" | "rewind";
    contextUsage?: { used?: number; size?: number };
  };
  projection?: {
    contextWindow?: number;
    contextUsed?: number;
    status?: string;
    mode?: string;
    target?: ZcodeTarget | null;
    backgroundJobs?: Array<Record<string, unknown>>;
  };
  slashCommands?: ZcodeSlashCommand[];
  todos?: Array<{
    content: string;
    status: "pending" | "in_progress" | "completed";
    priority?: "high" | "medium" | "low";
  }>;
  messages?: unknown[];
}

interface PendingPermission {
  request: ZcodeServerRequest;
  logicalId?: string;
  kind: "permission" | "user_input" | "question";
  answer?: string;
  /** Original question batch for mapping Paseo's form answers back. */
  questions?: Array<Record<string, unknown>>;
  /** The call that asked; its timeline row is where the answers stay once the form closes. */
  toolCallId?: string;
}

/** One entry of the ZCode `session/subagents` listing. */
interface SubagentRef {
  childSessionId?: string;
  agentId?: string;
  toolCallId?: string;
  subagentType?: string;
  title?: string;
  status?: string;
  summary?: string;
  ended?: boolean;
}

interface SessionSubagentsResult {
  childSessionIds?: string[];
  running?: SubagentRef[];
  ended?: { total?: number; items?: SubagentRef[] };
}

/** A ZCode subagent child session attached to a parent Paseo session. */
interface SubagentChildRecord {
  paseoSessionId: string;
  childSessionId: string;
  toolCallId?: string;
  title?: string;
  adopted: boolean;
  /** Signatures of timeline rows already forwarded for this child. */
  emittedRows?: Set<string>;
  /** Set once the child's final turn state has been reported. */
  terminalEmitted?: boolean;
  pollTimer?: ReturnType<typeof setTimeout>;
  pollGeneration?: number;
}

function endedSubagentTurnState(status: string | undefined): "completed" | "failed" | "canceled" {
  if (status === "cancelled" || status === "canceled") return "canceled";
  if (status === "failed" || status === "timed_out" || status === "spawn_error" || status === "lost") return "failed";
  return "completed";
}

interface TurnState {
  turnId: string;
  started: boolean;
  /** Runs behind the provider's background turn instead of a Paseo turn of its own. */
  absorbed?: boolean;
  /** An absorbed turn that carries a Paseo prompt: it is the prompt's turn. */
  prompted?: boolean;
  /** Runs the rewind Paseo asked for; it is not reported as a Paseo turn. */
  revert?: boolean;
  text: string;
  reasoning: string;
  assistantMessageId?: string;
  emittedAssistant: Set<string>;
  /** Stable timeline id of the reasoning segment currently streaming. */
  reasoningId?: string;
  /** Length of `reasoning` already sent to Paseo for this segment. */
  reasoningSentLength?: number;
  /** Event time of the last reasoning snapshot sent while this segment streams. */
  reasoningSentAt?: number;
  /** First generated content (text, reasoning or tool input) of the open decode window. */
  firstContentAt?: number;
  /** Most recent generated content of the open decode window. */
  lastContentAt?: number;
  /** Earliest known start of the model request currently streaming. */
  requestAnchorAt?: number;
  /** Earliest known start of the turn's first model request. */
  firstAnchorAt?: number;
  /** Summed generated-content time across this turn's model requests. */
  decodeMs: number;
  /** Generated-content time of the model request that is currently streaming. */
  stepDecodeMs: number;
  /** Number of live usage rows emitted for this turn's model requests. */
  usageRows: number;
  /**
   * Continues the Paseo turn of an earlier ZCode turn that ran out of
   * allowance: it is reported in that turn's place.
   */
  continuation?: { paseoTurnId: string };
  /** Ran out of allowance and is waiting for the turn sent to resume it. */
  resumePending?: boolean;
  /** The account whose model the turn started on; a failure it reports is that account's. */
  providerId?: string;
  /**
   * Sent to resume a failed turn, but the user stopped the session before it
   * started: it is stopped at once and Paseo hears nothing of it.
   */
  stopped?: boolean;
  /** Fingerprint of the usage snapshot already reported by the last row. */
  lastUsageKey?: string;
  /** Whether any model streaming was observed since the last usage row. */
  stepSawStream: boolean;
  tools: Map<string, {
    name: string;
    input?: Record<string, unknown>;
    outcome?: "completed" | "failed";
    error?: string;
    log?: string;
  }>;
}

/** What a background task row last forwarded showed, and where it landed. */
interface BackgroundRowRecord {
  /** Lifecycle state. A change is news wherever the row lands. */
  lifecycle: string;
  /** The whole row. Two equal rows are one broadcast heard twice. */
  content: string;
  /** The Paseo turn the row landed in. */
  turnId?: string;
}

type RevertScope = "conversation" | "files" | "both";

/** How a rewind Paseo asked for ended: in ZCode's own report, or in a failure. */
type RewindOutcome = { response: string; resultType: string } | { failed: string };

/**
 * A rewind Paseo asked for. ZCode runs `/rewind` as a turn of its own that
 * changes the session but not the timeline; the request settles when that
 * turn ends.
 */
interface PendingRevert {
  /** The `/rewind …` line sent, which names the turn in its `turn.started`. */
  command: string;
  turnId?: string;
  /** `rewind.triggered` payloads of the rewind turn, in order. */
  triggered: Record<string, unknown>[];
  settle: (outcome: RewindOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A turn sent to resume one that ran out of allowance. When the failed turn
 * had started, the new turn continues its Paseo turn in its place; when it
 * failed before starting, the prompt is sent again and the new turn is the
 * prompt's own.
 */
interface PendingResume {
  /** The text sent: `turn.started` names it as the turn's input. */
  text: string;
  /** The failed ZCode turn, which keeps its Paseo turn open until the new one starts. */
  failedTurnId?: string;
  /** The failure as ZCode reported it, for when the resume is given up. */
  reason: string;
  /** The failure as the timeline notice put it. */
  notice: string;
  timer: ReturnType<typeof setTimeout>;
}

/** How long a resuming turn may take to start before the failure it was to spare stands after all. */
const RESUME_START_TIMEOUT_MS = 20_000;

/** How long an account's allowance as last read still stands in for a fresh read. */
const ALLOWANCE_TTL_MS = 2 * 60_000;

/** How often a running model request forwards the reasoning it has produced so far. */
const REASONING_STREAM_INTERVAL_MS = 500;

/** How the provider may be adapted, mainly for tests. */
export interface ZcodeProviderOptions {
  /** Whether a session moves to another coding-plan account when its allowance runs out; read for each decision. */
  failoverEnabled?: () => boolean;
  /** The API-key coding plans that may stand in for one another. */
  readFailoverAccounts?: () => FailoverAccount[];
  /** Allowance lookups used to rank those plans. */
  fetchAccountQuotas?: typeof fetchAccountQuotas;
  /** The live sessions the Skills RPCs list skills for. */
  skills?: ZcodeSkillsRegistry;
}

/** A settled tool call whose images are waited for in the session store. */
interface PendingToolImages {
  name: string;
  input: Record<string, unknown> | undefined;
  turnId: string;
  /** When the call's result came in; ZCode writes its attachments no earlier. */
  settledAt: number;
  /** The call's turn has ended, so the store holds all it ever will: the read at hand is its last. */
  ended?: boolean;
}

interface SessionState {
  /** Session ID assigned by Paseo; all ProviderEvents must use this. */
  paseoSessionId: string;
  /** Session ID from the ZCode CLI; used for app-server calls. */
  zcodeSessionId: string;
  turns: Map<string, TurnState>;
  contextWindow?: number;
  contextUsed?: number;
  pendingClientMessageId?: string;
  /** The rewind Paseo asked for, waiting for the ZCode turn that runs it. */
  revert?: PendingRevert;
  /** The turn sent to resume one that ran out of allowance, waiting for its `turn.started`. */
  failoverResume?: PendingResume;
  /** The failure being moved to another account, and the turn it belonged to; set while one is under way. */
  failoverBusy?: { turnId?: string; done: Promise<void> };
  /** A move to another account under way for this session; a later one waits for it. */
  failoverMoving?: Promise<void>;
  /**
   * The user stopped the session while a resume was on its way: a turn that
   * starts with this text, while the record is young, is stopped at once.
   * Paseo could not stop a turn that had not started.
   */
  failoverStopped?: { text: string; at: number };
  /** When Paseo last set the model explicitly; a manual choice outranks a cooldown that predates it. */
  manualModelAt?: number;
  /** The last prompt sent, to resend it when its turn fails before it starts. */
  lastPrompt?: {
    clientMessageId: string;
    text: string;
    attachments?: ZcodeImageAttachment[];
    /** The account it was sent on. */
    providerId?: string;
  };
  modelSelection?: ZcodeModelSelection;
  /**
   * The automatic model the session is on (`auto::GLM-5.4`), while it is on
   * one: its account is the plugin's to choose, and Paseo is told the
   * automatic model rather than the account `modelSelection` names.
   */
  autoModel?: string;
  mode?: string;
  /** Plan is an overlay on ZCode's permission mode, reported only by session.updated. */
  planEnabled?: boolean;
  ready: boolean;
  /** Set once Paseo closed the session; late async work must not emit events. */
  closed?: boolean;
  revision?: number;
  modeEventSeq?: number;
  catalog?: ProviderCatalog;
  /** True when this state represents a subagent child session. */
  child?: boolean;
  cwd?: string;
  /** The composer's 注入 Skills switch; skills stay out of the model's reach while it is off. */
  skillsInjected: boolean;
  /**
   * The session was opened with skills switched off. ZCode keeps the tool
   * list an open session was created with, so switching them back on takes
   * effect when the session is reopened.
   */
  skillsDeniedAtOpen?: boolean;
  /** Subagent children keyed by ZCode child session id; parents only. */
  subagents?: Map<string, SubagentChildRecord>;
  subagentSyncTimers?: Set<ReturnType<typeof setTimeout>>;
  subagentSyncRunning?: boolean;
  subagentSyncQueued?: boolean;
  /** Last emitted command catalog / goal / usage signatures. */
  commandsSignature?: string;
  goalSignature?: string;
  goalActive?: boolean;
  usageSignature?: string;
  compactionId?: string;
  compactionTrigger?: "manual" | "auto";
  /** The ZCode operation (`cmp_…`) the open marker stands for, once its event named one. */
  compactionOperation?: string;
  /** Tokens the compaction started from, as far as the events have said. */
  compactionPreTokens?: number;
  goalRefreshTimer?: ReturnType<typeof setTimeout>;
  /**
   * Provider-owned Paseo turn standing in for ZCode background work (a running
   * subagent fleet, a background shell) that outlives ZCode's own turn. The
   * plugin protocol has no background-work channel, so only an open turn keeps
   * Paseo showing the agent as running. Parents only.
   */
  backgroundTurnId?: string;
  /** Terminal state the open background turn reports once the work drains. */
  backgroundTurnState?: "completed" | "canceled";
  /**
   * A stop or a failed turn ends the background turn for good: leftover work
   * must not reopen it behind the user's back. Cleared by the next prompt.
   */
  backgroundTurnSuspended?: boolean;
  /** ZCode's latest background task inventory, keyed by task id. */
  backgroundJobs?: Map<string, Record<string, unknown>>;
  /** Background task rows already forwarded, keyed by task id. */
  backgroundRows?: Map<string, BackgroundRowRecord>;
  /**
   * The Paseo turn new timeline rows land in: the one announced last and not
   * settled yet, tracked the way Paseo tracks it. Paseo merges two tool rows
   * only inside one turn, so this decides whether a refreshed row updates the
   * one already shown or would land as a second one.
   */
  paseoTurnId?: string;
  backgroundReconcileTimer?: ReturnType<typeof setTimeout>;
  backgroundPollTimer?: ReturnType<typeof setTimeout>;
  /** Armed by an interrupt; the background tasks are cancelled when it fires. */
  backgroundStopTimer?: ReturnType<typeof setTimeout>;
  /**
   * The cancellation of background work a stop started, while it is under
   * way. Every task it cancels moves the session's revision, so a request
   * that names the revision waits for it.
   */
  backgroundStopWork?: Promise<void>;
  backgroundReconcileRunning?: boolean;
  backgroundReconcileQueued?: boolean;
  /** Tool calls that have settled and may have returned an image, waiting for ZCode to file their parts; and the reads that look for them. */
  toolImageCalls?: Map<string, PendingToolImages>;
  /** What the user answered to a waiting question, by the id of the call that asked, until ZCode reports that call. */
  questionAnswers?: Map<string, Record<string, string>>;
  toolImageTimer?: ReturnType<typeof setTimeout>;
  toolImageReads?: number;
  toolImageReading?: boolean;
}

/** The `/rewind` argument that names each Paseo revert scope. */
const REVERT_ARGUMENT: Record<RevertScope, string> = { conversation: "conversation", files: "code", both: "both" };

/** The scopes ZCode announces on `rewind.triggered` for a revert to have taken effect. */
const REVERT_EVENT_SCOPES: Record<RevertScope, string[]> = {
  conversation: ["conversation"],
  files: ["workspace"],
  both: ["workspace", "conversation"],
};

/** Why ZCode declined a rewind, keyed by its `rewind.triggered` reason. */
const REVERT_REASON_PRESENTATION: Record<string, string> = {
  target_checkpoint_not_found: "该消息之前没有工作区检查点，无法回退文件（ZCode 只在 Write / Edit 等文件工具执行前创建检查点）",
  no_checkpoint_available: "还没有可用的工作区检查点",
  checkpoint_required_for_workspace_rewind: "该消息已被上下文压缩覆盖且没有检查点，无法回退文件",
  target_message_not_found: "该消息不在当前对话分支中，可能已被更早的回退移除",
  target_message_is_not_user_prompt: "只能回退到用户消息之前",
  conversation_rewind_requires_session_store: "ZCode 会话存储不可用，无法回退对话",
  goal_rewind_requires_atomic_target_restore: "被移除的回合设置过目标，当前存储无法原子还原，无法回退对话",
};

const REVERT_TIMEOUT_MS = 30_000;

/**
 * Whether a finished `/rewind` turn did what Paseo asked. ZCode ends a
 * declined rewind as a successful turn whose only report is its response
 * text, so the scopes it announced decide and the text explains a refusal.
 */
export function rewindOutcome(
  scope: RevertScope,
  triggered: readonly Record<string, unknown>[],
  response: string,
  resultType: string,
): { ok: true; response: string } | { ok: false; message: string } {
  const label = scope === "files" ? "回退文件" : scope === "both" ? "回退对话和文件" : "回退对话";
  if (resultType !== "success") {
    return { ok: false, message: `ZCode ${label}失败：${response.trim() || resultType}` };
  }
  const declined = triggered.filter((payload) => payload.strategy === "unavailable");
  const missing = REVERT_EVENT_SCOPES[scope]
    .filter((eventScope) => !triggered.some((payload) => payload.scope === eventScope && payload.strategy !== "unavailable"));
  if (!missing.length) return { ok: true, response };
  const reason = typeof declined[0]?.reason === "string" ? declined[0].reason : "";
  const detail = (reason ? REVERT_REASON_PRESENTATION[reason] : undefined)
    || (/not available in the active conversation branch/.test(response)
      ? REVERT_REASON_PRESENTATION.target_message_not_found
      : /not a rewindable user prompt/.test(response)
        ? REVERT_REASON_PRESENTATION.target_message_is_not_user_prompt
        : response.trim() || "ZCode 未执行回退");
  return { ok: false, message: `ZCode 未能${label}：${detail}` };
}

function modelId(ref: { providerId: string; modelId: string }): string {
  return `${ref.providerId}::${ref.modelId}`;
}

function parseModelId(id: string): { providerId: string; modelId: string } | undefined {
  const parts = id.split("::");
  if (parts.length === 2 && parts[0] && parts[1]) return { providerId: parts[0], modelId: parts[1] };
  return undefined;
}

/** The automatic entry of a model: the model as Paseo lists it under the automatic provider. */
function autoModelId(modelName: string): string {
  return modelId({ providerId: AUTO_PROVIDER_ID, modelId: modelName });
}

/** The model an id is an automatic entry of, when it is one. */
function automaticModelOf(id: string | undefined): string | undefined {
  const ref = id ? parseModelId(id) : undefined;
  return ref?.providerId === AUTO_PROVIDER_ID ? ref.modelId : undefined;
}

/** What the automatic models are called, where the others are named after their account. */
const AUTO_MODEL_LABEL = "自动";

/** How Paseo is told what an automatic model is. */
const AUTO_MODEL_DESCRIPTION = "自动选择账号：新会话用周额度快重置的账号，之后沿用";

/**
 * The automatic model that runs what `id` names where it names it, when the
 * catalog has one: only on an account the automatic model may run on, since
 * the same model under an account outside the pool is billed elsewhere.
 */
function automaticTwin(
  automatic: readonly ProviderModel[],
  backing: ReadonlyMap<string, readonly FailoverAccount[]>,
  id: string | undefined,
): string | undefined {
  const ref = id ? parseModelId(id) : undefined;
  if (!ref || !backing.get(ref.modelId)?.some((account) => account.providerId === ref.providerId)) return undefined;
  return automatic.find((model) => model.id === autoModelId(ref.modelId))?.id;
}

/**
 * The automatic entry of each model that two or more accounts of one pool
 * offer. It is the model's first listing under the automatic provider's
 * name, so it has the same efforts and context window; an account whose own
 * id is that name keeps its entry.
 */
function automaticModels(
  available: readonly ZcodeAvailableModel[],
  models: readonly ProviderModel[],
  backing: ReadonlyMap<string, readonly FailoverAccount[]>,
): ProviderModel[] {
  const automatic: ProviderModel[] = [];
  for (const [modelName, accounts] of backing) {
    const entry = available.find((candidate) =>
      candidate.ref.modelId === modelName && candidate.ref.providerId === accounts[0].providerId);
    const first = models.find((model) => model.id === modelId({ providerId: accounts[0].providerId, modelId: modelName }));
    const id = autoModelId(modelName);
    if (!entry || !first || models.some((model) => model.id === id)) continue;
    automatic.push({
      ...first,
      id,
      label: `${AUTO_MODEL_LABEL}/${entry.label}`,
      description: AUTO_MODEL_DESCRIPTION,
    });
  }
  return automatic;
}

/** The reasoning effort a selection asks for: the one named, else the one before, else the model's own default. */
function reasoningLevelFor(
  model: ProviderModel,
  thinkingOption?: string | null,
  previousThinkingOption?: string,
): string | undefined {
  const levels = model.thinkingOptions ?? [];
  if (thinkingOption && !levels.some((level) => level.id === thinkingOption)) {
    throw new Error(`Reasoning effort "${thinkingOption}" is not supported by ${model.id}`);
  }
  const preferred = thinkingOption === null ? undefined : thinkingOption ?? previousThinkingOption;
  return levels.find((level) => level.id === preferred)?.id
    ?? levels.find((level) => level.id === model.defaultThinkingOptionId)?.id
    ?? levels.at(-1)?.id;
}

/**
 * The model an account offers, as ZCode is asked for it. An automatic model
 * is not one: its account is chosen first (`applyRequestedModel`).
 */
function resolveModelSelection(
  catalog: ProviderCatalog,
  id: string | undefined,
  thinkingOption?: string | null,
  previousThinkingOption?: string,
): ZcodeModelSelection {
  const ref = id ? parseModelId(id) : undefined;
  const model = catalog.models.find((entry) => entry.id === id);
  if (ref?.providerId === AUTO_PROVIDER_ID) {
    throw new Error(`The automatic model ${id} runs on an account of its own; it is not ZCode's to select`);
  }
  if (!ref || !model) throw new Error(`ZCode model is unavailable: ${id ?? "none"}`);
  const reasoningLevel = reasoningLevelFor(model, thinkingOption, previousThinkingOption);
  return reasoningLevel ? { ...ref, options: { reasoningLevel } } : ref;
}

/** The models Paseo can pick from: every account's own, each automatic one ahead of them. */
function buildCatalog(result: CreateOrResumeResult, pools: readonly FailoverAccount[][] = []): ProviderCatalog {
  const available = result.settings?.model?.available ?? [];
  const models: ProviderModel[] = available.map((entry) => {
    const thinkingOptions: ProviderThinkingOption[] | undefined = entry.reasoning?.levels?.map((level) => ({
      id: level.value,
      label: level.label ?? level.value,
    }));
    const model: ProviderModel = {
      id: modelId(entry.ref),
      label: `${entry.providerLabel ?? entry.ref.providerId}/${entry.label}`,
      description: entry.providerLabel,
      contextWindowMaxTokens: entry.contextWindow,
    };
    if (thinkingOptions?.length) {
      model.thinkingOptions = thinkingOptions;
      model.defaultThinkingOptionId = entry.reasoning?.defaultLevel;
    }
    return model;
  });
  const backing = automaticAccounts(pools, available.map((entry) => entry.ref));
  const automatic = automaticModels(available, models, backing);
  const selection = result.settings?.model?.current ?? result.session.model;
  const current = selection ? modelId(selection) : undefined;
  const catalog: ProviderCatalog = {
    models: [...automatic, ...models],
    modes: ZCODE_MODES,
    // A session that names no model starts on what ZCode starts it on, as an automatic model when it has one.
    defaultModel: automaticTwin(automatic, backing, current)
      ?? models.find((m) => m.id === current)?.id
      ?? automatic[0]?.id
      ?? models[0]?.id,
    defaultMode: result.settings?.mode?.current ?? result.projection?.mode ?? result.session.mode ?? "build",
  };
  return catalog;
}

/** Tool input can arrive as an object or as a JSON-encoded string. */
/** The id a permission option is announced under and answered by. */
function permissionActionId(option: Record<string, unknown>): string {
  return String(option.optionId ?? option.id ?? option.value ?? option.kind ?? "approve");
}

/**
 * Answer a tool permission the way the asking app-server validates it. ZCode
 * 4.1.2 validates the reply as the chosen option's own `response`
 * (`{decision, reason?, permissionUpdates?}`) and fails the whole request on
 * anything else, so the former `{approved}` answer turned every approval into
 * a denial. Options without a `response` belong to an older app-server that
 * still takes `{approved}`.
 */
export function zcodePermissionReply(options: unknown, response: ProviderPermissionResponse): Record<string, unknown> {
  const list = Array.isArray(options)
    ? options.filter((option): option is Record<string, unknown> => !!option && typeof option === "object" && !Array.isArray(option))
    : [];
  const allow = response.behavior === "allow";
  const decision = allow ? "allow" : "deny";
  const readDecision = (option: Record<string, unknown>): unknown =>
    option.response && typeof option.response === "object" && !Array.isArray(option.response)
      ? (option.response as Record<string, unknown>).decision
      : undefined;
  const chosen = list.find((option) => response.selectedActionId !== undefined
    && permissionActionId(option) === response.selectedActionId)
    ?? list.find((option) => readDecision(option) === decision);
  if (chosen && readDecision(chosen) !== undefined) return chosen.response as Record<string, unknown>;
  if (list.some((option) => readDecision(option) !== undefined)) {
    // A decision-shaped request whose options do not cover the answer.
    const reason = !allow && typeof response.message === "string" ? response.message.trim() : "";
    return reason ? { decision, reason } : { decision };
  }
  return { approved: allow };
}

function readToolInput(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Tool input that is not JSON stays opaque; the row falls back to its name.
    }
  }
  return undefined;
}

/** ZCode persists some tool parts with the original call under `state.raw`. */
function readRawToolInput(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return readToolInput((parsed as Record<string, unknown>).input);
  } catch {
    return undefined;
  }
}

/**
 * Timeline rows need a visible summary. When the tool input never reached the
 * stream (for example a tool scheduled without a preceding model streaming
 * event), structured details such as shell/read would render as a bare label,
 * so fall back to a plain text row until input arrives.
 */
function buildTimelineToolDetail(
  name: string,
  input: Record<string, unknown> | undefined,
): ProviderToolCallDetail {
  const detail = buildToolDetail(name, input);
  switch (detail.type) {
    case "shell":
      return detail.command.trim() ? detail : { type: "plain_text", label: name };
    case "read":
      return detail.filePath.trim() ? detail : { type: "plain_text", label: name };
    case "edit":
    case "write":
      return detail.filePath.trim() ? detail : { type: "plain_text", label: name };
    case "search":
      return detail.query.trim() ? detail : { type: "plain_text", label: name };
    case "fetch":
      return detail.url.trim() ? detail : { type: "plain_text", label: name };
    default:
      return detail;
  }
}

function buildToolDetail(name: string, input: Record<string, unknown> | undefined): ProviderToolCallDetail {
  const i = input ?? {};
  switch (name) {
    case "Bash":
      return { type: "shell", command: String(i.command ?? "") };
    case "Read":
      return { type: "read", filePath: String(i.file_path ?? i.filePath ?? "") };
    case "Edit":
    case "MultiEdit":
      return {
        type: "edit",
        filePath: String(i.file_path ?? i.filePath ?? ""),
        oldString: typeof i.old_string === "string" ? i.old_string : undefined,
        newString: typeof i.new_string === "string" ? i.new_string : undefined,
      };
    case "Write":
      return { type: "write", filePath: String(i.file_path ?? i.filePath ?? ""), content: String(i.content ?? "") };
    case "Grep":
    case "Glob":
      return { type: "search", query: String(i.query ?? i.pattern ?? ""), toolName: name === "Grep" ? "grep" : "glob" };
    case "WebSearch":
      return { type: "search", query: String(i.query ?? ""), toolName: "web_search" };
    case "WebFetch":
      return { type: "fetch", url: String(i.url ?? "") };
    case "Agent":
    case "Task":
      return {
        type: "sub_agent",
        subAgentType: typeof i.subagent_type === "string" ? i.subagent_type : undefined,
        description: typeof i.description === "string" ? i.description : undefined,
        log: "",
      };
    case "TodoWrite":
      return todoWriteDetail(input);
    case ASK_USER_QUESTION:
      return askUserQuestionDetail(input);
    default:
      return { type: "plain_text", label: name };
  }
}

/** The tool ZCode pauses on to ask the user; its call waits for `interaction/requestUserInput`. */
const ASK_USER_QUESTION = "AskUserQuestion";

/**
 * The row of a TodoWrite call: the list it wrote. The native todo item shows
 * the list as it stands now, once ZCode has filed the call, so the row is
 * where what one call wrote stays. Its label counts the list rather than
 * naming the tool again.
 */
function todoWriteDetail(input: Record<string, unknown> | undefined): ProviderToolCallDetail {
  const list = input?.todos;
  if (!Array.isArray(list)) return { type: "plain_text", label: "TodoWrite" };
  const todos = list.filter((todo): todo is Record<string, unknown> => !!todo && typeof todo === "object");
  const text = todos.map((todo) => {
    const mark = todo.status === "completed" ? "x" : todo.status === "in_progress" ? ">" : " ";
    return `- [${mark}] ${String(todo.content ?? "")}`;
  }).join("\n");
  const completed = todos.filter((todo) => todo.status === "completed").length;
  return text
    ? { type: "plain_text", label: `已完成 ${completed}/${todos.length}`, text }
    : { type: "plain_text", label: "TodoWrite", text: "（空列表）" };
}

/** The questions of an AskUserQuestion call, from whichever frame carried its input. */
function askUserQuestions(input: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  return Array.isArray(input?.questions)
    ? input.questions.filter((question): question is Record<string, unknown> => !!question && typeof question === "object")
    : [];
}

/**
 * The row of an AskUserQuestion call. The question form Paseo shows while the
 * call waits is gone once it is answered, so the row keeps what was asked, and
 * what was answered once the call is settled. Its label is the first
 * question's header, the form's title, rather than the tool's name again.
 */
function askUserQuestionDetail(
  input: Record<string, unknown> | undefined,
  /** The answers by question; a call still waiting has none. */
  answers?: ReadonlyMap<string, string>,
): ProviderToolCallDetail {
  const questions = askUserQuestions(input);
  const header = questions[0]?.header;
  const label = typeof header === "string" && header.trim() ? header.trim() : ASK_USER_QUESTION;
  const text = questions.map((question) => {
    const lines = [String(question.question ?? "").trim()];
    for (const option of Array.isArray(question.options) ? question.options : []) {
      if (!option || typeof option !== "object") continue;
      const optionLabel = String(option.label ?? "").trim();
      const description = typeof option.description === "string" ? option.description.trim() : "";
      if (optionLabel) lines.push(`- ${optionLabel}${description ? `：${description}` : ""}`);
    }
    const answer = answers?.get(String(question.question ?? ""));
    if (answer) lines.push(`回答：${answer}`);
    return lines.filter(Boolean).join("\n");
  }).join("\n\n");
  return text ? { type: "plain_text", label, text } : { type: "plain_text", label };
}

/**
 * The answers of a settled AskUserQuestion call, read from the line ZCode says
 * it gave the model. That line is all the session store keeps of them, so it
 * is what a replay has: each answer as `"question"="answer"`.
 */
function askUserQuestionAnswers(output: string, questions: Array<Record<string, unknown>>): Map<string, string> {
  const answers = new Map<string, string>();
  for (const question of questions) {
    const text = String(question.question ?? "");
    const opening = `"${text}"="`;
    const at = output.indexOf(opening);
    if (at < 0) continue;
    const from = at + opening.length;
    // The answer's closing quote comes before the next answer, a note on it, or the end of the sentence.
    const closing = /"(?:, "|" selected preview:|" user notes:|\.(?:\s|$)|$)/.exec(output.slice(from));
    const answer = output.slice(from, closing ? from + closing.index : undefined);
    if (answer) answers.set(text, answer);
  }
  return answers;
}

/**
 * The row of a settled call: the running row with what the call returned. A
 * question's call reports its answers as a line of text for the model, so its
 * row takes them from the answers the plugin forwarded instead, when it
 * forwarded them, and from that line otherwise.
 */
function settledToolDetail(
  name: string,
  input: Record<string, unknown> | undefined,
  output: string,
  sentAnswers?: Record<string, string>,
): ProviderToolCallDetail {
  if (name !== ASK_USER_QUESTION) return withOutput(buildTimelineToolDetail(name, input), output);
  return askUserQuestionDetail(
    input,
    sentAnswers ? new Map(Object.entries(sentAnswers)) : askUserQuestionAnswers(output, askUserQuestions(input)),
  );
}

function withOutput(detail: ProviderToolCallDetail, output: unknown): ProviderToolCallDetail {
  const text = typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output);
  switch (detail.type) {
    case "shell":
      return { ...detail, output: text.slice(0, 8000) };
    case "read":
      return { ...detail, content: text.slice(0, 8000) };
    case "search":
      return { ...detail, content: text.slice(0, 4000) };
    case "fetch":
      return { ...detail, result: text.slice(0, 4000) };
    case "sub_agent":
      return { ...detail, log: text.slice(0, 8000) };
    default:
      return detail;
  }
}

function emitTodos(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  todos: CreateOrResumeResult["todos"],
): void {
  if (!todos) return;
  emit({
    type: "timeline.item",
    sessionId: state.paseoSessionId,
    item: {
      type: "todo",
      id: `zcode:${state.zcodeSessionId}:todos`,
      items: todos.map((todo, index) => ({
        id: `zcode:${state.zcodeSessionId}:todo:${index}`,
        text: todo.content,
        completed: todo.status === "completed",
        status: todo.status,
      })),
    },
  });
}

/** A ZCode background task only counts as finished once it reports a terminal status. */
function backgroundJobStatus(job: Record<string, unknown>): "running" | "completed" | "failed" | "canceled" {
  const rawStatus = String(job.status ?? "running").toLowerCase();
  if (rawStatus === "failed" || rawStatus === "error") return "failed";
  if (rawStatus === "cancelled" || rawStatus === "canceled") return "canceled";
  return rawStatus === "completed" || rawStatus === "success" || rawStatus === "done" ? "completed" : "running";
}

/**
 * Forward one ZCode background task as a shell tool call. Paseo files a tool
 * row under the turn current when it arrives and merges two rows only inside
 * one turn, while ZCode keeps ended tasks listed: replaying the inventory
 * (every prompt re-reads the session) would add a row under each new message.
 * A task is therefore reported once per lifecycle state, and a change that is
 * only the output tail refreshes the row already shown instead of landing
 * elsewhere.
 */
function emitBackgroundJob(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  job: Record<string, unknown>,
  options: { snapshot?: boolean } = {},
): void {
  if (typeof job.taskId !== "string" || !job.taskId) return;
  const status = backgroundJobStatus(job);
  const command = typeof job.command === "string" ? job.command : "";
  const output = typeof job.outputTail === "string"
    ? job.outputTail
    : [job.stdoutTail, job.stderrTail].filter((value): value is string => typeof value === "string").join("\n");
  const base = {
    type: "tool_call" as const,
    id: `zcode:background:${job.taskId}`,
    callId: String(job.toolCallId ?? job.taskId),
    name: String(job.toolName ?? "Background task"),
    detail: withOutput({ type: "shell", command }, output),
  };
  const item: Extract<ProviderTimelineItem, { type: "tool_call" }> = status === "failed"
    ? { ...base, status, error: String(job.error ?? job.blockedReason ?? output ?? "Background task failed") }
    : { ...base, status, error: null };
  const lifecycle = JSON.stringify([status, item.callId, item.name, command, item.error]);
  const content = JSON.stringify(item);
  const record = state.backgroundRows?.get(job.taskId);
  if (record && lifecycle === record.lifecycle) {
    // The same state again: a snapshot re-read is a replay, and an identical
    // push is one broadcast heard twice.
    if (options.snapshot || content === record.content) return;
    // Only the output moved, which may update the row Paseo already shows:
    // the one that landed in the turn current now.
    if (state.paseoTurnId === undefined || record.turnId !== state.paseoTurnId) return;
  }
  (state.backgroundRows ??= new Map()).set(job.taskId, { lifecycle, content, turnId: state.paseoTurnId });
  emit({ type: "timeline.item", sessionId: state.paseoSessionId, item });
}

/** ZCode slash commands the plugin can execute through this provider. */
const SUPPORTED_BUILTIN_COMMANDS = new Set(["compact", "goal", "fork", "workflow", "dwf"]);

/** Builtins the plugin can run even when an older snapshot omits them. */
const FALLBACK_BUILTIN_COMMANDS: ProviderCommand[] = [
  { name: "compact", description: "压缩当前会话，可附加摘要说明", argumentHint: "[instructions]" },
  { name: "goal", description: "查看或设置当前会话目标", argumentHint: "[pause|resume|clear|replace <objective>|<objective>]" },
  { name: "fork", description: "从检查点创建分支会话", argumentHint: "[latest|checkpointId]" },
];

/** Provider-local commands for ZCode background tasks and session usage. */
const SYNTHETIC_COMMANDS: ProviderCommand[] = [
  { name: "tasks", description: "列出 ZCode 后台任务" },
  { name: "stop-task", description: "停止一个 ZCode 后台任务", argumentHint: "<taskId>" },
  { name: "usage", description: "查看当前 ZCode 会话的 token 用量" },
];

let commandNoticeSeq = 0;

function emitCommands(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  slashCommands: ZcodeSlashCommand[] | undefined,
): void {
  if (state.child) return;
  const byName = new Map<string, ProviderCommand>();
  for (const command of slashCommands ?? []) {
    if (!command || typeof command.name !== "string" || !command.name.trim()) continue;
    const name = command.name.trim().toLowerCase();
    if (command.source !== "custom" && !SUPPORTED_BUILTIN_COMMANDS.has(name)) continue;
    if (byName.has(name)) continue;
    byName.set(name, {
      name,
      description: typeof command.description === "string" ? command.description : name,
      ...(typeof command.inputHint === "string" && command.inputHint
        ? { argumentHint: command.inputHint }
        : {}),
    });
  }
  for (const command of FALLBACK_BUILTIN_COMMANDS) {
    if (!byName.has(command.name)) byName.set(command.name, command);
  }
  for (const command of SYNTHETIC_COMMANDS) {
    if (!byName.has(command.name)) byName.set(command.name, command);
  }
  const commands = [...byName.values()];
  const signature = JSON.stringify(commands);
  if (signature === state.commandsSignature) return;
  state.commandsSignature = signature;
  emit({ type: "session.commands", sessionId: state.paseoSessionId, commands });
}

function goalStatus(target: ZcodeTarget): { status: "running" | "completed"; label: string } {
  if (target.status === "complete") return { status: "completed", label: "Goal · complete" };
  if (target.status === "paused") return { status: "running", label: "Goal · paused" };
  if (target.status === "budget_limited") return { status: "running", label: "Goal · budget limited" };
  return { status: "running", label: "Goal · active" };
}

function emitGoal(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  target: ZcodeTarget | null | undefined,
): void {
  if (!target || typeof target.objective !== "string" || !target.objective.trim()) {
    if (!state.goalActive) return;
    state.goalActive = false;
    state.goalSignature = undefined;
    emit({
      type: "timeline.item",
      sessionId: state.paseoSessionId,
      item: {
        type: "tool_call",
        id: `zcode:${state.paseoSessionId}:goal`,
        callId: `zcode:${state.paseoSessionId}:goal`,
        name: "Goal",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Goal", text: "目标已清除", icon: "sparkles" },
      },
    });
    return;
  }
  const signature = JSON.stringify({
    objective: target.objective,
    status: target.status,
    tokensUsed: target.tokensUsed,
    tokenBudget: target.tokenBudget,
    timeUsedSeconds: target.timeUsedSeconds,
  });
  if (signature === state.goalSignature) return;
  state.goalSignature = signature;
  state.goalActive = true;
  const { status, label } = goalStatus(target);
  const lines = [target.objective];
  if (typeof target.tokensUsed === "number") {
    lines.push(
      "Tokens: " + target.tokensUsed +
      (typeof target.tokenBudget === "number" ? " / " + target.tokenBudget : ""),
    );
  }
  if (typeof target.timeUsedSeconds === "number") lines.push("Time: " + target.timeUsedSeconds + "s");
  emit({
    type: "timeline.item",
    sessionId: state.paseoSessionId,
    item: {
      type: "tool_call",
      id: `zcode:${state.paseoSessionId}:goal`,
      callId: `zcode:${state.paseoSessionId}:goal`,
      name: "Goal",
      status,
      error: null,
      detail: {
        type: "plain_text",
        label,
        text: lines.join("\n"),
        icon: "sparkles",
      },
    },
  });
}

function emitUsageContext(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  used: number | undefined,
  size: number | undefined,
): void {
  const usedTokens = typeof used === "number" ? used : state.contextUsed;
  const maxTokens = typeof size === "number" ? size : state.contextWindow;
  if (usedTokens === undefined && maxTokens === undefined) return;
  if (usedTokens !== undefined) state.contextUsed = usedTokens;
  const signature = String(usedTokens) + "/" + String(maxTokens);
  if (signature === state.usageSignature) return;
  state.usageSignature = signature;
  emit({
    type: "session.usage",
    sessionId: state.paseoSessionId,
    usage: {
      ...(maxTokens !== undefined ? { contextWindowMaxTokens: maxTokens } : {}),
      ...(usedTokens !== undefined ? { contextWindowUsedTokens: usedTokens } : {}),
    },
  });
}

/** One change to a ZCode compaction operation, as `session.updated` carries it. */
interface ZcodeCompactionUpdate {
  operationId: string;
  status: "started" | "retrying" | "skipped" | "completed" | "failed" | "interrupted";
  trigger: "manual" | "auto";
  preTokens?: number;
  reason?: string;
}

const COMPACTION_STATUSES = new Set(["started", "retrying", "skipped", "completed", "failed", "interrupted"]);

/**
 * ZCode projects its compaction timeline onto `session.updated`: one payload
 * per change to a `cmp_…` operation, for manual and automatic compactions
 * alike. The `state.updated` reasons only cover the `/compact` request, which
 * is why an automatic compaction used to pass without a row.
 */
function compactionUpdate(payload: Record<string, unknown>): ZcodeCompactionUpdate | undefined {
  const operationId = typeof payload.operationId === "string" ? payload.operationId : "";
  const status = typeof payload.status === "string" ? payload.status : "";
  if (!operationId || !COMPACTION_STATUSES.has(status) || typeof payload.trigger !== "string") return undefined;
  return {
    operationId,
    status: status as ZcodeCompactionUpdate["status"],
    trigger: payload.trigger === "manual" ? "manual" : "auto",
    ...(typeof payload.preCompactTokenCount === "number" ? { preTokens: payload.preCompactTokenCount } : {}),
    ...(typeof payload.reason === "string" && payload.reason ? { reason: payload.reason } : {}),
  };
}

function emitCompactionItem(
  emit: (event: ProviderEvent) => void,
  sessionId: string,
  id: string,
  status: "loading" | "completed",
  trigger: "manual" | "auto",
  preTokens?: number,
): void {
  emit({
    type: "timeline.item",
    sessionId,
    item: { type: "compaction", id, status, trigger, ...(typeof preTokens === "number" ? { preTokens } : {}) },
  });
}

/**
 * Paseo closes only the newest loading compaction row, so a compaction that
 * opens a second one leaves the first spinning forever. The `/compact`
 * request and the timeline event both announce a manual compaction, and an
 * automatic one announces each of its retries the same way: all of them share
 * the marker the first announcement opened.
 */
function openCompaction(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  trigger: "manual" | "auto",
  preTokens?: number,
  operation?: string,
): void {
  if (state.compactionId) {
    state.compactionOperation ??= operation;
    if (preTokens !== undefined) state.compactionPreTokens = preTokens;
    return;
  }
  state.compactionId = `zcode:${state.paseoSessionId}:compact:${operation ?? Date.now()}`;
  state.compactionTrigger = trigger;
  state.compactionOperation = operation;
  state.compactionPreTokens = preTokens;
  emitCompactionItem(emit, state.paseoSessionId, state.compactionId, "loading", trigger, preTokens);
}

/** Close the open marker, if any: one its event already closed is not reported twice. */
function closeCompaction(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  trigger?: "manual" | "auto",
  preTokens?: number,
): void {
  if (!state.compactionId) return;
  emitCompactionItem(
    emit,
    state.paseoSessionId,
    state.compactionId,
    "completed",
    trigger ?? state.compactionTrigger ?? "auto",
    preTokens ?? state.compactionPreTokens,
  );
  state.compactionId = undefined;
  state.compactionTrigger = undefined;
  state.compactionOperation = undefined;
  state.compactionPreTokens = undefined;
}

function applyCompactionUpdate(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  update: ZcodeCompactionUpdate,
): void {
  if (update.status === "started" || update.status === "retrying") {
    // A marker still open for another operation never heard its end. Close it
    // rather than leave it spinning underneath the new one.
    if (state.compactionId && state.compactionOperation && state.compactionOperation !== update.operationId) {
      closeCompaction(emit, state);
    }
    openCompaction(emit, state, update.trigger, update.preTokens, update.operationId);
    return;
  }
  if (state.compactionId) {
    closeCompaction(emit, state, update.trigger, update.preTokens);
  } else if (update.status === "completed") {
    // The start was never seen (the session opened mid-compaction, or an older
    // app-server); the finished compaction still belongs in the timeline.
    emitCompactionItem(
      emit,
      state.paseoSessionId,
      `zcode:${state.paseoSessionId}:compact:${update.operationId}`,
      "completed",
      update.trigger,
      update.preTokens,
    );
  }
  // What is left is a `skipped` compaction nobody opened a marker for.
  if (update.status === "failed" || update.status === "interrupted") {
    emitCommandNotice(
      emit,
      state,
      (update.status === "interrupted" ? "上下文压缩已中断" : "上下文压缩失败") + (update.reason ? "：" + update.reason : ""),
      "warning",
    );
  }
}

function emitCommandNotice(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  const text = message.trim();
  if (!text) return;
  commandNoticeSeq += 1;
  emit({
    type: "timeline.item",
    sessionId: state.paseoSessionId,
    item: {
      type: "notification",
      id: `zcode:${state.paseoSessionId}:command:${Date.now()}:${commandNoticeSeq}`,
      level,
      message: text,
    },
  });
}

function parseGoalCommand(args: string): { action: "show" | "set" | "replace" | "pause" | "resume" | "clear"; objective?: string } {
  const trimmed = args.trim();
  if (!trimmed) return { action: "show" };
  const [head, ...rest] = trimmed.split(/\s+/u);
  if (head === "pause" || head === "resume" || head === "clear") {
    return { action: head };
  }
  if (head === "replace") {
    const objective = rest.join(" ").trim();
    return objective ? { action: "replace", objective } : { action: "show" };
  }
  return { action: "set", objective: trimmed };
}

function parseForkTarget(args: string): Record<string, unknown> {
  const trimmed = args.trim();
  if (!trimmed || trimmed === "latest") return { kind: "latestCheckpoint" };
  return { kind: "checkpoint", checkpointId: trimmed };
}

function formatUsage(result: Record<string, unknown>): string {
  const entries: Array<[string, unknown]> = [
    ["total", result.totalTokens],
    ["input", result.inputTokens],
    ["output", result.outputTokens],
    ["reasoning", result.reasoningTokens],
    ["cache read", result.cacheReadTokens],
    ["cache write", result.cacheCreationTokens],
    ["requests", result.modelRequestCount],
    ["errors", result.modelErrorCount],
  ];
  return entries
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([label, value]) => label + ": " + value)
    .join("\n");
}

function formatTokenCount(value: number): string {
  if (value < 1000) return String(value);
  const scaled = value / 1000;
  return `${scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10}k`;
}

/**
 * Ceiling for a single stream's decode rate. The app-server can batch a whole
 * response into a burst of frames delivered within a few milliseconds, so any
 * figure above the ceiling is a forwarding artifact, not generation
 * throughput, and is discarded instead of reported.
 */
const MAX_PLAUSIBLE_TPS = 1000;

/**
 * Generation throughput for one model request: ZCode reports output tokens when
 * the request commits, while the plugin accumulates the request's
 * first-content → last-content time. This is the same decode-only definition
 * ZCode's own `tokensPerSecond` debug figure uses (`durationMs -
 * timeToFirstContentMs`); because the app-server forwards only delta frames, a
 * tool call, a model commit or the turn completion closes the segment. The
 * idle tail between the last content frame and the closing event is idle time,
 * not decoding, so it stays outside the window.
 */
function decodeTokPerSec(
  outputTokens: number | undefined,
  decodeMs: number | undefined,
): number | undefined {
  if (outputTokens === undefined || outputTokens <= 0 || decodeMs === undefined || decodeMs <= 0) return undefined;
  const tps = outputTokens / (decodeMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_PLAUSIBLE_TPS) return undefined;
  return tps;
}

function formatTokPerSec(tps: number): string {
  return `${tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10} tok/s`;
}

function openDecodeWindow(turn: TurnState, at: number): void {
  if (turn.firstContentAt === undefined) turn.firstContentAt = at;
  turn.lastContentAt = at;
  turn.requestAnchorAt ??= at;
  turn.firstAnchorAt ??= at;
  turn.stepSawStream = true;
}

function closeDecodeWindow(turn: TurnState): void {
  if (turn.firstContentAt === undefined || turn.lastContentAt === undefined) return;
  const elapsed = Math.max(0, turn.lastContentAt - turn.firstContentAt);
  turn.decodeMs += elapsed;
  turn.stepDecodeMs += elapsed;
  turn.firstContentAt = undefined;
  turn.lastContentAt = undefined;
}

interface UsageFields {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

function usageCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Normalize one model request's usage; older frames use cachedInputTokens. */
function readUsageFields(usage: Record<string, unknown>): UsageFields {
  const inputTokens = usageCount(usage.inputTokens);
  const outputTokens = usageCount(usage.outputTokens);
  const cacheReadTokens = usageCount(usage.cacheReadTokens) ?? usageCount(usage.cachedInputTokens);
  const cacheWriteTokens = usageCount(usage.cacheWriteTokens) ?? usageCount(usage.cachedWriteInputTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

function hasUsageTokens(fields: UsageFields): boolean {
  return [fields.inputTokens, fields.outputTokens, fields.cacheReadTokens, fields.cacheWriteTokens]
    .some((value) => value !== undefined && value > 0);
}

/** The context window a completed request occupies, matching ZCode's `T0e`. */
function contextTokensFromUsage(fields: UsageFields): number | undefined {
  const input = fields.inputTokens ?? (
    fields.cacheReadTokens !== undefined || fields.cacheWriteTokens !== undefined
      ? (fields.cacheReadTokens ?? 0) + (fields.cacheWriteTokens ?? 0)
      : undefined
  );
  if (input === undefined) return undefined;
  const total = input + (fields.outputTokens ?? 0);
  return total > 0 ? total : undefined;
}

/**
 * Only main-turn model requests count as the turn's steps. Compact, title and
 * subagent requests also carry the same `usage` and `content` payloads on
 * `session.updated`.
 */
function isMainTurnModelUsage(payload: Record<string, unknown>): boolean {
  const source = payload.querySource;
  return source === undefined || source === "main_turn";
}

/** One compact token accounting row for a model request (or a legacy turn). */
function usageNoticeItem(
  paseoSessionId: string,
  turnId: string,
  step: number | undefined,
  fields: UsageFields,
  speedTokPerSec: number | undefined,
): ProviderTimelineItem | undefined {
  const parts: string[] = [];
  if (fields.inputTokens !== undefined) parts.push(`输入 ${formatTokenCount(fields.inputTokens)}`);
  if (fields.cacheReadTokens !== undefined) parts.push(`缓存读 ${formatTokenCount(fields.cacheReadTokens)}`);
  if (fields.cacheWriteTokens !== undefined && fields.cacheWriteTokens > 0) {
    parts.push(`缓存写 ${formatTokenCount(fields.cacheWriteTokens)}`);
  }
  if (fields.outputTokens !== undefined) parts.push(`输出 ${formatTokenCount(fields.outputTokens)}`);
  if (speedTokPerSec !== undefined) parts.push(`速度 ${formatTokPerSec(speedTokPerSec)}`);
  if (!parts.length) return undefined;
  return {
    type: "notification",
    id: `zcode:${paseoSessionId}:usage:${turnId}${step === undefined ? "" : `:${step}`}`,
    level: "info",
    message: `Token 用量：${parts.join(" · ")}`,
  };
}

/** Fingerprint matching rule: identifies the same request's usage snapshot. */
function usageKey(fields: UsageFields): string {
  return [
    fields.inputTokens ?? -1,
    fields.cacheReadTokens ?? -1,
    fields.cacheWriteTokens ?? -1,
    fields.outputTokens ?? -1,
  ].join("/");
}

/**
 * Emit one row as soon as a main-turn model request commits. The app-server
 * pushes per-request usage on `session.updated` (the `ModelComplete` event), so
 * a multi-step turn reports token accounting while it is still running instead
 * of waiting for `turn.completed`.
 */
function emitStepUsage(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  turn: TurnState,
  usage: Record<string, unknown>,
  at: number,
): void {
  closeDecodeWindow(turn);
  const fields = readUsageFields(usage);
  // Requests the app-server batched into a burst of frames compress the
  // content span to nothing; fall back to the request's wall span (anchored
  // at its start frame, the previous commit or the turn start) so the row
  // still reports honest end-to-end throughput instead of dropping the speed.
  const wallMs = turn.requestAnchorAt === undefined ? undefined : at - turn.requestAnchorAt;
  const speed = decodeTokPerSec(fields.outputTokens, turn.stepDecodeMs)
    ?? decodeTokPerSec(fields.outputTokens, wallMs);
  turn.stepDecodeMs = 0;
  turn.requestAnchorAt = at;
  if (!hasUsageTokens(fields)) return;
  // The app-server re-broadcasts the final request's usage snapshot when the
  // turn settles: identical numbers with no model streaming since the last row
  // is that duplicate, not a new request, so it must not become a second row.
  const key = usageKey(fields);
  if (!turn.stepSawStream && key === turn.lastUsageKey) return;
  const step = turn.usageRows + 1;
  const item = usageNoticeItem(state.paseoSessionId, turn.turnId, step, fields, speed);
  if (!item) return;
  turn.usageRows = step;
  turn.lastUsageKey = key;
  turn.stepSawStream = false;
  emit({ type: "timeline.item", sessionId: state.paseoSessionId, item });
}

/**
 * Fallback for app-server versions that do not push per-request usage: emit the
 * turn total when the turn settles, preserving the previous behaviour.
 */
function emitTurnUsage(
  emit: (event: ProviderEvent) => void,
  state: SessionState,
  turn: TurnState,
  usage: Record<string, unknown>,
  at: number,
): void {
  const fields = readUsageFields(usage);
  if (!hasUsageTokens(fields)) return;
  const anchor = turn.firstAnchorAt ?? turn.requestAnchorAt;
  const wallMs = anchor === undefined ? undefined : at - anchor;
  const speed = decodeTokPerSec(fields.outputTokens, turn.decodeMs)
    ?? decodeTokPerSec(fields.outputTokens, wallMs);
  if (speed === undefined) return;
  const item = usageNoticeItem(state.paseoSessionId, turn.turnId, undefined, fields, speed);
  if (!item) return;
  emit({ type: "timeline.item", sessionId: state.paseoSessionId, item });
}

function historyOutput(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return value === undefined ? undefined : JSON.stringify(value);
  const chunks = value
    .filter((part): part is Record<string, unknown> => !!part && typeof part === "object")
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean);
  return chunks.length ? chunks.join("\n") : undefined;
}

/** A snapshot message's ZCode id, which is what a rewind targets. */
function historyMessageId(message: unknown): string | undefined {
  const info = (message as { info?: { messageId?: unknown } } | null)?.info;
  return typeof info?.messageId === "string" && info.messageId ? info.messageId : undefined;
}

/** File types ZCode shows the model as an image instead of text. */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|heic|heif|tiff?)$/i;

/**
 * Whether a finished tool call may have returned an image: ZCode's text
 * beside one says so, or the call read an image file. Only such a call has
 * its part looked up in the session store, where ZCode records its images.
 */
export function toolResultMayCarryImages(name: string, input: Record<string, unknown> | undefined, output: string): boolean {
  if (/\[Attached image\//i.test(output)) return true;
  const file = input?.file_path ?? input?.filePath ?? input?.path;
  return name === "Read" && typeof file === "string" && IMAGE_FILE.test(file);
}

/**
 * A transcript row ZCode marked user-visible, as `session/read` returns it:
 * its `info` and its parts. Older or incomplete snapshots without visibility
 * metadata must not leak the injected runtime context that shares the same
 * message store.
 */
function transcriptMessage(raw: unknown): { info: Record<string, unknown>; parts: unknown[] } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const message = raw as Record<string, unknown>;
  const info = message.info && typeof message.info === "object"
    ? message.info as Record<string, unknown>
    : undefined;
  const semantics = info?.semantics && typeof info.semantics === "object"
    ? info.semantics as Record<string, unknown>
    : undefined;
  if (!info || semantics?.transcriptVisibility !== "visible") return undefined;
  return { info, parts: Array.isArray(message.parts) ? message.parts : [] };
}

/**
 * The operation and the boundary a persisted compaction part names, wherever
 * the snapshot keeps them: `session/read` nests them in `metadata`; ZCode's
 * own session store keeps them on the part, and the checkpoint message's part
 * under `compactBoundary`.
 */
function compactionPartKeys(part: Record<string, unknown>): string[] {
  return [part, part.metadata, part.compactBoundary]
    .filter((value): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value))
    .flatMap((value) => [value.operationId, value.boundaryId])
    .filter((key): key is string => typeof key === "string" && !!key);
}

/** Convert the native ZCode snapshot returned by session/read into Paseo timeline rows. */
export function zcodeHistoryTimelineItems(
  messages: unknown,
  sessionId: string,
  childSessionIds?: Map<string, string>,
  /** The images each tool call returned, by call id, read from ZCode's session store; the snapshot leaves them out. */
  toolImages?: ReadonlyMap<string, readonly ZcodeToolImage[]>,
): ProviderTimelineItem[] {
  if (!Array.isArray(messages)) return [];
  const items: ProviderTimelineItem[] = [];
  /**
   * The operations and boundaries of the compactions whose `timeline` part
   * the visible transcript carries. ZCode persists a compaction twice in one
   * message: as that part, the one with the token counts, and as a
   * `compaction` part naming the same operation (the checkpoint message
   * repeats the latter). It is one row.
   */
  const replayedCompactions = new Set<string>();
  for (const raw of messages) {
    for (const rawPart of transcriptMessage(raw)?.parts ?? []) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type !== "timeline" || part.timelineType !== "context_compaction") continue;
      for (const key of compactionPartKeys(part)) replayedCompactions.add(key);
    }
  }
  for (const [messageIndex, raw] of messages.entries()) {
    const visible = transcriptMessage(raw);
    if (!visible) continue;
    const { info, parts } = visible;
    const role = info.role;
    const messageId = typeof info.messageId === "string" ? info.messageId : `zcode:history:${sessionId}:${messageIndex}`;
    // Persisted compaction/fork/verification markers are message parts, not
    // model text. Surface them before the role-specific replay below.
    for (const [partIndex, rawPart] of parts.entries()) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      const partId = typeof part.partId === "string" ? part.partId : `${messageId}:part:${partIndex}`;
      if (part.type === "compaction") {
        if (compactionPartKeys(part).some((key) => replayedCompactions.has(key))) continue;
        items.push({
          type: "compaction",
          id: partId,
          status: "completed",
          trigger: part.auto === true ? "auto" : "manual",
        });
        continue;
      }
      if (part.type !== "timeline") continue;
      if (part.timelineType === "context_compaction") {
        const failed = part.status === "failed" || part.status === "error";
        items.push({
          type: "compaction",
          id: partId,
          status: "completed",
          trigger: part.trigger === "manual" ? "manual" : "auto",
          ...(typeof part.preCompactTokenCount === "number" ? { preTokens: part.preCompactTokenCount } : {}),
        });
        if (failed) {
          items.push({
            type: "notification",
            id: `${partId}:failed`,
            level: "warning",
            message: "上下文压缩失败" + (typeof part.reason === "string" && part.reason ? "：" + part.reason : ""),
          });
        }
      } else if (part.timelineType === "goal_verification") {
        const verification = part.verification && typeof part.verification === "object"
          ? part.verification as Record<string, unknown>
          : {};
        const passed = verification.passed === true;
        items.push({
          type: "notification",
          id: partId,
          level: passed ? "info" : "warning",
          message: "Goal verification " + (passed ? "passed" : "not satisfied") +
            (typeof verification.reason === "string" && verification.reason ? "：" + verification.reason : ""),
        });
      } else if (part.timelineType === "session_fork") {
        items.push({
          type: "notification",
          id: partId,
          level: "info",
          message: "会话已从此处创建分支" +
            (typeof part.targetCheckpointId === "string" && part.targetCheckpointId
              ? "（" + part.targetCheckpointId + "）"
              : ""),
        });
      }
    }
    if (role === "user") {
      const text = parts
        .filter((part): part is Record<string, unknown> => !!part && typeof part === "object")
        .map((part) => part.type === "text" && typeof part.text === "string" ? part.text
          : part.type === "image" ? "[图片]" : part.type === "file" ? "[文件]" : "")
        .filter(Boolean)
        .join("");
      // The message that resumed a turn on another account is a notice on
      // the timeline, not a prompt of the user's.
      if (text === FAILOVER_RESUME_TEXT) {
        items.push({
          type: "notification",
          id: messageId,
          level: "info",
          message: "账号额度用完，已自动切换到其它账号继续",
        });
        continue;
      }
      // ZCode rewinds to before a message by its id, so a row that has one
      // carries it as the revert token for Paseo's rewind entry point.
      if (text) items.push({
        type: "user_message",
        id: messageId,
        messageId,
        text,
        ...(typeof info.messageId === "string" ? { revertToken: messageId } : {}),
      });
      continue;
    }
    if (role !== "assistant") continue;
    let pendingText = "";
    let textIndex = 0;
    const flushText = () => {
      if (!pendingText) return;
      const id = `${messageId}:text:${textIndex++}`;
      items.push({ type: "assistant_message", id, messageId: id, text: pendingText });
      pendingText = "";
    };
    for (const [partIndex, rawPart] of parts.entries()) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      const partId = typeof part.partId === "string" ? part.partId : `${messageId}:part:${partIndex}`;
      if (part.type === "text" && typeof part.text === "string") {
        pendingText += part.text;
      } else if (part.type === "reasoning" && typeof part.text === "string" && part.text) {
        flushText();
        items.push({ type: "reasoning", id: partId, text: part.text });
      } else if (part.type === "tool") {
        flushText();
        const name = typeof part.tool === "string" ? part.tool : typeof part.name === "string" ? part.name : "tool";
        const callId = typeof part.callId === "string" ? part.callId : `${messageId}:tool:${partIndex}`;
        const snapshot = part.state && typeof part.state === "object" ? part.state as Record<string, unknown> : {};
        const rawStatus = String(snapshot.status ?? part.status ?? "completed");
        const status = rawStatus === "error" || rawStatus === "failed" ? "failed"
          : rawStatus === "running" || rawStatus === "pending" ? "running" : "completed";
        const input = readToolInput(snapshot.input)
          ?? readToolInput(part.input)
          ?? readToolInput(part.arguments)
          ?? readRawToolInput(snapshot.raw);
        const output = historyOutput(snapshot.output);
        let detail = output === undefined
          ? buildTimelineToolDetail(name, input)
          : settledToolDetail(name, input, output);
        const childSessionId = childSessionIds?.get(callId);
        if (childSessionId && detail.type === "sub_agent") {
          detail = { ...detail, childSessionId };
        }
        items.push(status === "failed"
          ? { type: "tool_call", id: callId, callId, name, status, error: String(snapshot.error ?? output ?? `${name} failed`), detail }
          : { type: "tool_call", id: callId, callId, name, status, error: null, detail });
        // Images belong to a finished call, and each follows the call's row.
        if (status === "completed") {
          items.push(...zcodeImageItems(callId, name, toolImages?.get(callId) ?? [], zcodeToolSourceFile(input)));
        }
      }
    }
    flushText();
  }
  return items;
}

interface CatalogCache {
  at: number;
  catalog: ProviderCatalog;
}
const CATALOG_TTL_MS = 60_000;

/**
 * The account registration the app-server process currently holds. The CLI
 * keeps its last registry snapshot for as long as the registration is based
 * on an older built-in revision, so the revision is what tells a refresh that
 * models released since then are not visible yet.
 */
interface RegisteredAccounts {
  /** Provider ids the registration covers. */
  signature: string;
  builtinRevision: string;
  /**
   * Built-in config file the revision can be derived from. Set only once that
   * derivation matched the revision the CLI reported for itself.
   */
  builtinConfigPath?: string;
}

export function createZcodeProvider(options: ZcodeProviderOptions = {}): ProviderRegistration {
  return {
    id: "zcode",
    label: "ZCode",
    description: "ZCode (GLM) coding agent running locally through the ZCode app-server protocol.",
    icon: "zcode.svg",
    getCatalogCacheKey: async () => zcodeCatalogCacheKey({ cliPath: resolveZcodeCliPath() }),
    connect: async (request) => {
      const cliPath = resolveZcodeCliPath();
      const log = (message: string, detail?: unknown) =>
        console.log(`[zcode-provider] ${message}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 600));

      log("connect requested", { offered: request.capabilities });
      if (!cliPath) {
        throw new Error(
          "ZCode CLI not found. Install the ZCode desktop app or set ZCODE_CLI_PATH to zcode.cjs.",
        );
      }

      const failoverEnabled = options.failoverEnabled ?? readFailoverEnabled;
      const readPool = options.readFailoverAccounts ?? readFailoverAccounts;
      const fetchQuotas = options.fetchAccountQuotas ?? fetchAccountQuotas;
      /** Accounts known to have run out of allowance, for this app-server's lifetime. */
      const failoverCooldowns = new FailoverCooldowns();
      /** When each account's allowance was last read, so a wave of moves asks each account once. */
      const allowanceReads = new Map<string, { at: number; quota: AccountQuota | undefined }>();

      const dataDir = join(process.env.PASEO_HOME ?? join(process.env.HOME ?? "~", ".paseo"), "plugin-data", "zcode");
      const bridgeDir = join(dataDir, "bridge");
      mkdirSync(bridgeDir, { recursive: true });

      const client = new ZcodeProtocolClient({ cliPath, nodePath: resolveNodePath(), cwd: bridgeDir, onLog: log });
      // The Skills RPCs read catalogs through this connection's app-server. A
      // closed client must not start another one for a request that outlived
      // the connection.
      const skillsRequest: ZcodeCatalogRequest = (method, params) => client.isClosed
        ? Promise.reject(new Error("ZCode 连接已关闭"))
        : client.requestOk(method, params, 15_000);
      const removeSkillsRequester = options.skills?.addRequester(skillsRequest);
      // An app-server crash used to leave subscribed sessions "ready" with a
      // dead event stream: turns never ended and Paseo hung. Fail loudly
      // instead — the session closes in Paseo and reopening resumes it.
      client.onProcessExit((info) => {
        const spawnError = info.spawnError ? `（${info.spawnError.message}）` : "";
        for (const state of sessions.values()) {
          if (!state.ready || state.closed || state.child) continue;
          state.ready = false;
          state.pendingClientMessageId = undefined;
          dropPendingResume(state);
          failRevert(state, `zcode app-server 意外退出${spawnError}，回退未完成`);
          for (const [turnId, turn] of state.turns) {
            if (!turn.started || turn.revert) continue;
            emit({
              type: "session.turn",
              sessionId: state.paseoSessionId,
              turnId: turn.continuation?.paseoTurnId ?? turnId,
              state: "failed",
              error: { message: `zcode app-server 意外退出${spawnError}，本轮已中止` },
            });
          }
          state.turns.clear();
          // The background turn has no runtime left to stand for either;
          // leaving it open would keep Paseo showing the agent as running.
          if (state.backgroundTurnId) {
            emit({
              type: "session.turn",
              sessionId: state.paseoSessionId,
              turnId: state.backgroundTurnId,
              state: "failed",
              error: { message: `zcode app-server 意外退出${spawnError}，后台任务已中止` },
            });
            forgetBackgroundTurn(state);
          }
          emit({
            type: "session.runtime_failed",
            sessionId: state.paseoSessionId,
            error: { message: `zcode app-server 意外退出${spawnError}；重新打开会话可继续` },
          });
        }
      });
      const taskIndex = new ZcodeTaskIndex(cliPath);
      let catalogCache: CatalogCache | undefined;
      // Keyed by zcode session id for event lookup.
      const sessions = new Map<string, SessionState>();
      // Paseo session id -> zcode session id for input handling.
      const zcodeIdFor = new Map<string, string>();
      // Message ids removed by rewinds this connection saw, keyed by zcode
      // session id. They stay out of a replay even when the session store
      // that records the active branch cannot be read.
      const rewoundMessages = new Map<string, Set<string>>();
      // Restored-file reports of rewinds whose timeline Paseo rebuilds next,
      // keyed by zcode session id; the replay would drop a row sent earlier.
      const postReplayNotices = new Map<string, string>();
      let backgroundTurnSeq = 0;
      const permissions = new Map<string, PendingPermission>();
      // Permissions that are never answered must not accumulate forever; at
      // capacity the oldest entries (and their pending-id index rows) go.
      const rememberPermission = (permissionId: string, entry: PendingPermission) => {
        permissions.set(permissionId, entry);
        if (permissions.size > 256) {
          const oldest = permissions.keys().next().value;
          if (oldest !== undefined) {
            const dropped = permissions.get(oldest);
            permissions.delete(oldest);
            if (dropped?.logicalId && pendingPermissionIds.get(dropped.logicalId) === oldest) {
              pendingPermissionIds.delete(dropped.logicalId);
            }
          }
        }
      };
      const pendingPermissionIds = new Map<string, string>();
      const readAccounts = () => readAccountProviders({
        onSkip: (providerId, reason) => log("account provider skipped", { providerId, reason }),
      });
      let accountProviders = readAccounts();
      let registeredAccounts: RegisteredAccounts | undefined;
      const accountSignature = (providers: AccountProvider[]) => providers.map((p) => p.providerId).sort().join("\n");

      /** Registers the accounts and records what the app-server now holds; false when the CLI rejected it. */
      const registerAccounts = async (
        providers: AccountProvider[],
        builtinRevision: string,
        builtinConfigPath?: string,
      ): Promise<boolean> => {
        try {
          await registerAccountProviders(
            (method, params) => client.request(method, params),
            providers,
            builtinRevision,
          );
        } catch (error) {
          log("account provider registration failed", String(error));
          return false;
        }
        registeredAccounts = {
          signature: accountSignature(providers),
          builtinRevision,
          ...(builtinConfigPath ? { builtinConfigPath } : {}),
        };
        log("account providers registered", providers.map((p) => p.providerId));
        return true;
      };

      // Account providers must be registered before they can be used. The
      // registration lives in the app-server process, so it is redone whenever
      // that process is replaced.
      const ensureAccountProviders = async () => {
        if (registeredAccounts || !accountProviders.length) return;
        // Force the CLI to start, then wait for its registry-ready log line —
        // unless it was already running and logged that line long ago.
        const coldStart = client.childPid === undefined;
        const spawnedAt = Date.now();
        await client.request("session/list", {}).catch(() => undefined);
        // Resolved just after the spawn: the file this process was given.
        const builtinConfigPath = resolveBuiltinProviderConfig();
        let revision: string | undefined;
        for (let i = 0; coldStart && i < 30 && !revision; i++) {
          revision = readBuiltinRevision(spawnedAt);
          if (!revision) await new Promise((r) => setTimeout(r, 300));
        }
        // Nothing was registered in this process yet, so a revision derived
        // from the file can only add accounts, never replace a working set.
        revision ??= builtinRevisionFor(builtinConfigPath);
        if (!revision) {
          log("account providers not registered: builtin revision not found");
          return;
        }
        // The file-derived revision drives later refreshes only once it
        // matches what this CLI build reported for itself.
        const fileRevision = builtinRevisionFor(builtinConfigPath);
        await registerAccounts(accountProviders, revision, fileRevision === revision ? builtinConfigPath : undefined);
      };
      client.onProcessExit(() => {
        registeredAccounts = undefined;
      });

      /**
       * Explicit catalog refresh: accounts connected or logged into in the
       * desktop app since the last read, and ZCode's built-in provider config
       * when the desktop app wrote a newer release.
       */
      const refreshAccountProviders = async () => {
        accountProviders = readAccounts();
        if (!registeredAccounts) return ensureAccountProviders();
        // An empty read (credentials mid-rewrite, keychain hiccup) must never
        // change a working registration.
        const readable = accountProviders.length > 0;
        const accountsChanged = readable && accountSignature(accountProviders) !== registeredAccounts.signature;
        const builtinConfigPath = registeredAccounts.builtinConfigPath;
        const builtinRevision = builtinRevisionFor(builtinConfigPath);
        const builtinMoved = builtinRevision !== undefined && builtinRevision !== registeredAccounts.builtinRevision;
        if (readable && builtinRevision && (accountsChanged || builtinMoved)) {
          await registerAccounts(accountProviders, builtinRevision, builtinConfigPath);
          return;
        }
        if (accountsChanged || builtinMoved) {
          log("account registration left as is", { accountsChanged, builtinMoved, readable });
        }
        // The registration still applies: have the CLI re-read the user's
        // provider config now instead of on its next file poll.
        await client.request("provider/refreshRegistry", { reason: "paseo-catalog-refresh" }).catch(() => undefined);
      };

      /**
       * ZCode activates a resumed session asynchronously and rejects protocol
       * calls until its lifecycle reports ready. `ensureReady` is the explicit
       * barrier; app-server versions without it fail that probe, so a missing
       * method is remembered and callers retry the operation itself.
       */
      let runtimeReadyApi = true;
      const ensureRuntimeReady = async (zcodeSessionId: string): Promise<void> => {
        if (!runtimeReadyApi) return;
        try {
          await client.requestOk("session/lifecycle/ensureReady", { sessionId: zcodeSessionId }, 60_000);
        } catch (error) {
          const code = (error as { code?: number }).code;
          const message = error instanceof Error ? error.message : String(error);
          if (code === -32601 || /unknown method|method not found|not supported/i.test(message)) {
            runtimeReadyApi = false;
          }
        }
      };

      const runtimeNotReady = (error: unknown): boolean => {
        const message = error instanceof Error ? error.message : String(error);
        return /Session runtime is not ready|runtimeNotReady/i.test(message);
      };

      const withRuntimeReady = async <T>(
        zcodeSessionId: string,
        operation: () => Promise<T>,
        attempts = 6,
      ): Promise<T> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await operation();
          } catch (error) {
            if (!runtimeNotReady(error) || attempt >= attempts) throw error;
            await new Promise<void>((resolve) => setTimeout(resolve, Math.min(1_000, 150 * 2 ** attempt)));
            await ensureRuntimeReady(zcodeSessionId);
          }
        }
      };

      let listener: ((event: ProviderEvent) => void) | undefined;
      let queued: ProviderEvent[] = [];
      const emit = (event: ProviderEvent) => {
        if (event.type === "session.turn") {
          const state = stateByPaseoId(event.sessionId);
          if (state) {
            if (event.state === "started") state.paseoTurnId = event.turnId;
            else if (state.paseoTurnId === event.turnId) state.paseoTurnId = undefined;
          }
        }
        if (listener) listener(event);
        else {
          queued.push(event);
          // A listener that never attaches must not grow the queue forever.
          if (queued.length > 2_000) queued.splice(0, queued.length - 2_000);
        }
      };

      /**
       * Resolve the state for one ZCode session and keep it bound to the Paseo
       * session using it now. A ZCode session can outlive the Paseo provider
       * session that opened it (a failed open, a fast close/reopen, or an agent
       * reload). Child subsessions carry `state.paseoSessionId` as their parent,
       * and Paseo kills the whole provider connection when a child references a
       * parent session it no longer has negotiated. Rebinding at every open is
       * what keeps that id current.
       */
      const stateFor = (paseoSessionId: string, zcodeSessionId: string): SessionState => {
        let state = sessions.get(zcodeSessionId);
        if (!state) {
          state = {
            paseoSessionId,
            zcodeSessionId,
            turns: new Map(),
            ready: false,
            subagents: new Map(),
            skillsInjected: true,
          };
          sessions.set(zcodeSessionId, state);
          zcodeIdFor.set(paseoSessionId, zcodeSessionId);
          return state;
        }
        if (state.paseoSessionId !== paseoSessionId) {
          const previous = state.paseoSessionId;
          // Children and pending adoptions belong to the superseded Paseo
          // session. Detach them before the new owner starts so they can never
          // announce a parent session Paseo has already closed.
          log("session rebound to a new Paseo session", { zcodeSessionId, previous, paseoSessionId });
          closeSubagents(state);
          options.skills?.unregisterSession(previous);
          state.paseoSessionId = paseoSessionId;
          state.closed = false;
          state.ready = false;
          state.revision = undefined;
          state.modeEventSeq = undefined;
          state.planEnabled = undefined;
          if (zcodeIdFor.get(previous) === zcodeSessionId) zcodeIdFor.delete(previous);
          zcodeIdFor.set(paseoSessionId, zcodeSessionId);
        }
        return state;
      };

      const stateByPaseoId = (paseoSessionId: string): SessionState | undefined => {
        for (const state of sessions.values()) {
          if (state.paseoSessionId === paseoSessionId) return state;
        }
        return undefined;
      };

      /**
       * Keep ZCode's background task inventory. Snapshots and a
       * `session.updated` carrying `backgroundJobs` hold the whole list and
       * replace it; a `session.updated` for one changed task is merged.
       */
      const rememberBackgroundJobs = (
        state: SessionState,
        jobs: unknown,
        replace: boolean = false,
      ): void => {
        if (!Array.isArray(jobs)) return;
        const inventory = replace ? new Map<string, Record<string, unknown>>() : new Map(state.backgroundJobs);
        for (const job of jobs) {
          if (!job || typeof job !== "object" || Array.isArray(job)) continue;
          const record = job as Record<string, unknown>;
          const taskId = String(record.taskId ?? "");
          if (taskId) inventory.set(taskId, record);
        }
        state.backgroundJobs = inventory;
      };

      const applyOfficialState = (state: SessionState, snapshot: Partial<CreateOrResumeResult>): void => {
        if (snapshot.session?.sessionId && snapshot.session.sessionId !== state.zcodeSessionId) {
          throw new Error("ZCode returned a snapshot for a different session");
        }
        const revision = snapshot.runtime?.stateRevision;
        if (revision !== undefined && state.revision !== undefined && revision < state.revision) return;
        if (revision !== undefined) state.revision = revision;
        const settings = snapshot.settings;
        const selection = settings?.model?.current ?? snapshot.session?.model;
        if (selection) {
          const reasoningLevel = selection.options?.reasoningLevel ?? settings?.thoughtLevel?.current;
          state.modelSelection = {
            providerId: selection.providerId,
            modelId: selection.modelId,
            ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
          };
          // An automatic model is free to change account, not model: one
          // ZCode now reports under another model is an account's own.
          if (state.autoModel !== undefined && automaticModelOf(state.autoModel) !== selection.modelId) {
            state.autoModel = undefined;
          }
        } else if (settings?.thoughtLevel && state.modelSelection) {
          const reasoningLevel = settings.thoughtLevel.current;
          state.modelSelection = {
            providerId: state.modelSelection.providerId,
            modelId: state.modelSelection.modelId,
            ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
          };
        }
        // The session projection can retain the mode from its last message;
        // settings.mode.current is the live selection confirmed by ZCode.
        // Plan is not a snapshot mode: ZCode stores it as planEnabled on top
        // of the permission mode (which may be "build" or "yolo"), so keep
        // the plan overlay until session.updated explicitly clears it.
        const snapshotMode = settings?.mode?.current ?? snapshot.projection?.mode ?? snapshot.session?.mode;
        if (snapshotMode) {
          state.mode = state.planEnabled === true ? "plan" : snapshotMode;
        }
        if (settings?.model?.available) {
          const incoming = buildCatalog({ session: { sessionId: state.zcodeSessionId }, settings }).models;
          const models = new Map((state.catalog?.models ?? []).map((model) => [model.id, model]));
          for (const model of incoming) models.set(model.id, model);
          state.catalog = { ...state.catalog, models: [...models.values()], modes: state.catalog?.modes ?? ZCODE_MODES };
        }
        const selected = state.catalog?.models.find((model) => model.id === (state.modelSelection && modelId(state.modelSelection)));
        state.contextWindow = snapshot.projection?.contextWindow ?? selected?.contextWindowMaxTokens ?? state.contextWindow;
        if (typeof snapshot.projection?.contextUsed === "number") {
          state.contextUsed = snapshot.projection.contextUsed;
        }
        rememberBackgroundJobs(state, snapshot.projection?.backgroundJobs, true);
      };

      client.onStateUpdate((update) => {
        const state = sessions.get(update.sessionId);
        if (!state || (update.scope && update.scope !== "session")
          || (state.revision !== undefined && update.revision < state.revision)) return;
        const patch = update.patch && typeof update.patch === "object" && !Array.isArray(update.patch)
          ? update.patch as Record<string, unknown>
          : {};
        applyOfficialState(state, {
          settings: update.patch as CreateOrResumeResult["settings"],
          runtime: { stateRevision: update.revision },
        });
        if (state.ready && state.catalog) emitSessionConfig(state, state.catalog);
        const reason = typeof update.reason === "string" ? update.reason : "";
        if (reason === "compact_started") {
          openCompaction(emit, state, state.compactionTrigger ?? "manual");
        } else if (reason === "session_compacted") {
          closeCompaction(emit, state);
          scheduleGoalRefresh(state);
        } else if (reason === "session_compact_failed" || reason === "session_compact_cancelled") {
          // The timeline event reports the outcome first; a marker still open
          // here means that event never came.
          if (state.compactionId) {
            closeCompaction(emit, state);
            emitCommandNotice(
              emit,
              state,
              reason === "session_compact_cancelled" ? "上下文压缩已取消" : "上下文压缩失败",
              "warning",
            );
          }
          scheduleGoalRefresh(state);
        } else if (reason.includes("goal")) {
          scheduleGoalRefresh(state);
        }
        // A cancelled task changes what the background turn stands for.
        if (reason.includes("background")) scheduleBackgroundReconcile(state);
        if (patch.target !== undefined) emitGoal(emit, state, patch.target as ZcodeTarget | null);
      });

      const turnFor = (state: SessionState, turnId: string): TurnState => {
        let turn = state.turns.get(turnId);
        if (!turn) {
          turn = {
            turnId,
            started: false,
            text: "",
            reasoning: "",
            emittedAssistant: new Set(),
            decodeMs: 0,
            stepDecodeMs: 0,
            usageRows: 0,
            stepSawStream: false,
            tools: new Map(),
          };
          state.turns.set(turnId, turn);
        }
        return turn;
      };

      const emitAssistantOnce = (state: SessionState, turn: TurnState, text: string) => {
        const hash = text.trim();
        if (!hash || turn.emittedAssistant.has(hash)) return;
        turn.emittedAssistant.add(hash);
        emit({
          type: "timeline.item",
          sessionId: state.paseoSessionId,
          item: { type: "assistant_message", id: turn.assistantMessageId ?? turn.turnId, text },
        });
      };

      /**
       * Send the thought produced so far. Paseo keeps one row per item id and
       * appends only what is new, so repeated snapshots grow that row instead
       * of duplicating it.
       */
      const emitReasoningSoFar = (state: SessionState, turn: TurnState): boolean => {
        if (!turn.reasoning.trim() || turn.reasoning.length === (turn.reasoningSentLength ?? 0)) return false;
        turn.reasoningId ??= `${turn.assistantMessageId ?? turn.turnId}:reasoning:${turn.emittedAssistant.size}`;
        emit({
          type: "timeline.item",
          sessionId: state.paseoSessionId,
          item: {
            type: "reasoning",
            id: turn.reasoningId,
            text: turn.reasoning,
          },
        });
        turn.reasoningSentLength = turn.reasoning.length;
        return true;
      };

      const flushReasoning = (state: SessionState, turn: TurnState) => {
        emitReasoningSoFar(state, turn);
        turn.reasoning = "";
        turn.reasoningId = undefined;
        turn.reasoningSentLength = 0;
        turn.reasoningSentAt = undefined;
      };

      client.onServerRequest((request) => {
        if (request.method === "interaction/requestProviderRuntimeHeaders") {
          const providerId = String(request.params?.providerId ?? "");
          const account = accountProviders.find((p) => p.providerId === providerId);
          if (!account) {
            client.replyServerRequest(request.id, { headersApplied: false });
            return true;
          }
          // Only API-key accounts are registered, so the key travels as-is and
          // no token exchange can fail mid-session.
          client.replyServerRequest(request.id, {
            headersApplied: true,
            requestAuth: { apiKey: account.apiKey },
          });
          return true;
        }
        if (request.method === "interaction/requestPermission") {
          const params = request.params ?? {};
          const zcodeSessionId = String(params.sessionId ?? "");
          const toolName = String(params.toolName ?? params.tool ?? "permission");
          const logicalId = typeof params.requestId === "string" && params.requestId
            ? `${zcodeSessionId}:${params.requestId}`
            : undefined;
          log("permission request", { sessionId: zcodeSessionId, toolName, requestId: params.requestId });
          const state = sessions.get(zcodeSessionId);
          if (!state) {
            log("permission for unknown session, denying", zcodeSessionId);
            client.replyServerRequest(request.id, zcodePermissionReply(params.options, { behavior: "deny" }));
            return true;
          }
          if (logicalId && pendingPermissionIds.has(logicalId)) {
            log("permission reannouncement coalesced", { sessionId: zcodeSessionId, toolName });
            return true;
          }
          const permissionId = String(request.id);
          rememberPermission(permissionId, { request, logicalId, kind: "permission" });
          if (logicalId) pendingPermissionIds.set(logicalId, permissionId);
          const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
          const toolInput = params.input && typeof params.input === "object" && !Array.isArray(params.input)
            ? params.input as Record<string, unknown>
            : undefined;
          const command = typeof toolInput?.command === "string" ? toolInput.command : undefined;
          emit({
            type: "session.permission",
            sessionId: state.paseoSessionId,
            request: {
              id: permissionId,
              name: toolName,
              kind: "tool",
              title: String(params.title ?? params.prompt ?? toolName),
              description: typeof params.description === "string"
                ? params.description
                : typeof params.reason === "string" ? params.reason : command,
              detail: toolInput ? buildToolDetail(toolName, toolInput) : undefined,
              actions: options.slice(0, 4).map((option) => {
                const raw = permissionActionId(option);
                const isDeny = /deny|reject|cancel/i.test(raw);
                return {
                  id: raw,
                  label: String(option.label ?? option.name ?? (isDeny ? "Deny" : "Allow")),
                  behavior: isDeny ? ("deny" as const) : ("allow" as const),
                };
              }),
            },
          });
          return true;
        }
        if (request.method === "interaction/requestUserInput") {
          const params = request.params ?? {};
          const zcodeSessionId = String(params.sessionId ?? "");
          const state = sessions.get(zcodeSessionId);
          const schema = params.schema && typeof params.schema === "object" && !Array.isArray(params.schema)
            ? params.schema as Record<string, unknown>
            : undefined;
          const input = params.input && typeof params.input === "object" && !Array.isArray(params.input)
            ? params.input as Record<string, unknown>
            : undefined;
          const toolName = String(params.toolName ?? schema?.toolName ?? "user_input");
          const logicalId = typeof params.requestId === "string" && params.requestId
            ? `${zcodeSessionId}:${params.requestId}`
            : undefined;
          const questions = Array.isArray(params.questions) ? params.questions as Array<Record<string, unknown>> : [];
          if (!state) {
            log("user input for unknown session, declining", zcodeSessionId);
            client.replyServerRequest(request.id, { action: "decline" });
            return true;
          }
          if (logicalId && pendingPermissionIds.has(logicalId)) {
            log("user input reannouncement coalesced", { sessionId: zcodeSessionId, toolName });
            return true;
          }

          const isPlanApproval = schema?.interaction === "plan_approval"
            || toolName === "ExitPlanMode";
          if (!isPlanApproval) {
            const headers = new Set<string>();
            const entries: Array<Record<string, unknown>> = [];
            const formQuestions = questions.map((question, index) => {
              const questionText = typeof question.question === "string" ? question.question : "";
              const base = (typeof question.header === "string" && question.header.trim())
                ? question.header.trim()
                : questionText.trim().slice(0, 40) || `Question ${index + 1}`;
              let header = base;
              let suffix = 2;
              while (headers.has(header)) header = `${base} (${suffix++})`;
              headers.add(header);
              const options = Array.isArray(question.options)
                ? question.options
                  .filter((option): option is Record<string, unknown> => !!option && typeof option === "object")
                  .map((option) => {
                    const label = String(option.label ?? option.value ?? "").trim() || "Option";
                    const description = typeof option.description === "string"
                      ? option.description
                      : typeof option.preview === "string" ? option.preview : undefined;
                    return { label, ...(description ? { description } : {}) };
                  })
                : [];
              entries.push({ header, question: questionText, options });
              return {
                header,
                question: questionText,
                options,
                multiSelect: question.multiSelect === true,
                allowOther: true,
                allowEmpty: options.length === 0,
              };
            });
            if (!formQuestions.length) {
              log("user input request without questions, declining", { sessionId: zcodeSessionId, toolName });
              client.replyServerRequest(request.id, { action: "decline" });
              return true;
            }
            const permissionId = String(request.id);
            rememberPermission(permissionId, {
              request,
              logicalId,
              kind: "question",
              questions: entries,
              toolCallId: typeof params.toolCallId === "string" ? params.toolCallId : undefined,
            });
            if (logicalId) pendingPermissionIds.set(logicalId, permissionId);
            emit({
              type: "session.permission",
              sessionId: state.paseoSessionId,
              request: {
                id: permissionId,
                name: toolName,
                kind: "question",
                title: String(formQuestions[0]?.header ?? "Question"),
                description: typeof questions[0]?.question === "string" ? questions[0].question as string : undefined,
                input: { questions: formQuestions },
                actions: [],
              },
            });
            return true;
          }

          log("user input request", {
            sessionId: zcodeSessionId,
            toolName,
            requestId: params.requestId,
            kind: "plan",
          });
          const permissionId = String(request.id);
          const firstQuestion = questions[0];
          const options = firstQuestion && Array.isArray(firstQuestion.options)
            ? firstQuestion.options as Array<Record<string, unknown>>
            : [];
          const actions = options.slice(0, 3).map((option) => {
            const raw = String(option.value ?? option.id ?? option.optionId ?? option.label ?? "answer");
            return {
              id: raw,
              label: raw === "approve" ? "批准并开始实施" : String(option.label ?? option.name ?? raw),
              behavior: "allow" as const,
              intent: "implement_resume" as const,
            };
          });
          const fallbackAnswer = "approve";
          const plan = typeof input?.plan === "string" ? input.plan : undefined;
          permissions.set(permissionId, {
            request,
            logicalId,
            kind: "user_input",
            answer: fallbackAnswer,
          });
          if (logicalId) pendingPermissionIds.set(logicalId, permissionId);
          emit({
            type: "session.permission",
            sessionId: state.paseoSessionId,
            request: {
              id: permissionId,
              name: toolName,
              kind: "plan",
              title: "请求批准实施计划",
              description: firstQuestion && typeof firstQuestion.question === "string"
                ? firstQuestion.question
                : "批准后退出计划模式并开始实施。",
              detail: plan ? { type: "plan", text: plan } : undefined,
              // Paseo's plan card renders the body from metadata.planText
              // (falling back to input.plan); detail is not displayed here.
              metadata: plan ? { planText: plan } : undefined,
              actions: [
                ...(actions.length ? actions : [{
                  id: fallbackAnswer,
                  label: "批准并开始实施",
                  behavior: "allow" as const,
                  intent: "implement_resume" as const,
                }]),
                { id: "decline", label: "拒绝计划", behavior: "deny" as const, intent: "dismiss" as const },
              ],
            },
          });
          return true;
        }
        return false;
      });

      /**
       * End the rewind Paseo asked for. With a turn id only that turn's end
       * counts; without one the rewind fails where it stands (a timeout, the
       * session or the app-server going away).
       */
      const settleRevert = (state: SessionState, turnId: string | undefined, outcome: RewindOutcome): void => {
        if (turnId) state.turns.delete(turnId);
        const pending = state.revert;
        if (!pending || (turnId && pending.turnId !== turnId)) return;
        state.revert = undefined;
        clearTimeout(pending.timer);
        pending.settle(outcome);
      };

      const failRevert = (state: SessionState | undefined, message: string): void => {
        if (state?.revert) settleRevert(state, undefined, { failed: message });
      };

      /**
       * Tell Paseo which ZCode message a submitted prompt became. Paseo folds
       * the row into the prompt it already shows, and its rewind entry point
       * needs the message id as the revert token.
       */
      const echoPromptMessageId = (state: SessionState, clientMessageId: string, payload: Record<string, unknown>): void => {
        const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
        // The turn's input is the prompt as sent.
        const text = typeof payload.input === "string" ? payload.input : "";
        if (!messageId || !text || state.child) return;
        emit({
          type: "timeline.item",
          sessionId: state.paseoSessionId,
          item: { type: "user_message", id: messageId, messageId, clientMessageId, text, revertToken: messageId },
        });
      };

      /** Messages a rewind removed stay out of every later replay of the session. */
      const rememberRewoundMessages = (state: SessionState, payload: Record<string, unknown>): void => {
        const removed = Array.isArray(payload.removedMessageIds)
          ? payload.removedMessageIds.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        if (!removed.length) return;
        const removedIds = rewoundMessages.get(state.zcodeSessionId) ?? new Set<string>();
        for (const id of removed) removedIds.add(id);
        rewoundMessages.set(state.zcodeSessionId, removedIds);
      };

      /**
       * The messages of the session's active branch, for a replay. ZCode keeps
       * the messages a rewind removed and records the branch in its session
       * store, which its stdio protocol does not expose. A store that cannot
       * be read leaves the replay whole, minus the rewinds this connection saw.
       */
      const activeBranchHistory = async (zcodeSessionId: string, messages: unknown[]): Promise<unknown[]> => {
        const revert = await readZcodeRevert(zcodeSessionId);
        const excluded = rewoundMessages.get(zcodeSessionId);
        if (!revert && !excluded?.size) return messages;
        log("history branch selected", {
          zcodeSessionId,
          kept: revert?.keptMessageIDs?.length,
          branchCutAfterMessageID: revert?.branchCutAfterMessageID,
          excluded: excluded?.size ?? 0,
        });
        return selectActiveBranch(messages, revert, historyMessageId, excluded);
      };

      /** Forget a turn sent to resume a failed one; the failure stands instead. */
      const dropPendingResume = (state: SessionState): void => {
        if (state.failoverResume) clearTimeout(state.failoverResume.timer);
        state.failoverResume = undefined;
      };

      /**
       * The user stopped the session while a failed turn was on its way to
       * another account. ZCode could not stop a turn that had not started, so
       * the failure is reported after all, and the turn, should it start
       * anyway, is stopped where it shows up.
       */
      const stopPendingResume = (state: SessionState): void => {
        const resume = state.failoverResume;
        if (!state.failoverBusy && !resume) return;
        // "" stands for a resume not sent yet: no turn's input is empty.
        state.failoverStopped = { text: resume?.text ?? "", at: Date.now() };
        if (!resume) return;
        const { failedTurnId, reason, notice } = resume;
        dropPendingResume(state);
        failTurn(state, failedTurnId, reason, `${notice}，已停止，未自动继续`);
      };

      /**
       * Report a failed turn once. ZCode 4.0 emits `turn.failed` on the session
       * stream; older builds report the same failure as a computer-use
       * operation event, and either can arrive after the other has settled it.
       * `presented` replaces the mapped failure text when the caller knows
       * better what went wrong.
       */
      const failTurn = (state: SessionState, turnId: string | undefined, rawReason: string, presented?: string): void => {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        const clientMessageId = state.pendingClientMessageId;
        // A rewind that fails is reported to the rewind request, not the timeline.
        if (turn?.revert) {
          settleRevert(state, turnId, { failed: zcodeFailurePresentation({ message: rawReason }) || rawReason });
          return;
        }
        if (!turn && !clientMessageId) return;
        const reason = presented ?? zcodeFailurePresentation({ message: rawReason });
        if (turn) {
          flushReasoning(state, turn);
          emitAssistantOnce(state, turn, turn.text);
          closeDecodeWindow(turn);
        }
        state.pendingClientMessageId = undefined;
        if (turnId) state.turns.delete(turnId);
        dropPendingResume(state);
        emit({
          type: "timeline.item",
          sessionId: state.paseoSessionId,
          item: { type: "error", id: `error:${turnId ?? Date.now()}`, message: reason },
        });
        // A failure has to stay visible: background work left running must not
        // cover it by keeping the agent busy again.
        state.backgroundTurnSuspended = true;
        if (turn?.started) settleTurn(state, turn, "failed", { message: reason });
        if (clientMessageId) {
          emit({
            type: "session.prompt_result",
            sessionId: state.paseoSessionId,
            clientMessageId,
            result: { type: "failed", error: { message: reason } },
          });
        }
      };

      /**
       * Hand a prompt to the Paseo turn its ZCode turn runs in. Behind the
       * background turn that is the turn already open.
       */
      const bindPrompt = (state: SessionState, turn: TurnState, clientMessageId: string): void => {
        state.pendingClientMessageId = undefined;
        state.backgroundTurnSuspended = false;
        // A stop or a failed turn can close the provider-owned background turn
        // while the ZCode turn it absorbed keeps running. A prompt folded into
        // that turn adopts it: otherwise its terminal event would be swallowed
        // with the closed background turn and Paseo would wait forever for a
        // turn that already started.
        if (turn.absorbed && !state.backgroundTurnId) turn.absorbed = false;
        if (turn.absorbed) turn.prompted = true;
        emit({
          type: "session.prompt_result",
          sessionId: state.paseoSessionId,
          clientMessageId,
          result: { type: "turn", turnId: (turn.absorbed ? state.backgroundTurnId : undefined) ?? turn.turnId },
        });
      };

      /**
       * Report the end of a ZCode turn. A turn absorbed into the background
       * turn has no Paseo turn of its own: one that carried a prompt ends the
       * background turn with it, any other only hands over its outcome, which
       * is reported once nothing else is still running.
       */
      const settleTurn = (
        state: SessionState,
        turn: TurnState,
        outcome: "completed" | "canceled" | "failed",
        error?: { message: string },
      ): void => {
        state.turns.delete(turn.turnId);
        const open = state.backgroundTurnId !== undefined;
        if (turn.absorbed) {
          // The background turn is gone already (stopped, failed earlier):
          // this turn was never announced, so there is nothing to report.
          if (open) {
            if (outcome === "failed") {
              closeBackgroundTurn(state, "failed", error);
            } else if (turn.prompted) {
              closeBackgroundTurn(state, outcome);
            } else {
              state.backgroundTurnState = outcome;
            }
          }
        } else {
          if (outcome === "failed") state.backgroundTurnSuspended = true;
          // A turn resuming another one ends the Paseo turn that other one started.
          emit({
            type: "session.turn",
            sessionId: state.paseoSessionId,
            turnId: turn.continuation?.paseoTurnId ?? turn.turnId,
            state: outcome,
            error,
          });
        }
        scheduleBackgroundReconcile(state);
      };

      /**
       * The account a failed request asked: the one its turn, else the prompt
       * sent for it, ran on. The session's current model is not it once the
       * session has been moved since.
       */
      const failedAccount = (state: SessionState, turn: TurnState | undefined): string | undefined => {
        const last = state.lastPrompt;
        if (!turn && last && last.clientMessageId === state.pendingClientMessageId) return last.providerId;
        return turn?.providerId ?? state.modelSelection?.providerId;
      };

      /**
       * Whether a failure is a spent allowance the session can carry on from
       * elsewhere. Decided without waiting, so a failure that is not one is
       * reported where it stands.
       */
      const canFailover = (state: SessionState, turn: TurnState | undefined, rawReason: string): boolean => {
        if (!state.modelSelection || state.child || state.closed || state.revert || turn?.revert || turn?.stopped) return false;
        if (state.failoverBusy || state.failoverResume) return false;
        if (!failoverEnabled() || !parseQuotaExhaustion(rawReason)) return false;
        const failedOn = failedAccount(state, turn);
        const pool = failedOn ? failoverPoolFor(failedOn) : undefined;
        return !!pool && pool.length > 1;
      };

      client.onSessionEvent((event: ZcodeSessionEvent) => {
        const state = sessions.get(event.sessionId);
        if (!state) return;
        const payload = (event.payload ?? {}) as Record<string, unknown>;

        if (event.type === "zcode.turn_failed" || event.type === "turn.failed") {
          // ZCode 4.0 reports execution and provider failures as the first-class
          // `turn.failed` session event, older builds as a computer-use
          // operation event. Without either the Paseo turn never ends, so the
          // agent keeps showing as running after ZCode already settled it.
          const failed = event.turnId ? state.turns.get(event.turnId) : undefined;
          // A resume the user stopped before it started is nobody's to report.
          if (failed?.stopped) {
            state.turns.delete(event.turnId!);
            return;
          }
          // A failure already being moved to another account, said twice.
          if (failed?.resumePending
            || (state.failoverBusy && (event.turnId === undefined || event.turnId === state.failoverBusy.turnId))) {
            return;
          }
          // Early failure (model/auth/quota) reported outside the session/event
          // stream; recover the reason from the CLI log when possible.
          const error = payload.error && typeof payload.error === "object"
            ? payload.error as Record<string, unknown>
            : undefined;
          const message = event.type === "turn.failed"
            ? typeof error?.message === "string" && error.message.trim()
              ? error.message
              : readLastTurnFailure(event.sessionId) ?? "Turn failed"
            : readLastTurnFailure(event.sessionId) ?? "Turn failed before producing output";
          if (canFailover(state, failed, message)) {
            const busy = runFailover(state, event.turnId, message)
              .then((outcome) => {
                if (!outcome.handled) failTurn(state, event.turnId, message, outcome.reason);
              })
              .catch((failoverError) => {
                log("failover failed", {
                  sessionId: state.paseoSessionId,
                  error: failoverError instanceof Error ? failoverError.message : String(failoverError),
                });
                failTurn(state, event.turnId, message);
              })
              .finally(() => {
                if (state.failoverBusy?.done === busy) state.failoverBusy = undefined;
              });
            state.failoverBusy = { ...(event.turnId ? { turnId: event.turnId } : {}), done: busy };
          } else {
            failTurn(state, event.turnId, message);
          }
          scheduleSubagentSync(state, subagentSyncTiming.settledMs);
          return;
        }

        const turn = event.turnId ? turnFor(state, event.turnId) : undefined;
        // A turn that was never announced to Paseo (it was already running
        // when the session opened) and now reports behind the background turn
        // belongs to that turn.
        if (turn && !turn.started && state.backgroundTurnId) turn.absorbed = true;

        switch (event.type) {
          case "turn.started": {
            // Paseo records the prompt itself. What it lacks is the ZCode
            // message the prompt became, echoed under the prompt's
            // clientMessageId so Paseo folds the row into the one it shows.
            if (!event.turnId) break;
            const starting = turn!;
            starting.started = true;
            starting.requestAnchorAt ??= event.timestamp;
            starting.firstAnchorAt ??= event.timestamp;
            starting.providerId = state.modelSelection?.providerId;
            const stopped = state.failoverStopped;
            if (stopped && payload.input === stopped.text && Date.now() - stopped.at <= RESUME_START_TIMEOUT_MS) {
              // The resume the user stopped before it started: stop it now, and keep it from Paseo.
              state.failoverStopped = undefined;
              starting.stopped = true;
              void client.request("session/stop", { sessionId: state.zcodeSessionId }).catch(() => undefined);
              break;
            }
            // A turn sent to resume one that ran out of allowance names itself
            // in its input.
            const resume = state.failoverResume;
            if (resume && payload.input === resume.text) {
              clearTimeout(resume.timer);
              state.failoverResume = undefined;
              if (resume.failedTurnId) {
                // The failed turn stood in for its Paseo turn; this one takes over.
                const failed = state.turns.get(resume.failedTurnId);
                state.turns.delete(resume.failedTurnId);
                if (!failed || failed.absorbed) {
                  // Like the turn it resumes, it runs behind the background turn.
                  starting.absorbed = true;
                  if (failed?.prompted) starting.prompted = true;
                } else {
                  starting.continuation = { paseoTurnId: failed.continuation?.paseoTurnId ?? failed.turnId };
                }
                break;
              }
              // Otherwise the prompt was sent again: what follows announces
              // this turn as the prompt's own.
            }
            // The rewind Paseo asked for names itself in the turn's input. It
            // changes the session, not the timeline: Paseo hears nothing of
            // the turn, and the replay that follows rebuilds the timeline.
            if (state.revert && !state.revert.turnId && payload.input === state.revert.command) {
              starting.revert = true;
              state.revert.turnId = event.turnId;
              break;
            }
            const clientMessageId = state.pendingClientMessageId;
            // Behind the background turn a new ZCode turn does not open a
            // second Paseo turn, so Paseo never dips to idle between the two.
            if (state.backgroundTurnId) {
              starting.absorbed = true;
            } else {
              emit({ type: "session.turn", sessionId: state.paseoSessionId, turnId: event.turnId, state: "started" });
            }
            if (clientMessageId) {
              echoPromptMessageId(state, clientMessageId, payload);
              bindPrompt(state, starting, clientMessageId);
            }
            break;
          }
          case "rewind.triggered": {
            if (!turn?.revert) break;
            state.revert?.triggered.push(payload);
            rememberRewoundMessages(state, payload);
            break;
          }
          case "model.streaming": {
            if (!turn) break;
            const kind = payload.kind;
            if (typeof payload.assistantMessageId === "string") turn.assistantMessageId = payload.assistantMessageId;
            if (kind === "start") {
              // A new request; the previous window should already have been
              // closed by a finish/tool call, so drop only an incomplete one.
              turn.firstContentAt = undefined;
              turn.lastContentAt = undefined;
              turn.stepDecodeMs = 0;
              turn.stepSawStream = true;
              turn.requestAnchorAt = event.timestamp;
              turn.firstAnchorAt ??= event.timestamp;
            } else if (kind === "finish" || kind === "error") {
              closeDecodeWindow(turn);
              turn.stepSawStream = true;
            } else if (kind === "text_start" || kind === "reasoning_start" || kind === "tool_input_start"
              || kind === "text_delta" || kind === "reasoning_delta" || kind === "tool_input_delta") {
              openDecodeWindow(turn, event.timestamp);
            }
            if (kind === "reasoning_delta" && typeof payload.delta === "string") {
              turn.reasoning += payload.delta;
              const now = typeof event.timestamp === "number" ? event.timestamp : Date.now();
              if (turn.reasoningSentAt === undefined || now - turn.reasoningSentAt >= REASONING_STREAM_INTERVAL_MS) {
                if (emitReasoningSoFar(state, turn)) turn.reasoningSentAt = now;
              }
            } else if (kind === "text_delta" && typeof payload.delta === "string") {
              turn.text += payload.delta;
            } else if (kind === "tool_call") {
              closeDecodeWindow(turn);
              turn.stepSawStream = true;
              flushReasoning(state, turn);
              const toolCallId = String(payload.toolCallId ?? "");
              const toolName = String(payload.toolName ?? "tool");
              const input = readToolInput(payload.input);
              if (toolCallId) {
                const existing = turn.tools.get(toolCallId);
                turn.tools.set(toolCallId, {
                  ...existing,
                  name: toolName,
                  input: input ?? existing?.input,
                });
                emit({
                  type: "timeline.item",
                  sessionId: state.paseoSessionId,
                  item: {
                    type: "tool_call",
                    id: toolCallId,
                    callId: toolCallId,
                    name: toolName,
                    status: "running",
                    error: null,
                    detail: buildTimelineToolDetail(toolName, input ?? existing?.input),
                  },
                });
                if (AGENT_TOOL_NAMES.has(toolName)) {
                  scheduleSubagentSync(state, subagentSyncTiming.spawnMs);
                  scheduleSubagentSync(state, subagentSyncTiming.spawnFollowUpMs);
                }
              }
            }
            break;
          }
          case "session.updated": {
            const compaction = compactionUpdate(payload);
            if (compaction) applyCompactionUpdate(emit, state, compaction);
            if (typeof payload.mode === "string"
              && (state.modeEventSeq === undefined || event.seq > state.modeEventSeq)) {
              state.planEnabled = payload.planEnabled === true;
              const mode = state.planEnabled ? "plan" : payload.mode;
              if (ZCODE_MODES.some((candidate) => candidate.id === mode)) {
                state.mode = mode;
                state.modeEventSeq = event.seq;
                if (state.ready && state.catalog) emitSessionConfig(state, state.catalog);
              }
            }
            if (typeof payload.taskId === "string") {
              if (backgroundJobVisible(payload)) emitBackgroundJob(emit, state, payload);
              rememberBackgroundJobs(state, [payload]);
              if (String(payload.taskKind ?? "") === "subagent") scheduleSubagentSync(state, 0);
              scheduleBackgroundReconcile(state);
            } else if (Array.isArray(payload.backgroundJobs)) {
              const jobs = payload.backgroundJobs as Array<Record<string, unknown>>;
              rememberBackgroundJobs(state, jobs, true);
              emitVisibleBackgroundJobs(state, jobs);
              if (jobs.some((job) => String(job?.taskKind ?? "") === "subagent")) {
                scheduleSubagentSync(state, 0);
              }
              scheduleBackgroundReconcile(state);
            }
            if (!turn) break;
            if (typeof payload.contextWindow === "number") state.contextWindow = payload.contextWindow;
            // The step's own text. A compaction summary is committed the same
            // way with `querySource: "compact"`: it is what the model wrote
            // for the next context, not a reply to the user.
            if (typeof payload.content === "string" && payload.content.trim() && isMainTurnModelUsage(payload)) {
              flushReasoning(state, turn);
              emitAssistantOnce(state, turn, payload.content);
            }
            // `ModelComplete` is projected as `session.updated` with the
            // request's usage snapshot. Report each main-turn request as it
            // commits, so a long tool-using turn streams token accounting
            // instead of surfacing it only when the turn settles.
            const usage = payload.usage && typeof payload.usage === "object" && !Array.isArray(payload.usage)
              ? payload.usage as Record<string, unknown>
              : undefined;
            if (usage && turn.started && isMainTurnModelUsage(payload)) {
              emitStepUsage(emit, state, turn, usage, event.timestamp);
              emitUsageContext(emit, state, contextTokensFromUsage(readUsageFields(usage)), state.contextWindow);
            }
            break;
          }
          case "tool.updated": {
            const toolCallId = String(payload.toolCallId ?? "");
            if (!toolCallId || !turn) break;
            const payloadName = typeof payload.toolName === "string" && payload.toolName ? payload.toolName : undefined;
            const incomingInput = readToolInput(payload.input) ?? readToolInput(payload.arguments);
            if (payload.kind === "scheduled") {
              // ZCode reports the complete tool arguments here. Some tools
              // (notably subagent children) never get a model.streaming
              // tool_call event, so without this branch their rows only know
              // the tool name and render as bare "Shell"/"Read" entries.
              const existing = turn.tools.get(toolCallId);
              const toolName = payloadName ?? existing?.name ?? "tool";
              const input = incomingInput ?? existing?.input;
              turn.tools.set(toolCallId, { ...existing, name: toolName, input });
              emit({
                type: "timeline.item",
                sessionId: state.paseoSessionId,
                item: {
                  type: "tool_call",
                  id: toolCallId,
                  callId: toolCallId,
                  name: toolName,
                  status: "running",
                  error: null,
                  detail: buildTimelineToolDetail(toolName, input),
                },
              });
              if (AGENT_TOOL_NAMES.has(toolName)) {
                scheduleSubagentSync(state, subagentSyncTiming.spawnMs);
                scheduleSubagentSync(state, subagentSyncTiming.spawnFollowUpMs);
              }
            } else if (payload.kind === "started") {
              const existing = turn.tools.get(toolCallId);
              const toolName = payloadName ?? existing?.name ?? "tool";
              const input = incomingInput ?? existing?.input;
              turn.tools.set(toolCallId, { ...existing, name: toolName, input });
              // A scheduled event already published this row with arguments.
              if (existing && existing.name === toolName && existing.input !== undefined && input !== undefined) break;
              emit({
                type: "timeline.item",
                sessionId: state.paseoSessionId,
                item: {
                  type: "tool_call",
                  id: toolCallId,
                  callId: toolCallId,
                  name: toolName,
                  status: "running",
                  error: null,
                  detail: buildTimelineToolDetail(toolName, input),
                },
              });
              if (AGENT_TOOL_NAMES.has(toolName)) {
                scheduleSubagentSync(state, subagentSyncTiming.spawnMs);
                scheduleSubagentSync(state, subagentSyncTiming.spawnFollowUpMs);
              }
            } else if (payload.kind === "result") {
              const existing = turn.tools.get(toolCallId);
              const toolName = payloadName ?? existing?.name ?? "tool";
              const input = incomingInput ?? existing?.input;
              const tool = existing ?? { name: toolName, input };
              tool.name = toolName;
              tool.input = input;
              turn.tools.set(toolCallId, tool);
              const result = (payload.result ?? {}) as Record<string, unknown>;
              const success = result.success !== false;
              const outputText = typeof result.content === "string"
                ? result.content
                : result.content === undefined ? "" : JSON.stringify(result.content);
              tool.outcome = success ? "completed" : "failed";
              tool.log = outputText.slice(0, 8000);
              if (!success) tool.error = String(result.content ?? "tool failed");
              const sentAnswers = state.questionAnswers?.get(toolCallId);
              state.questionAnswers?.delete(toolCallId);
              const detail = settledToolDetail(tool.name, tool.input, outputText, sentAnswers);
              const linkedChild = [...(state.subagents?.values() ?? [])].find((entry) => entry.toolCallId === toolCallId);
              if (linkedChild && detail.type === "sub_agent") {
                detail.childSessionId = linkedChild.childSessionId;
              }
              const failureMessage = String(result.content ?? "tool failed");
              emit({
                type: "timeline.item",
                sessionId: state.paseoSessionId,
                item: success
                  ? {
                      type: "tool_call",
                      id: toolCallId,
                      callId: toolCallId,
                      name: tool.name,
                      status: "completed",
                      error: null,
                      detail,
                    }
                  : {
                      type: "tool_call",
                      id: toolCallId,
                      callId: toolCallId,
                      name: tool.name,
                      status: "failed",
                      error: failureMessage,
                      detail,
                    },
              });
              // The images the call returned follow its row, once ZCode has filed them.
              if (success && toolResultMayCarryImages(tool.name, input, outputText)) {
                (state.toolImageCalls ??= new Map()).set(toolCallId, { name: tool.name, input, turnId: turn.turnId, settledAt: Date.now() });
              }
              // ZCode files the parts of a step, with their attachments, once its last call has settled: whichever call settles brings a look.
              if (state.toolImageCalls?.size) {
                state.toolImageReads = 0;
                scheduleToolImages(state);
              }
              if (tool.name === "TodoWrite") {
                void refreshSession(state).catch((error) => log("todo refresh failed", String(error)));
              }
              if (AGENT_TOOL_NAMES.has(tool.name)) {
                scheduleSubagentSync(state, 0);
              }
            }
            break;
          }
          case "turn.completed": {
            if (!turn || !event.turnId) break;
            // A resume the user stopped was never Paseo's turn.
            if (turn.stopped) {
              state.turns.delete(turn.turnId);
              break;
            }
            // ZCode's own report of the rewind is all the rewind request waits for.
            if (turn.revert) {
              settleRevert(state, turn.turnId, {
                response: typeof payload.response === "string" ? payload.response : "",
                resultType: String(payload.resultType ?? "success"),
              });
              break;
            }
            flushReasoning(state, turn);
            const response = typeof payload.response === "string" ? payload.response : turn.text;
            emitAssistantOnce(state, turn, response);
            const usage = (payload.usage ?? {}) as Record<string, unknown>;
            const resultType = String(payload.resultType ?? "success");
            // A user pause ends the turn with resultType "cancelled"; report it as
            // a canceled turn so Paseo settles quietly instead of surfacing a
            // system error and rolling the prompt back as a failed run.
            const turnState = resultType === "success"
              ? "completed"
              : resultType === "cancelled" ? "canceled" : "failed";
            // The app-server does not project a finish frame for every
            // request, so the completed turn is the final segment boundary.
            // Main-turn requests already reported their own rows as they
            // committed; the total is only needed for older app-servers that
            // never pushed a per-request usage snapshot.
            closeDecodeWindow(turn);
            if (turn.usageRows === 0) emitTurnUsage(emit, state, turn, usage, event.timestamp);
            const totals = readUsageFields(usage);
            settleTurn(
              state,
              turn,
              turnState,
              turnState === "failed"
                ? { message: String(payload.response || payload.resultType || "turn failed") }
                : undefined,
            );
            emit({
              type: "session.usage",
              sessionId: state.paseoSessionId,
                  // An absorbed turn's usage is not a Paseo turn's.
                  ...(turn.absorbed ? {} : { turnId: turn.continuation?.paseoTurnId ?? event.turnId }),
              usage: {
                inputTokens: totals.inputTokens,
                outputTokens: totals.outputTokens,
                cachedInputTokens: totals.cacheReadTokens,
                contextWindowMaxTokens: state.contextWindow,
                contextWindowUsedTokens: state.contextUsed,
              },
            });
            if (state.goalActive) scheduleGoalRefresh(state);
            scheduleSubagentSync(state, subagentSyncTiming.settledMs);
            break;
          }
          default:
            break;
        }
      });

      const ensureCatalog = async (options: { force?: boolean } = {}): Promise<ProviderCatalog> => {
        // The TTL only shields internal callers (session open/configure) from
        // repeated throwaway probes; explicit catalog requests force a live
        // read so Paseo's model refresh reflects changes made in ZCode.
        if (!options.force && catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.catalog;
        if (options.force) await refreshAccountProviders();
        else await ensureAccountProviders();
        // Create a short-lived throwaway session to read the model catalog.
        // Resuming an arbitrary session from session/list is unsafe: sessions
        // owned by the running desktop app can block on resume.
        const created = (await client.requestOk(
          "session/create",
          { workspace: { workspacePath: bridgeDir, workspaceKey: bridgeDir }, persistence: "deferred" },
          60_000,
        )) as unknown as CreateOrResumeResult;
        if (created.session?.sessionId) {
          await client.request("session/close", { sessionId: created.session.sessionId }).catch(() => undefined);
        }
        const catalog = buildCatalog(created, groupFailoverPools(readPool()));
        catalogCache = { at: Date.now(), catalog };
        return catalog;
      };

      const failRequest = (requestId: string, message: string) =>
        emit({ type: "request.failed", requestId, error: { message } });

      const emitSessionConfig = (state: SessionState, catalog: ProviderCatalog) => {
        // An automatic model is what Paseo is told, whatever account runs it.
        const current = state.autoModel ?? (state.modelSelection ? modelId(state.modelSelection) : undefined);
        emit({
          type: "session.config",
          sessionId: state.paseoSessionId,
          config: {
            model: current,
            mode: state.mode,
            thinkingOption: state.modelSelection?.options?.reasoningLevel,
            models: catalog.models,
            modes: catalog.modes,
            thinkingOptions: catalog.models.find((model) => model.id === current)?.thinkingOptions ?? [],
            controls: [SKILLS_CONTROL],
            providerOptions: { [ZCODE_SKILLS_OPTION_KEY]: String(state.skillsInjected) },
          },
        });
      };

      const applyModel = async (state: SessionState, selection: ZcodeModelSelection) => {
        const result = (await withSessionRevision(state, (expectedRevision) => client.requestOk("session/setModel", {
          sessionId: state.zcodeSessionId,
          model: selection,
          expectedRevision,
        }))) as unknown as CreateOrResumeResult;
        applyOfficialState(state, result);
        const applied = state.modelSelection;
        if (!applied || modelId(applied) !== modelId(selection)
          || applied.options?.reasoningLevel !== selection.options?.reasoningLevel) {
          throw new Error(`ZCode did not apply model selection: ${modelId(selection)}`);
        }
        log("model selected", { sessionId: state.paseoSessionId, ...applied });
      };

      /**
       * Let a change to the session wait out the cancellation of background
       * work a stop started: every task it cancels moves the revision, and
       * ZCode refuses a request that names the one read before it.
       */
      const settleBackgroundStop = async (state: SessionState): Promise<void> => {
        await state.backgroundStopWork;
      };

      const refreshSession = async (state: SessionState) => {
        // The read must see the revision the cancellation leaves, not the one
        // it is about to replace.
        await settleBackgroundStop(state);
        const snapshot = (await client.requestOk("session/read", {
          sessionId: state.zcodeSessionId,
          messageLimit: 1,
        })) as unknown as CreateOrResumeResult;
        applyOfficialState(state, snapshot);
        emitTodos(emit, state, snapshot.todos);
        emitCommands(emit, state, snapshot.slashCommands);
        emitGoal(emit, state, snapshot.session.target ?? snapshot.projection?.target);
        emitUsageContext(emit, state, snapshot.projection?.contextUsed, snapshot.projection?.contextWindow);
        if (snapshot.runtime?.activeTurnKind === "compact") {
          openCompaction(emit, state, state.compactionTrigger ?? "auto", snapshot.projection?.contextUsed);
        }
        emitVisibleBackgroundJobs(state, snapshot.projection?.backgroundJobs);
        if (state.ready && state.catalog) emitSessionConfig(state, state.catalog);
        return snapshot;
      };

      /** ZCode refused a request for naming a revision the session has moved past; nothing was done. */
      const staleRevision = (error: unknown): boolean => {
        const code = (error as { code?: number }).code;
        const message = error instanceof Error ? error.message : String(error);
        return code === -32009 || /Session state revision mismatch/i.test(message);
      };

      /**
       * Send a request that names the session's revision. ZCode moves the
       * revision under any change to the session and then refuses the request
       * with nothing done, so the session is read again and the request sent
       * once more, a bounded number of times.
       */
      const withSessionRevision = async <T>(
        state: SessionState,
        request: (revision: number | undefined) => Promise<T>,
        retries = 2,
      ): Promise<T> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await request(state.revision);
          } catch (error) {
            if (!staleRevision(error) || attempt >= retries || state.closed) throw error;
            log("session revision moved under a request; sending it again", {
              sessionId: state.paseoSessionId,
              attempt: attempt + 1,
            });
            await refreshSession(state);
          }
        }
      };

      // ---- Account failover ----

      /** The plans that can stand in for a provider's: the API-key coding plans sharing its upstream. */
      const failoverPoolFor = (providerId: string): FailoverAccount[] | undefined => {
        const accounts = readPool();
        const from = accounts.find((account) => account.providerId === providerId);
        return from ? accounts.filter((account) => account.origin === from.origin) : undefined;
      };

      const accountName = (providerId: string): string =>
        readPool().find((account) => account.providerId === providerId)?.providerName ?? providerId;

      /** `lgxglm 额度已用完（13:50 重置）`: how every notice about a spent account begins. */
      const spentNotice = (providerId: string, cooldown: { until: Date }): string =>
        `${accountName(providerId)} 额度已用完（${describeResetTime(cooldown.until)}重置）`;

      /** Whether the session's current model can be selected under a provider. */
      const offersCurrentModel = (state: SessionState) => (providerId: string): boolean => {
        const current = state.modelSelection;
        return !!current
          && !!state.catalog?.models.some((model) => model.id === `${providerId}::${current.modelId}`);
      };

      /**
       * The plans' allowances. A plan named in `fresh` is read from its own
       * quota endpoint; every other is answered from its last read while
       * that is still young, so a wave of moves, and the failures that trail
       * it, ask each plan once.
       */
      const readAllowances = async (
        accounts: readonly FailoverAccount[],
        fresh: readonly string[] = [],
      ): Promise<Map<string, AccountQuota | undefined>> => {
        const quotas = new Map<string, AccountQuota | undefined>();
        const now = Date.now();
        const unread = accounts.filter((account) => {
          const read = allowanceReads.get(account.providerId);
          if (!read || now - read.at > ALLOWANCE_TTL_MS || fresh.includes(account.providerId)) return true;
          quotas.set(account.providerId, read.quota);
          return false;
        });
        if (unread.length === 0) return quotas;
        for (const [providerId, quota] of await fetchQuotas(unread)) {
          allowanceReads.set(providerId, { at: Date.now(), quota });
          quotas.set(providerId, quota);
        }
        return quotas;
      };

      /**
       * Where a session can continue, best first. `quotas` holds allowances
       * read for the occasion; a plan missing from them that is not known to
       * be spent is read here. A plan found spent is left out now and by every
       * later decision until it resets.
       */
      const failoverCandidates = async (
        state: SessionState,
        from: string,
        assigned: Map<string, number>,
        quotas: Map<string, AccountQuota | undefined> = new Map(),
      ): Promise<FailoverAccount[]> => {
        const pool = failoverPoolFor(from);
        if (!pool || pool.length < 2) return [];
        const others = pool.filter((account) => account.providerId !== from);
        const unread = others.filter((account) =>
          !quotas.has(account.providerId) && !failoverCooldowns.active(account.providerId));
        for (const [providerId, quota] of await readAllowances(unread)) quotas.set(providerId, quota);
        for (const account of others) {
          const spent = exhaustedWindow(quotas.get(account.providerId));
          if (spent?.resetsAt) failoverCooldowns.mark(account.providerId, spent.resetsAt, "额度已用尽");
        }
        return rankFailoverCandidates({
          accounts: pool,
          from,
          origin: pool[0].origin,
          offers: offersCurrentModel(state),
          cooldown: (providerId) => failoverCooldowns.active(providerId),
          quotas,
          assigned,
        }).map((candidate) => candidate.account);
      };

      /**
       * Move a session off account `from` to the plan whose weekly allowance
       * returns soonest, the best place to spend what is left of a week.
       * `reason` and `whatNext` make the timeline notice, as in
       * `lgxglm 额度已用完（13:50 重置），已切换到 ldlglm/GLM-5.4 继续`. A plan
       * that will not take the selection is passed over. Returns the plan
       * moved to, or nothing when none would or the session left `from`
       * another way meanwhile.
       */
      const switchFailoverAccount = async (
        state: SessionState,
        from: string,
        reason: string,
        whatNext: (target: string) => string,
        assigned: Map<string, number>,
        quotas?: Map<string, AccountQuota | undefined>,
      ): Promise<FailoverAccount | undefined> => {
        if (!state.modelSelection || !state.catalog) return undefined;
        const candidates = await failoverCandidates(state, from, assigned, quotas);
        for (const account of candidates) {
          try {
            await refreshSession(state);
            const current = state.modelSelection;
            // Gone from `from` meanwhile, by the user or by another move.
            if (!current || current.providerId !== from) return undefined;
            // The same model; the reasoning effort carries over when the plan offers it.
            const selection = resolveModelSelection(
              state.catalog!,
              `${account.providerId}::${current.modelId}`,
              undefined,
              current.options?.reasoningLevel,
            );
            await applyModel(state, selection);
          } catch (error) {
            log("failover: account turned down", {
              sessionId: state.paseoSessionId,
              providerId: account.providerId,
              error: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
          assigned.set(account.providerId, (assigned.get(account.providerId) ?? 0) + 1);
          if (state.ready && state.catalog) emitSessionConfig(state, state.catalog);
          log("failover: switched", {
            sessionId: state.paseoSessionId,
            to: account.providerId,
            model: state.modelSelection?.modelId,
          });
          emitCommandNotice(emit, state, `${reason}，${whatNext(`${account.providerName}/${state.modelSelection?.modelId}`)}`, "warning");
          return account;
        }
        return undefined;
      };

      /**
       * `switchFailoverAccount`, one move at a time per session: a session is
       * never pulled two ways at once, and a move that finds the session gone
       * from `from` already has nothing left to do.
       */
      const moveOffAccount = async (
        state: SessionState,
        from: string,
        reason: string,
        whatNext: (target: string) => string,
        assigned: Map<string, number> = new Map(),
        quotas?: Map<string, AccountQuota | undefined>,
      ): Promise<FailoverAccount | undefined> => {
        while (state.failoverMoving) await state.failoverMoving;
        if (state.closed || state.modelSelection?.providerId !== from) return undefined;
        const move = switchFailoverAccount(state, from, reason, whatNext, assigned, quotas);
        const done = move.then(() => undefined, () => undefined);
        state.failoverMoving = done;
        try {
          return await move;
        } finally {
          if (state.failoverMoving === done) state.failoverMoving = undefined;
        }
      };

      /** A cooldown that predates the user's own model choice does not override it. */
      const choseSinceCooldown = (state: SessionState, since: Date): boolean =>
        state.manualModelAt !== undefined && state.manualModelAt >= since.getTime();

      /**
       * Move a session off an account that ran out, before it asks anything
       * of it. Only ahead of a request: a failure is `runFailover`'s to handle.
       */
      const leaveSpentAccount = async (state: SessionState): Promise<void> => {
        const selection = state.modelSelection;
        if (!selection || state.child || state.closed || state.failoverBusy) return;
        // Only a session on a plan known to be spent reads the switch at all.
        const cooldown = failoverCooldowns.active(selection.providerId);
        if (!cooldown || !failoverEnabled() || choseSinceCooldown(state, cooldown.since)) return;
        await moveOffAccount(
          state,
          selection.providerId,
          spentNotice(selection.providerId, cooldown),
          (target) => `本会话改用 ${target}`,
        );
      };

      /**
       * Move every other session on a spent account too, so none of them
       * fails on it in turn. They go by the allowances read for the occasion
       * and share out what the failing session left of them.
       */
      const moveOtherSessions = async (
        providerId: string,
        except: SessionState,
        assigned: Map<string, number>,
        quotas: Map<string, AccountQuota | undefined>,
      ): Promise<void> => {
        const cooldown = failoverCooldowns.active(providerId);
        if (!cooldown) return;
        for (const other of sessions.values()) {
          if (other === except || other.child || other.closed || !other.ready) continue;
          if (other.modelSelection?.providerId !== providerId) continue;
          // A failure of its own on the account is moving it already.
          if (other.failoverBusy) continue;
          if (choseSinceCooldown(other, cooldown.since)) continue;
          try {
            await moveOffAccount(
              other,
              providerId,
              spentNotice(providerId, cooldown),
              (target) => `后续请求改用 ${target}`,
              assigned,
              quotas,
            );
          } catch (error) {
            log("failover: moving a session failed", {
              sessionId: other.paseoSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      };

      /** Why a session can continue nowhere: every plan is spent, and when each returns. */
      const everyAccountSpent = (pool: readonly FailoverAccount[]): string => {
        const now = new Date();
        const plans = pool.map((account) => {
          const cooldown = failoverCooldowns.active(account.providerId, now);
          return `${account.providerName}（${cooldown ? `${describeResetTime(cooldown.until, now)}重置` : "额度不足"}）`;
        });
        return `所有 Coding Plan 账号的额度都已用完：${plans.join("、")}`;
      };

      interface FailoverOutcome {
        /** The failure is taken care of: the session carried on, or was reported here. */
        handled: boolean;
        /** What to report instead of the failure when it stands. */
        reason?: string;
      }

      /**
       * A turn failed because its account's allowance is spent: move the
       * session to another account and carry on. The failed turn keeps its
       * Paseo turn open; the turn sent to resume it runs in that turn's
       * place, so Paseo sees one uninterrupted turn. A turn that failed
       * before it started has its prompt sent again instead.
       */
      const runFailover = async (
        state: SessionState,
        turnId: string | undefined,
        rawReason: string,
      ): Promise<FailoverOutcome> => {
        // The stop of an earlier failure does not reach this one.
        state.failoverStopped = undefined;
        const turn = turnId ? state.turns.get(turnId) : undefined;
        // Nothing is left to continue: a late report of a failure already settled.
        if (!turn && !state.pendingClientMessageId) return { handled: false };
        const failedOn = failedAccount(state, turn);
        const pool = failedOn ? failoverPoolFor(failedOn) : undefined;
        if (!failedOn || !pool) return { handled: false };
        const now = new Date();

        // When the account returns: from the failure when it says so, else from its allowance.
        const quotas = await readAllowances(pool, [failedOn]);
        const until = parseQuotaExhaustion(rawReason, now)?.resetAt
          ?? exhaustedWindow(quotas.get(failedOn))?.resetsAt
          ?? new Date(now.getTime() + UNKNOWN_RESET_COOLDOWN_MS);
        failoverCooldowns.mark(failedOn, until, "额度已用尽", now);
        log("failover: allowance spent", { providerId: failedOn, until: until.toISOString() });
        if (state.closed) return { handled: true };

        if (turn) {
          // What the turn produced before it ran out belongs on the timeline.
          flushReasoning(state, turn);
          emitAssistantOnce(state, turn, turn.text);
          closeDecodeWindow(turn);
          turn.resumePending = true;
        }
        const notice = spentNotice(failedOn, failoverCooldowns.active(failedOn, now) ?? { until });
        // The failure reported where the resume would have been.
        const giveUp = (what: string): void => failTurn(state, turnId, rawReason, `${notice}，${what}`);

        // The user stopped the session while its failure was seen to.
        if (state.failoverStopped) {
          giveUp("已停止，未自动继续");
          return { handled: true };
        }

        const assigned = new Map<string, number>();
        // The failing session picks first; the others on the account share
        // what is left. A session taken off the account meanwhile, by another
        // session's move or by the user, only needs to carry on.
        const elsewhere = (): boolean => state.modelSelection?.providerId !== failedOn;
        const target = elsewhere()
          ? undefined
          : await moveOffAccount(state, failedOn, notice, (target) => `已切换到 ${target} 继续`, assigned, quotas);
        if (!target && !elsewhere()) {
          if (turn) turn.resumePending = false;
          return { handled: false, reason: everyAccountSpent(pool) };
        }
        void moveOtherSessions(failedOn, state, assigned, quotas)
          .catch((error) => log("failover: moving other sessions failed", { error: String(error) }));
        if (state.closed) return { handled: true };
        // Stopped while the move was under way.
        if (state.failoverStopped) {
          giveUp("已停止，未自动继续");
          return { handled: true };
        }

        // A turn that never started left nothing of the prompt in the transcript: send the prompt again.
        let text = FAILOVER_RESUME_TEXT;
        let failedTurnId: string | undefined;
        let attachments: ZcodeImageAttachment[] | undefined;
        if (turn?.started) {
          failedTurnId = turn.turnId;
        } else {
          const last = state.lastPrompt;
          if (turn) state.turns.delete(turn.turnId);
          if (!last || last.clientMessageId !== state.pendingClientMessageId) {
            // The prompt that failed was settled another way already.
            return { handled: true };
          }
          text = last.text;
          attachments = last.attachments;
        }
        const resume: PendingResume = {
          text,
          reason: rawReason,
          notice,
          ...(failedTurnId ? { failedTurnId } : {}),
          timer: setTimeout(() => {
            log("failover: the resuming turn never started");
            giveUp("切换账号后未能继续，请重新发送");
          }, RESUME_START_TIMEOUT_MS),
        };
        resume.timer.unref?.();
        state.failoverResume = resume;
        try {
          await withSessionRevision(state, (expectedRevision) => client.requestOk("session/send", {
            sessionId: state.zcodeSessionId,
            content: text,
            ...(attachments ? { attachments } : {}),
            modelSelection: state.modelSelection,
            expectedRevision,
            ...skillsDenylist(state),
          }));
        } catch (error) {
          log("failover: resuming failed", {
            sessionId: state.paseoSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          giveUp("切换账号后未能继续，请重新发送");
        }
        return { handled: true };
      };

      // ---- Automatic models ----

      /** The accounts behind each automatic model a catalog lists, in the catalog's order. */
      const automaticBacking = (catalog: ProviderCatalog): Map<string, FailoverAccount[]> => {
        const listed: Array<{ providerId: string; modelId: string }> = [];
        for (const model of catalog.models) {
          const ref = parseModelId(model.id);
          if (ref && ref.providerId !== AUTO_PROVIDER_ID) listed.push(ref);
        }
        return automaticAccounts(groupFailoverPools(readPool()), listed);
      };

      /** The accounts an automatic model may run on, in the catalog's order. */
      const autoAccountsFor = (catalog: ProviderCatalog, modelName: string): FailoverAccount[] =>
        automaticBacking(catalog).get(modelName) ?? [];

      /**
       * The account an automatic model is put on when the session is not
       * kept on one: the one whose weekly allowance returns soonest, after
       * them the ones with no known reset time, fullest first; spent and
       * cooling accounts left out, `prefer` winning a tie so a session moves
       * for a reason. When every account is out, the one that returns
       * soonest, so the session is on it when its allowance does.
       */
      const chooseAutoAccount = async (
        accounts: readonly FailoverAccount[],
        modelName: string,
        prefer?: string,
      ): Promise<FailoverAccount | undefined> => {
        // The sort is stable: only the preferred account moves, to the front.
        const ordered = [...accounts]
          .sort((a, b) => Number(b.providerId === prefer) - Number(a.providerId === prefer));
        const quotas = new Map<string, AccountQuota | undefined>();
        for (const [providerId, quota] of await readAllowances(ordered)) quotas.set(providerId, quota);
        for (const account of ordered) {
          const spent = exhaustedWindow(quotas.get(account.providerId));
          if (spent?.resetsAt) failoverCooldowns.mark(account.providerId, spent.resetsAt, "额度已用尽");
        }
        const ranked = rankFailoverCandidates({
          accounts: ordered,
          offers: () => true,
          cooldown: (providerId) => failoverCooldowns.active(providerId),
          quotas,
        });
        if (ranked.length) return ranked[0].account;
        const returns = (account: FailoverAccount): number | undefined =>
          (failoverCooldowns.active(account.providerId)?.until ?? exhaustedWindow(quotas.get(account.providerId))?.resetsAt)?.getTime();
        return ordered.sort((a, b) => (returns(a) ?? Infinity) - (returns(b) ?? Infinity))[0];
      };

      interface ModelChoice {
        thinkingOption?: string | null;
        previousThinkingOption?: string;
        /**
         * Of an automatic model: the session stays on the account it runs
         * this model on, until that account is cooling.
         */
        stay?: boolean;
      }

      /**
       * Run an automatic model on one of its accounts. Returns the model on
       * the account chosen, as `lgxglm/GLM-5.4`, or nothing when the session
       * stayed on the account it was on.
       */
      const runAutoModel = async (
        state: SessionState,
        catalog: ProviderCatalog,
        model: ProviderModel,
        choice: ModelChoice,
      ): Promise<string | undefined> => {
        const modelName = automaticModelOf(model.id)!;
        // The effort is settled first: a choice that cannot be made reads no allowance.
        const reasoningLevel = reasoningLevelFor(model, choice.thinkingOption, choice.previousThinkingOption);
        const accounts = autoAccountsFor(catalog, modelName);
        const running = state.modelSelection;
        const held = choice.stay && running?.modelId === modelName && !failoverCooldowns.active(running.providerId)
          ? accounts.find((account) => account.providerId === running.providerId)
          : undefined;
        const account = held ?? await chooseAutoAccount(accounts, modelName, running?.providerId);
        if (!account) throw new Error(`ZCode model is unavailable: ${model.id}`);
        await applyModel(state, resolveModelSelection(
          catalog,
          `${account.providerId}::${modelName}`,
          reasoningLevel,
          choice.previousThinkingOption,
        ));
        state.autoModel = model.id;
        // An automatic model is nobody's account choice: a cooldown moves the session like any other's.
        state.manualModelAt = undefined;
        if (held) return undefined;
        log("auto model: account chosen", { sessionId: state.paseoSessionId, model: model.id, to: account.providerId });
        return `${account.providerName}/${modelName}`;
      };

      /**
       * Put the session on the model Paseo asked for. An automatic model is
       * given an account first, so ZCode only ever hears an account's own
       * model; one that no longer has two accounts behind it is an account's
       * own model again. Returns what `runAutoModel` does when the model was
       * an automatic one.
       */
      const applyRequestedModel = async (
        state: SessionState,
        catalog: ProviderCatalog,
        requested: string | undefined,
        choice: ModelChoice,
      ): Promise<string | undefined> => {
        const modelName = automaticModelOf(requested);
        const model = modelName === undefined ? undefined : catalog.models.find((entry) => entry.id === requested);
        if (model) return runAutoModel(state, catalog, model, choice);
        if (modelName !== undefined) {
          // No two accounts offer the model any more: it runs where it still can.
          const current = state.modelSelection ? modelId(state.modelSelection) : undefined;
          const still = catalog.models.filter((entry) => parseModelId(entry.id)?.modelId === modelName);
          requested = (still.find((entry) => entry.id === current) ?? still[0])?.id;
          if (requested === undefined) throw new Error(`ZCode model is unavailable: ${autoModelId(modelName)}`);
        }
        const selection = resolveModelSelection(catalog, requested, choice.thinkingOption, choice.previousThinkingOption);
        await applyModel(state, selection);
        state.autoModel = undefined;
        return undefined;
      };

      /** Coalesce goal/compaction refreshes into one snapshot read. */
      function scheduleGoalRefresh(state: SessionState): void {
        if (state.closed) return;
        if (state.goalRefreshTimer) clearTimeout(state.goalRefreshTimer);
        state.goalRefreshTimer = setTimeout(() => {
          state.goalRefreshTimer = undefined;
          if (state.closed) return;
          void refreshSession(state).catch((error) => log("session refresh failed", String(error)));
        }, 300);
        state.goalRefreshTimer.unref?.();
      }

      const applyMode = async (state: SessionState, mode: string) => {
        const snapshot = await withSessionRevision(
          state,
          (expectedRevision) => client.requestOk("session/setMode", { sessionId: state.zcodeSessionId, mode, expectedRevision }),
        );
        // ZCode normalizes "plan" to planEnabled on top of the current
        // permission mode, so its snapshot reports that permission mode
        // (often "yolo") even when plan was accepted. Track the overlay from
        // the request; session.updated confirms or clears it afterwards.
        state.planEnabled = mode === "plan";
        applyOfficialState(state, snapshot as unknown as CreateOrResumeResult);
        if (state.mode !== mode) throw new Error(`ZCode did not apply mode "${mode}"; current mode is "${state.mode}"`);
      };

      const completePrompt = (
        state: SessionState,
        clientMessageId: string,
        result: { type: "completed" } | { type: "failed"; error: { message: string } } = { type: "completed" },
      ): void => {
        emit({
          type: "session.prompt_result",
          sessionId: state.paseoSessionId,
          clientMessageId,
          result,
        });
      };

      /** Execute one Paseo command prompt against the ZCode app-server. */
      const handleCommandPrompt = async (
        state: SessionState,
        input: { name: string; arguments: string },
        clientMessageId: string,
      ): Promise<void> => {
        const name = input.name.trim().toLowerCase();
        const args = input.arguments.trim();
        try {
          switch (name) {
            case "compact": {
              const response = await withSessionRevision(state, (expectedRevision) => client.requestOk("session/compact", {
                sessionId: state.zcodeSessionId,
                expectedRevision,
                ...(args ? { instructions: args } : {}),
              }));
              const snapshot = response.snapshot as CreateOrResumeResult | undefined;
              if (snapshot) applyOfficialState(state, snapshot);
              openCompaction(emit, state, "manual", snapshot?.projection?.contextUsed);
              emitCommandNotice(emit, state, args ? "已开始压缩会话：" + args : "已开始压缩会话");
              completePrompt(state, clientMessageId);
              return;
            }
            case "goal": {
              const parsed = parseGoalCommand(args);
              const response = await withSessionRevision(state, (expectedRevision) => client.requestOk("session/goal", {
                sessionId: state.zcodeSessionId,
                action: parsed.action,
                ...(parsed.objective ? { objective: parsed.objective } : {}),
                expectedRevision,
              }));
              const snapshot = response.snapshot as CreateOrResumeResult | undefined;
              if (snapshot) {
                applyOfficialState(state, snapshot);
                emitGoal(emit, state, snapshot.session.target ?? snapshot.projection?.target);
              }
              emitCommandNotice(
                emit,
                state,
                typeof response.response === "string" && response.response.trim()
                  ? response.response
                  : "Goal updated",
              );
              completePrompt(state, clientMessageId);
              scheduleGoalRefresh(state);
              return;
            }
            case "tasks": {
              const snapshot = await refreshSession(state);
              const jobs = (snapshot.projection?.backgroundJobs ?? [])
                .filter((job): job is Record<string, unknown> => !!job && typeof job === "object");
              const lines = jobs.map((job) => {
                const id = String(job.taskId ?? "?");
                const status = String(job.status ?? "running");
                const label = String(job.toolName ?? job.taskKind ?? job.command ?? "task");
                return id + " · " + status + " · " + label;
              });
              emitCommandNotice(emit, state, lines.length ? lines.join("\n") : "没有后台任务");
              completePrompt(state, clientMessageId);
              return;
            }
            case "stop-task": {
              const taskId = args.split(/\s+/u)[0] ?? "";
              if (!taskId) {
                emitCommandNotice(emit, state, "用法：/stop-task <taskId>", "warning");
                completePrompt(state, clientMessageId);
                return;
              }
              await client.requestOk("session/cancelBackgroundTask", {
                sessionId: state.zcodeSessionId,
                taskId,
              });
              emitCommandNotice(emit, state, "已请求停止后台任务 " + taskId);
              completePrompt(state, clientMessageId);
              scheduleGoalRefresh(state);
              scheduleBackgroundReconcile(state);
              return;
            }
            case "usage": {
              const usage = await client.requestOk("session/usage", { sessionId: state.zcodeSessionId });
              emitCommandNotice(emit, state, formatUsage(usage) || "暂无用量数据");
              completePrompt(state, clientMessageId);
              return;
            }
            case "fork": {
              const response = await withSessionRevision(state, (expectedRevision) => client.requestOk("session/fork", {
                sessionId: state.zcodeSessionId,
                expectedRevision,
                target: parseForkTarget(args),
              }));
              // The response snapshot belongs to the forked session, not this
              // one; applying it to the parent state would fail the identity
              // check and mix revisions.
              const forkedSessionId = typeof response.forkedSessionId === "string" ? response.forkedSessionId : "";
              emitCommandNotice(
                emit,
                state,
                forkedSessionId
                  ? "已创建分支会话 " + forkedSessionId + "，可在 Paseo 会话导入中打开"
                  : "ZCode 已创建分支会话",
              );
              completePrompt(state, clientMessageId);
              return;
            }
            default: {
              // Custom/prompt commands are expanded by ZCode's prompt path.
              const line = "/" + name + (args ? " " + args : "");
              await withSessionRevision(state, (expectedRevision) => client.requestOk("session/send", {
                sessionId: state.zcodeSessionId,
                content: line,
                ...(state.modelSelection ? { modelSelection: state.modelSelection } : {}),
                expectedRevision,
                ...skillsDenylist(state),
              }));
              completePrompt(state, clientMessageId);
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log("command failed", { sessionId: state.paseoSessionId, command: name, error: message });
          emitCommandNotice(emit, state, "命令 /" + name + " 失败：" + message, "error");
          completePrompt(state, clientMessageId, { type: "failed", error: { message } });
        }
      };

      const subsessionsNegotiated = () => connection.capabilities.includes("session.subsession");

      const backgroundJobVisible = (job: Record<string, unknown>): boolean =>
        !(subsessionsNegotiated() && String(job.taskKind ?? "") === "subagent");

      /** Forward the tasks of a session snapshot; a re-read never replays a row. */
      const emitVisibleBackgroundJobs = (
        state: SessionState,
        jobs: NonNullable<CreateOrResumeResult["projection"]>["backgroundJobs"],
      ): void => {
        if (!jobs) return;
        for (const job of jobs) {
          if (backgroundJobVisible(job as Record<string, unknown>)) {
            emitBackgroundJob(emit, state, job as Record<string, unknown>, { snapshot: true });
          }
        }
      };

      /** Re-emit the parent's Agent tool card so it links to the child session. */
      const refreshAgentToolCard = (parent: SessionState, record: SubagentChildRecord): void => {
        if (!record.toolCallId) return;
        for (const turn of parent.turns.values()) {
          const tool = turn.tools.get(record.toolCallId);
          if (!tool) continue;
          const base = buildTimelineToolDetail(tool.name, tool.input);
          const detail = base.type === "sub_agent"
            ? { ...base, childSessionId: record.childSessionId, ...(tool.log ? { log: tool.log } : {}) }
            : base;
          emit({
            type: "timeline.item",
            sessionId: parent.paseoSessionId,
            item: tool.outcome === "failed"
              ? {
                  type: "tool_call",
                  id: record.toolCallId,
                  callId: record.toolCallId,
                  name: tool.name,
                  status: "failed",
                  error: tool.error ?? `${tool.name} failed`,
                  detail,
                }
              : {
                  type: "tool_call",
                  id: record.toolCallId,
                  callId: record.toolCallId,
                  name: tool.name,
                  status: tool.outcome ?? "running",
                  error: null,
                  detail,
                },
          });
          return;
        }
      };

      /**
       * Paseo rejects a child session.opened unless the parent session has
       * already announced the session.subsession capability. The open
       * handshake is asynchronous, so events replayed by the app-server may
       * request a reconciliation pass before the parent is announced.
       */
      const canAttachSubagents = (parent: SessionState): boolean =>
        !parent.child && parent.ready && !parent.closed && subsessionsNegotiated();

      /**
       * Register a ZCode subagent child session as a Paseo subsession nested
       * under the parent's Agent tool call, backfill its transcript so far and
       * poll it while it runs.
       */
      const adoptSubagent = async (parent: SessionState, ref: SubagentRef): Promise<void> => {
        const childSessionId = String(ref.childSessionId ?? "");
        if (!childSessionId || !parent.subagents || !canAttachSubagents(parent)) return;
        let record = parent.subagents.get(childSessionId);
        if (!record) {
          record = {
            paseoSessionId: childSessionId,
            childSessionId,
            toolCallId: typeof ref.toolCallId === "string" ? ref.toolCallId : undefined,
            title: typeof ref.title === "string" ? ref.title : undefined,
            adopted: false,
            emittedRows: new Set(),
          };
          parent.subagents.set(childSessionId, record);
          const childState = stateFor(childSessionId, childSessionId);
          childState.child = true;
          childState.cwd = parent.cwd;
          emit({
            type: "session.opened",
            sessionId: record.paseoSessionId,
            parentSessionId: parent.paseoSessionId,
            ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
            capabilities: [],
            restoration: "parent" as const,
            cwd: parent.cwd ?? bridgeDir,
            ...(record.title ? { title: record.title } : {}),
          });
          refreshAgentToolCard(parent, record);
        }
        if (record.adopted) {
          if (ref.ended && !record.terminalEmitted) {
            // The listing carries the accurate outcome; a running poll only
            // reports coarse completion, so prefer this whenever it arrives.
            record.terminalEmitted = true;
            scheduleSubagentBackfill(parent, record);
            emit({
              type: "session.turn",
              sessionId: record.paseoSessionId,
              turnId: `zcode:subagent:${childSessionId}`,
              state: endedSubagentTurnState(ref.status),
            });
          }
          return;
        }
        record.adopted = true;
        // Resume is idempotent for active sessions and activates ended ones.
        await client.requestOk("session/resume", { sessionId: childSessionId }).catch(() => undefined);
        await ensureRuntimeReady(childSessionId);
        try {
          const snapshot = await withRuntimeReady(childSessionId, () => client.requestOk("session/read", {
            sessionId: childSessionId,
            messageLimit: 1000,
          })) as unknown as CreateOrResumeResult;
          // The parent may have closed while the child transcript was loading.
          if (!canAttachSubagents(parent)) return;
          await emitSubagentSnapshot(parent, record, snapshot.messages);
          if (!canAttachSubagents(parent)) return;
          if (!record.terminalEmitted) {
            record.terminalEmitted = true;
            if (!ref.ended && subagentSnapshotRunning(snapshot)) {
              startSubagentPolling(parent, record);
            } else {
              scheduleSubagentBackfill(parent, record);
              emit({
                type: "session.turn",
                sessionId: record.paseoSessionId,
                turnId: `zcode:subagent:${childSessionId}`,
                state: ref.ended
                  ? endedSubagentTurnState(ref.status)
                  : String(snapshot.session?.status ?? "") === "error" ? "failed" : "completed",
              });
            }
          }
        } catch (error) {
          log("subagent transcript unavailable", {
            sessionId: childSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          record.adopted = false;
        }
      };

      const subagentSnapshotRunning = (snapshot: CreateOrResumeResult): boolean => {
        const status = String(snapshot.session?.status ?? "running");
        return status === "running" || status === "waiting" || status === "paused";
      };

      const rowSignature = (item: ProviderTimelineItem): string => `${item.id}:${item.type}:${JSON.stringify(item).length}`;

      const emitSubagentSnapshot = async (parent: SessionState, record: SubagentChildRecord, messages: unknown): Promise<void> => {
        // A child's snapshot leaves out the images its tools returned, as its parent's does.
        const toolImages = await readZcodeHistoryImages(record.childSessionId, messages);
        const rows = await withZcodeImageSizes(zcodeHistoryTimelineItems(messages, record.childSessionId, undefined, toolImages));
        // The parent may have closed while the session store was read.
        if (!canAttachSubagents(parent)) return;
        if (!record.emittedRows) record.emittedRows = new Set();
        for (const item of rows) {
          const signature = rowSignature(item);
          if (record.emittedRows.has(signature)) continue;
          record.emittedRows.add(signature);
          emit({ type: "timeline.item", sessionId: record.paseoSessionId, item });
        }
      };

      const stopSubagentPolling = (record: SubagentChildRecord): void => {
        record.pollGeneration = (record.pollGeneration ?? 0) + 1;
        if (record.pollTimer) {
          clearTimeout(record.pollTimer);
          record.pollTimer = undefined;
        }
      };

      /**
       * A child that just ended can report an inactive status before its last
       * rows are persisted, so re-read it briefly and forward anything new.
       */
      const scheduleSubagentBackfill = (parent: SessionState, record: SubagentChildRecord): void => {
        stopSubagentPolling(record);
        // An ended child may have been the last of the fleet.
        scheduleBackgroundReconcile(parent);
        const generation = record.pollGeneration ?? 0;
        let growing = true;
        const tick = async (): Promise<void> => {
          if (record.pollGeneration !== generation || !growing) return;
          try {
            const snapshot = await withRuntimeReady(record.childSessionId, () => client.requestOk("session/read", {
              sessionId: record.childSessionId,
              messageLimit: 1000,
            })) as unknown as CreateOrResumeResult;
            if (record.pollGeneration !== generation) return;
            const before = record.emittedRows?.size ?? 0;
            await emitSubagentSnapshot(parent, record, snapshot.messages);
            // The backfill may have been stopped while the session store was read.
            if (record.pollGeneration !== generation) return;
            growing = (record.emittedRows?.size ?? 0) > before;
          } catch (error) {
            log("subagent backfill failed", {
              sessionId: record.childSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          if (growing && record.pollGeneration === generation) {
            record.pollTimer = setTimeout(() => void tick().catch(() => undefined), subagentSyncTiming.backfillMs);
            record.pollTimer.unref?.();
          }
        };
        record.pollTimer = setTimeout(() => void tick().catch(() => undefined), subagentSyncTiming.backfillMs);
        record.pollTimer.unref?.();
      };

      /**
       * The app-server pushes session events only for sessions subscribed at
       * the protocol level and keeps subagent child sessions out of that
       * stream, so a running child is followed by polling its snapshot until
       * its own status leaves the active set.
       */
      const startSubagentPolling = (parent: SessionState, record: SubagentChildRecord): void => {
        stopSubagentPolling(record);
        const generation = record.pollGeneration ?? 0;
        const tick = async (): Promise<void> => {
          if (record.pollGeneration !== generation) return;
          try {
            const snapshot = await withRuntimeReady(record.childSessionId, () => client.requestOk("session/read", {
              sessionId: record.childSessionId,
              messageLimit: 1000,
            })) as unknown as CreateOrResumeResult;
            if (record.pollGeneration !== generation) return;
            await emitSubagentSnapshot(parent, record, snapshot.messages);
            // Polling may have been restarted while the session store was read.
            if (record.pollGeneration !== generation) return;
            if (subagentSnapshotRunning(snapshot)) {
              record.pollTimer = setTimeout(() => void tick().catch(() => undefined), subagentSyncTiming.subagentPollMs);
              record.pollTimer.unref?.();
              return;
            }
            record.terminalEmitted = true;
            emit({
              type: "session.turn",
              sessionId: record.paseoSessionId,
              turnId: `zcode:subagent:${record.childSessionId}`,
              state: String(snapshot.session?.status ?? "") === "error" ? "failed" : "completed",
            });
            scheduleSubagentBackfill(parent, record);
          } catch (error) {
            log("subagent poll failed", {
              sessionId: record.childSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        };
        record.pollTimer = setTimeout(() => void tick().catch(() => undefined), subagentSyncTiming.subagentPollMs);
        record.pollTimer.unref?.();
      };

      const syncSubagents = async (parent: SessionState): Promise<void> => {
        if (!canAttachSubagents(parent)) return;
        if (parent.subagentSyncRunning) {
          parent.subagentSyncQueued = true;
          return;
        }
        parent.subagentSyncRunning = true;
        try {
          if (!parent.subagents || !subsessionsNegotiated()) return;
          let result: SessionSubagentsResult;
          try {
            result = await client.requestOk("session/subagents", {
              sessionId: parent.zcodeSessionId,
              endedLimit: 50,
            }) as unknown as SessionSubagentsResult;
          } catch {
            // Deferred or forgotten parent sessions have no subagent listing.
            return;
          }
          const refs = [
            ...(result.running ?? []).map((ref) => ({ ...ref, ended: false })),
            ...(result.ended?.items ?? []).map((ref) => ({ ...ref, ended: true })),
          ];
          for (const ref of refs) {
            // Adoption can take a while; stop if the parent closed meanwhile.
            if (!canAttachSubagents(parent)) return;
            try {
              await adoptSubagent(parent, ref);
            } catch (error) {
              log("subagent adoption failed", {
                childSessionId: ref.childSessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } finally {
          parent.subagentSyncRunning = false;
          if (parent.subagentSyncQueued) {
            parent.subagentSyncQueued = false;
            scheduleSubagentSync(parent, 0);
          }
        }
      };

      const scheduleSubagentSync = (parent: SessionState, delay: number): void => {
        if (!canAttachSubagents(parent)) return;
        const timers = parent.subagentSyncTimers ??= new Set();
        const timer = setTimeout(() => {
          timers.delete(timer);
          void syncSubagents(parent).catch((error) => log("subagent sync failed", String(error)));
        }, delay);
        timer.unref?.();
        timers.add(timer);
      };

      /** The delay before the next read of the session store: quick at first, then slow while a step is still running. */
      const toolImageDelay = (reads: number): number =>
        toolImageTiming.readDelays[Math.min(reads, toolImageTiming.readDelays.length - 1)];

      /**
       * Reads the session store again for the images of the settled tool calls
       * still waiting, as soon as a read may be made: the one read at a time.
       */
      const scheduleToolImages = (state: SessionState): void => {
        if (state.toolImageReading || !state.toolImageCalls?.size) return;
        if (state.toolImageTimer !== undefined) clearTimeout(state.toolImageTimer);
        const timer = setTimeout(() => {
          state.toolImageTimer = undefined;
          void readToolImages(state);
        }, toolImageDelay(state.toolImageReads ?? 0));
        timer.unref?.();
        state.toolImageTimer = timer;
      };

      /**
       * Show the images the settled tool calls returned, each after its call's
       * own row. The result event carries only the text beside an image, so
       * the calls' parts are looked up in the session store, where ZCode
       * records its attachments — and looked at again while nothing is there
       * yet: ZCode files the parts of a whole step, with their attachments,
       * once its last call has settled, which is after the slowest of them.
       */
      const readToolImages = async (state: SessionState): Promise<void> => {
        const calls = state.toolImageCalls;
        if (state.closed || !calls?.size) return;
        state.toolImageReads = (state.toolImageReads ?? 0) + 1;
        state.toolImageReading = true;
        try {
          for (const call of calls.values()) {
            if (!call.ended && !state.turns.has(call.turnId)) call.ended = true;
          }
          // A part is written with its attachments no earlier than its call's result.
          const updatedSince = Math.min(...[...calls.values()].map((call) => call.settledAt)) - toolImageTiming.writtenBeforeMs;
          const parts = await readZcodeToolParts(state.zcodeSessionId, { updatedSince });
          if (state.closed) return;
          const rows: ProviderTimelineItem[] = [];
          for (const [callId, call] of calls) {
            const images = parts?.get(callId)?.images;
            if (images?.length) {
              calls.delete(callId);
              rows.push(...zcodeImageItems(callId, call.name, images, zcodeToolSourceFile(call.input)));
            } else if (call.ended) {
              calls.delete(callId);
            }
          }
          if (!rows.length) return;
          const sized = await withZcodeImageSizes(rows);
          if (state.closed) return;
          for (const item of sized) emit({ type: "timeline.item", sessionId: state.paseoSessionId, item });
        } catch (error) {
          log("tool images unavailable", String(error));
        } finally {
          state.toolImageReading = false;
          scheduleToolImages(state);
        }
      };

      const closeSubagents = (parent: SessionState): void => {
        for (const timer of parent.subagentSyncTimers ?? []) clearTimeout(timer);
        parent.subagentSyncTimers?.clear();
        // The background turn stands for that fleet and belongs to the same
        // Paseo session, so it goes away with it.
        forgetBackgroundTurn(parent);
        if (!parent.subagents?.size) return;
        for (const record of parent.subagents.values()) {
          stopSubagentPolling(record);
          emit({ type: "session.closed", sessionId: record.paseoSessionId });
          sessions.delete(record.childSessionId);
          zcodeIdFor.delete(record.paseoSessionId);
        }
        parent.subagents.clear();
      };

      /** True while a ZCode turn of this session has started and not settled. */
      const zcodeTurnActive = (state: SessionState): boolean =>
        [...state.turns.values()].some((turn) => turn.started);

      /**
       * Background work ZCode has reported so far: its task inventory and the
       * subagent children still being polled. Only a fallback for when the
       * snapshot read fails; a poll that keeps failing would never retire its
       * child here.
       */
      const knownBackgroundWork = (state: SessionState): boolean =>
        [...(state.backgroundJobs?.values() ?? [])].some((job) => backgroundJobStatus(job) === "running")
        || [...(state.subagents?.values() ?? [])].some((record) => record.adopted && !record.terminalEmitted);

      const canTrackBackgroundWork = (state: SessionState): boolean =>
        !state.child && state.ready && !state.closed;

      /** Drop the background turn without reporting it; its Paseo session is going away. */
      const forgetBackgroundTurn = (state: SessionState): void => {
        if (state.backgroundReconcileTimer) clearTimeout(state.backgroundReconcileTimer);
        if (state.backgroundPollTimer) clearTimeout(state.backgroundPollTimer);
        clearBackgroundStop(state);
        state.backgroundReconcileTimer = undefined;
        state.backgroundPollTimer = undefined;
        state.backgroundReconcileQueued = false;
        state.backgroundTurnId = undefined;
        state.backgroundTurnState = undefined;
      };

      const closeBackgroundTurn = (
        state: SessionState,
        outcome: "completed" | "canceled" | "failed",
        error?: { message: string },
      ): void => {
        const turnId = state.backgroundTurnId;
        if (!turnId) return;
        if (outcome === "failed") state.backgroundTurnSuspended = true;
        forgetBackgroundTurn(state);
        log("background turn closed", { sessionId: state.paseoSessionId, turnId, outcome });
        emit({
          type: "session.turn",
          sessionId: state.paseoSessionId,
          turnId,
          state: outcome,
          error,
        });
      };

      /** Re-check while open even if ZCode never pushes the last task's end. */
      const armBackgroundPoll = (state: SessionState): void => {
        if (state.backgroundPollTimer) clearTimeout(state.backgroundPollTimer);
        const timer = setTimeout(() => {
          state.backgroundPollTimer = undefined;
          if (!state.backgroundTurnId) return;
          armBackgroundPoll(state);
          scheduleBackgroundReconcile(state, 0);
        }, subagentSyncTiming.backgroundPollMs);
        timer.unref?.();
        state.backgroundPollTimer = timer;
      };

      /**
       * Bring the background turn in line with ZCode: open it while background
       * tasks outlive ZCode's own turn, close it once they and every ZCode turn
       * are done. Task lifecycle pushes and the subagent listing only trigger
       * it; the decision reads a fresh snapshot.
       */
      const reconcileBackgroundTurn = async (state: SessionState): Promise<void> => {
        state.backgroundReconcileRunning = true;
        try {
          if (!canTrackBackgroundWork(state)) return;
          let jobs: Array<Record<string, unknown>> | undefined;
          try {
            const snapshot = await client.requestOk("session/read", {
              sessionId: state.zcodeSessionId,
              messageLimit: 1,
            }) as unknown as CreateOrResumeResult;
            if (!canTrackBackgroundWork(state)) return;
            applyOfficialState(state, snapshot);
            jobs = (snapshot.projection?.backgroundJobs ?? [])
              .filter((job): job is Record<string, unknown> => !!job && typeof job === "object" && !Array.isArray(job));
          } catch (error) {
            log("background work snapshot unavailable", {
              sessionId: state.paseoSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          const running = jobs
            ? jobs.some((job) => backgroundJobStatus(job) === "running")
            : knownBackgroundWork(state);
          if (state.backgroundTurnId) {
            if (!running && !zcodeTurnActive(state)) {
              closeBackgroundTurn(state, state.backgroundTurnState ?? "completed");
            }
            return;
          }
          // A prompt about to start owns the next turn, and after a stop or a
          // failure the leftover work stays out of sight until the next prompt.
          if (!running || zcodeTurnActive(state) || state.pendingClientMessageId || state.backgroundTurnSuspended) {
            return;
          }
          const turnId = `zcode:background-turn:${++backgroundTurnSeq}`;
          state.backgroundTurnId = turnId;
          state.backgroundTurnState = "completed";
          log("background turn opened", { sessionId: state.paseoSessionId, turnId, tasks: jobs?.length });
          emit({ type: "session.turn", sessionId: state.paseoSessionId, turnId, state: "started" });
          armBackgroundPoll(state);
        } finally {
          state.backgroundReconcileRunning = false;
          if (state.backgroundReconcileQueued) {
            state.backgroundReconcileQueued = false;
            scheduleBackgroundReconcile(state, 0);
          }
        }
      };

      const scheduleBackgroundReconcile = (
        state: SessionState,
        delay: number = subagentSyncTiming.settledMs,
      ): void => {
        if (!canTrackBackgroundWork(state)) return;
        if (state.backgroundReconcileTimer) return;
        if (state.backgroundReconcileRunning) {
          // The pass in flight predates whatever triggered this one.
          state.backgroundReconcileQueued = true;
          return;
        }
        const timer = setTimeout(() => {
          state.backgroundReconcileTimer = undefined;
          void reconcileBackgroundTurn(state)
            .catch((error) => log("background work reconcile failed", String(error)));
        }, delay);
        timer.unref?.();
        state.backgroundReconcileTimer = timer;
      };

      /**
       * Ask ZCode to cancel its running background tasks. `session/stop` only
       * aborts the active turn, so without this a stop would leave a subagent
       * fleet running behind an agent Paseo shows as idle.
       */
      const cancelBackgroundWork = async (state: SessionState): Promise<void> => {
        // Read the inventory first: a stop can come before any pass saw the tasks.
        try {
          const snapshot = await client.requestOk("session/read", {
            sessionId: state.zcodeSessionId,
            messageLimit: 1,
          }) as unknown as CreateOrResumeResult;
          rememberBackgroundJobs(state, snapshot.projection?.backgroundJobs, true);
        } catch (error) {
          log("background work snapshot unavailable", {
            sessionId: state.paseoSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (state.closed) return;
        const running = [...(state.backgroundJobs?.values() ?? [])]
          .filter((job) => backgroundJobStatus(job) === "running" && job.cancellable !== false);
        await Promise.all(running.map(async (job) => {
          try {
            await client.requestOk("session/cancelBackgroundTask", {
              sessionId: state.zcodeSessionId,
              taskId: String(job.taskId),
            });
          } catch (error) {
            log("background task cancellation failed", {
              sessionId: state.paseoSessionId,
              taskId: job.taskId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }));
      };

      const clearBackgroundStop = (state: SessionState): void => {
        if (state.backgroundStopTimer) clearTimeout(state.backgroundStopTimer);
        state.backgroundStopTimer = undefined;
      };

      /**
       * Paseo interrupts a run the same way for Stop and right before it
       * replaces the turn with a new message, and only a stop may take the
       * fleet down. The replacing prompt follows within moments, so the
       * cancellation waits and is dropped when one arrives.
       */
      const scheduleBackgroundStop = (state: SessionState): void => {
        clearBackgroundStop(state);
        const timer = setTimeout(() => {
          state.backgroundStopTimer = undefined;
          if (state.closed) return;
          // A second stop while one cancellation is under way queues behind it,
          // so the one promise a request waits for covers them both.
          const work = (state.backgroundStopWork ?? Promise.resolve())
            .then(() => cancelBackgroundWork(state));
          state.backgroundStopWork = work;
          const settled = () => {
            if (state.backgroundStopWork === work) state.backgroundStopWork = undefined;
          };
          void work.then(settled, settled);
        }, subagentSyncTiming.stopGraceMs);
        timer.unref?.();
        state.backgroundStopTimer = timer;
      };

      const sessionInputs = new Map<string, Promise<void>>();
      const connection: ProviderConnection = {
        get version() {
          return PROVIDER_PROTOCOL_VERSION;
        },
        get capabilities() {
          return negotiateProviderCapabilities(
            request.capabilities,
            SUPPORTED_CAPABILITIES.filter((capability) => taskIndex.available || !["session.archive", "session.unarchive"].includes(capability)),
          ) as readonly string[];
        },
        send: async (input: ProviderInput) => {
          const archivedId = (input.type === "session.archive" || input.type === "session.unarchive")
            ? (input.persistence.data as { zcodeSessionId?: string })?.zcodeSessionId : undefined;
          const sessionId = "sessionId" in input ? input.sessionId
            : archivedId ? sessions.get(archivedId)?.paseoSessionId ?? archivedId : undefined;
          // Serialize inputs for one ZCode session even when Paseo uses
          // different provider session ids for them: a close for the old
          // session and the open that replaces it must never run concurrently,
          // or they race on the same SessionState and leak events under the
          // already-closed parent id. The Paseo id stays in the key set so
          // prompts still queue behind the open that created them.
          const zcodeForInput = (candidate: ProviderInput): string | undefined => {
            if (candidate.type === "session.archive" || candidate.type === "session.unarchive") {
              return (candidate.persistence.data as { zcodeSessionId?: string })?.zcodeSessionId;
            }
            if (candidate.type === "session.open") {
              const persisted = (candidate.persistence?.data as { zcodeSessionId?: string } | undefined)?.zcodeSessionId;
              return typeof persisted === "string" ? persisted : undefined;
            }
            return "sessionId" in candidate ? zcodeIdFor.get(candidate.sessionId) : undefined;
          };
          const serialKeys: string[] = [];
          if (sessionId) serialKeys.push(sessionId);
          const zcodeKey = zcodeForInput(input);
          if (zcodeKey && !serialKeys.includes(zcodeKey)) serialKeys.push(zcodeKey);
          const pending = serialKeys
            .map((key) => sessionInputs.get(key))
            .filter((entry): entry is Promise<void> => entry !== undefined);
          const handled = (pending.length ? Promise.all(pending).then(() => undefined) : Promise.resolve())
            .then(() => handleInput(input)).catch((error) => {
            const message = error instanceof Error
              ? (zcodeFailurePresentation(error as Error & { code?: number }) || error.message)
              : String(error);
            if (input.type === "session.open") {
              // A failed open must not leave its Paseo session id behind: the
              // next open gets a new id, and a stale binding would make child
              // subsessions reference a parent Paseo never registered.
              const persisted = input.persistence?.data as { zcodeSessionId?: string } | undefined;
              const state = (persisted?.zcodeSessionId ? sessions.get(persisted.zcodeSessionId) : undefined)
                ?? stateByPaseoId(input.sessionId);
              if (state && state.paseoSessionId === input.sessionId) {
                log("discarding state from a failed open", { zcodeSessionId: state.zcodeSessionId, paseoSessionId: input.sessionId });
                state.ready = false;
                state.closed = true;
                closeSubagents(state);
                options.skills?.unregisterSession(input.sessionId);
                sessions.delete(state.zcodeSessionId);
                if (zcodeIdFor.get(input.sessionId) === state.zcodeSessionId) {
                  zcodeIdFor.delete(input.sessionId);
                }
              }
            }
            if (input.type === "session.prompt") {
              const state = sessions.get(zcodeIdFor.get(input.sessionId) ?? input.sessionId);
              if (state) state.pendingClientMessageId = undefined;
              emit({
                type: "session.prompt_result",
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: { type: "failed", error: { message } },
              });
            } else {
              const requestId = (input as { requestId?: string }).requestId;
              if (requestId) failRequest(requestId, message);
              else log("input failed", message);
            }
          });
          for (const key of serialKeys) sessionInputs.set(key, handled);
          await handled;
          for (const key of serialKeys) {
            if (sessionInputs.get(key) === handled) sessionInputs.delete(key);
          }
        },
        onEvent: (next) => {
          listener = next;
          const backlog = queued;
          queued = [];
          for (const event of backlog) next(event);
          return () => {
            listener = undefined;
          };
        },
        close: async () => {
          for (const state of sessions.values()) {
            if (!state.child) {
              state.closed = true;
              closeSubagents(state);
            }
            options.skills?.unregisterSession(state.paseoSessionId);
          }
          removeSkillsRequester?.();
          await client.close();
        },
      };

      /**
       * `session/create` or `session/resume`, with the session's MCP servers
       * and, while its Skills switch is off, the Skill tool denied. An
       * app-server that refuses a field still opens the session: each attempt
       * keeps less than the one before it, down to the bare parameters.
       */
      const requestSession = async (
        method: "session/create" | "session/resume",
        params: Record<string, unknown>,
        mcpServers: ZcodeSessionMcpServer[] | undefined,
        denylist: string[] | undefined,
      ): Promise<Record<string, unknown>> => {
        const denied = denylist ? { ...params, toolDenylist: denylist } : undefined;
        const attempts: Record<string, unknown>[] = [];
        const add = (candidate: Record<string, unknown>) => {
          if (!attempts.some((attempt) => JSON.stringify(attempt) === JSON.stringify(candidate))) attempts.push(candidate);
        };
        if (mcpServers && denied) add({ ...denied, mcpServers });
        if (mcpServers) add({ ...params, mcpServers });
        if (denied) add(denied);
        add(params);
        for (const [index, attempt] of attempts.entries()) {
          try {
            return await client.requestOk(method, attempt, 60_000);
          } catch (error) {
            if (index === attempts.length - 1) throw error;
            // Say what the next attempt goes without.
            const next = attempts[index + 1];
            const lostMcp = "mcpServers" in attempt && !("mcpServers" in next);
            const lostDeny = "toolDenylist" in attempt && !("toolDenylist" in next);
            const lost = [lostMcp ? "MCP servers" : "", lostDeny ? "Skills switch" : ""].filter(Boolean).join(" and ");
            const without = lostMcp && lostDeny ? "both" : lostMcp ? "the ones Paseo supplies" : "it";
            log(`ZCode refused the session's ${lost}; opening without ${without}`, {
              method,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        throw new Error("unreachable");
      };

      /** `toolDenylist` for each prompt while the session's Skills switch is off. */
      const skillsDenylist = (state: SessionState): Record<string, unknown> =>
        state.skillsInjected ? {} : { toolDenylist: [SKILL_TOOL_NAME] };

      const handleInput = async (input: ProviderInput) => {
        log(`input: ${input.type}`);
        switch (input.type) {
          case "catalog": {
            const catalog = await ensureCatalog({ force: true });
            emit({ type: "catalog", requestId: input.requestId, catalog });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "sessions": {
            const list = (await client.requestOk("session/list", {})) as {
              sessions?: Array<Record<string, unknown>>;
            };
            let hidden = new Set<string>();
            if (taskIndex.available) {
              try {
                hidden = await taskIndex.hiddenSessionIds();
              } catch (error) {
                log("failed to read ZCode task index; listing sessions without archive filter", error);
              }
            }
            // Forked sessions are user-facing conversations too; auxiliary
            // side chats and workflow/subagent children stay out of the picker.
            const importableKinds = new Set(["interactive", "fork"]);
            const summaries: ProviderSessionSummary[] = (list.sessions ?? [])
              .filter((s) => s.sessionKind === undefined || importableKinds.has(String(s.sessionKind)))
              .filter((s) => !hidden.has(String(s.sessionId)))
              .map((s) => ({
                persistence: { version: 1, data: { zcodeSessionId: String(s.sessionId) } },
                cwd: ((s.workspace as Record<string, unknown> | undefined)?.workspacePath as string) ?? bridgeDir,
                title: (s.title as string) || undefined,
                updatedAt: typeof s.updatedAt === "number" ? new Date(s.updatedAt).toISOString() : undefined,
              }));
            emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.open": {
            await ensureAccountProviders();
            const persisted = input.persistence?.data as { zcodeSessionId?: string } | undefined;
            const existingId = persisted?.zcodeSessionId;
            // Close the subagent gate before the first await. Events replayed by
            // the app-server during resume must not attach children against a
            // state whose new parent session Paseo has not announced yet.
            if (existingId && existingId.startsWith("sess_")) {
              const pendingState = stateFor(input.sessionId, existingId);
              pendingState.ready = false;
              pendingState.closed = false;
              pendingState.revision = undefined;
              pendingState.modeEventSeq = undefined;
              pendingState.planEnabled = undefined;
            }
            const cwd = input.config.cwd || bridgeDir;
            // Off: ZCode opens the session without the Skill tool, and builds
            // no skills listing for a session that lacks the tool.
            const skillsInjected = readSkillsInjected(input.config);
            const skillsDenylistAtOpen = skillsInjected ? undefined : [SKILL_TOOL_NAME];
            // Paseo's MCP servers, its `paseo` one included, take the place of ZCode's same-named ones.
            const mcpServers = resolveZcodeSessionMcpServers({
              paseo: input.config.mcpServers ?? {},
              cwd,
              warn: (message, detail) => log(message, detail),
            });
            let result: CreateOrResumeResult;
            let resuming = false;
            if (existingId && existingId.startsWith("sess_")) {
              resuming = true;
              result = (await requestSession("session/resume", { sessionId: existingId }, mcpServers, skillsDenylistAtOpen)) as unknown as CreateOrResumeResult;
            } else {
              result = (await requestSession("session/create", {
                workspace: { workspacePath: cwd, workspaceKey: cwd },
                persistence: input.config.persist ? "immediate" : "deferred",
              }, mcpServers, skillsDenylistAtOpen)) as unknown as CreateOrResumeResult;
            }
            const zcodeSessionId = result.session.sessionId;
            const state = stateFor(input.sessionId, zcodeSessionId);
            state.ready = false;
            state.closed = false;
            state.revision = undefined;
            state.modeEventSeq = undefined;
            state.planEnabled = undefined;
            state.paseoTurnId = undefined;
            state.manualModelAt = undefined;
            state.failoverStopped = undefined;
            state.skillsInjected = skillsInjected;
            state.skillsDeniedAtOpen = !skillsInjected;
            dropPendingResume(state);
            // A replay rebuilds Paseo's timeline, so every task row goes with it.
            if (input.history === "replay") state.backgroundRows = undefined;
            state.cwd = input.config.cwd || bridgeDir;
            // The Skills list of this session's composer reads this app-server.
            options.skills?.registerSession(input.sessionId, {
              cwd,
              injected: () => state.skillsInjected,
              catalog: (view) => requestSkillCatalog(skillsRequest, { cwd, ...(view === "session" ? { sessionId: state.zcodeSessionId } : {}) }),
            });
            applyOfficialState(state, result);
            // ZCode 4.0 activates a resumed runtime asynchronously and its
            // resident session pool may reclaim a session without subscribers
            // once the in-flight operations drain. Subscribe before probing the
            // catalog (which creates and closes a throwaway session) so the
            // pool keeps this one, then wait out a cold activation.
            await ensureRuntimeReady(zcodeSessionId);
            await withRuntimeReady(zcodeSessionId, () => client.requestOk("session/subscribe", {
              sessionId: zcodeSessionId,
              deliveryKind: "desktop-continuous",
            }));
            const catalog = await ensureCatalog();
            state.catalog = catalog;
            let historyMessages = result.messages;
            let childSessionIds: Map<string, string> | undefined;
            let toolImages: ReadonlyMap<string, readonly ZcodeToolImage[]> | undefined;
            if (resuming && input.history === "replay") {
              try {
                const snapshot = await client.requestOk("session/read", {
                  sessionId: zcodeSessionId,
                  messageLimit: 1000,
                }) as unknown as CreateOrResumeResult;
                historyMessages = snapshot.messages ?? historyMessages;
              } catch (error) {
                log("history replay unavailable; keeping the resumed session open", {
                  sessionId: zcodeSessionId,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              historyMessages = await activeBranchHistory(zcodeSessionId, historyMessages ?? []);
              // The snapshot leaves out the images tools returned; they are
              // read from the session store, as the branch record just was.
              try {
                toolImages = await readZcodeHistoryImages(zcodeSessionId, historyMessages);
              } catch (error) {
                log("history images unavailable; replaying without them", {
                  sessionId: zcodeSessionId,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              if (subsessionsNegotiated()) {
                // Map Agent tool calls to their child sessions so replayed
                // cards link to the subsessions attached below.
                try {
                  const listing = await client.requestOk("session/subagents", {
                    sessionId: zcodeSessionId,
                    endedLimit: 50,
                  }) as unknown as SessionSubagentsResult;
                  childSessionIds = new Map();
                  for (const ref of [...(listing.running ?? []), ...(listing.ended?.items ?? [])]) {
                    if (ref.childSessionId && ref.toolCallId) {
                      childSessionIds.set(ref.toolCallId, ref.childSessionId);
                    }
                  }
                } catch (error) {
                  log("subagent listing unavailable for replay", {
                    sessionId: zcodeSessionId,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
            }
            const current = result.settings?.model?.current ?? result.session.model;
            // A session that names no model starts on what ZCode starts it on, as an automatic model when it has one.
            const requested = input.config.model
              ?? automaticTwin(catalog.models, automaticBacking(catalog), current ? modelId(current) : undefined)
              ?? (current ? modelId(current) : undefined)
              ?? catalog.defaultModel;
            const chosen = await applyRequestedModel(state, catalog, requested, {
              thinkingOption: input.config.thinkingOption,
              previousThinkingOption: current?.options?.reasoningLevel ?? result.settings?.thoughtLevel?.current,
              // A session that ran before stays on the account it ran this model on, while the account can be asked.
              stay: resuming,
            });
            if (input.config.mode && input.config.mode !== state.mode) {
              await applyMode(state, input.config.mode);
            }
            state.ready = true;
            const persistence = { version: 1, data: { zcodeSessionId } };
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities: connection.capabilities,
              restoration: "core",
              persistence,
              title: result.session.title || input.config.title || undefined,
              cwd: input.config.cwd,
            });
            emit({ type: "session.persistence", sessionId: input.sessionId, persistence });
            emitSessionConfig(state, state.catalog ?? catalog);
            if (resuming && input.history === "replay") {
              // Usage notices are live-only. Paseo persists timeline rows
              // durably, while replaying a notification on every reopen would
              // append it again (the projection drops notification ids), so
              // rebuilding them here would multiply the rows. The session
              // totals below still seed the context meter once after open.
              const historyRows = await withZcodeImageSizes(
                zcodeHistoryTimelineItems(historyMessages, input.sessionId, childSessionIds, toolImages),
              );
              for (const item of historyRows) {
                emit({ type: "timeline.item", sessionId: input.sessionId, item });
              }
              // A rewind that also restored files reported that before Paseo
              // replaced the timeline; say it again now that the row can stay.
              const carriedNotice = postReplayNotices.get(zcodeSessionId);
              if (carriedNotice) {
                postReplayNotices.delete(zcodeSessionId);
                emitCommandNotice(emit, state, carriedNotice);
              }
              void (async () => {
                try {
                  const totals = await client.requestOk("session/usage", { sessionId: zcodeSessionId }, 5_000);
                  if (state.closed) return;
                  emit({
                    type: "session.usage",
                    sessionId: input.sessionId,
                    usage: {
                      ...(typeof totals.inputTokens === "number" ? { inputTokens: totals.inputTokens } : {}),
                      ...(typeof totals.outputTokens === "number" ? { outputTokens: totals.outputTokens } : {}),
                      ...(typeof totals.cacheReadTokens === "number" ? { cachedInputTokens: totals.cacheReadTokens } : {}),
                      ...(state.contextWindow !== undefined ? { contextWindowMaxTokens: state.contextWindow } : {}),
                      ...(state.contextUsed !== undefined ? { contextWindowUsedTokens: state.contextUsed } : {}),
                    },
                  });
                } catch {
                  // Totals are a replay nicety; an unavailable API must not fail the reopen.
                }
              })();
            }
            emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            emitTodos(emit, state, result.todos);
            emitCommands(emit, state, result.slashCommands);
            emitGoal(emit, state, result.session.target ?? result.projection?.target);
            emitUsageContext(emit, state, result.projection?.contextUsed, result.projection?.contextWindow);
            if (result.runtime?.activeTurnKind === "compact") {
              openCompaction(emit, state, "auto", result.projection?.contextUsed);
            }
            emitVisibleBackgroundJobs(state, result.projection?.backgroundJobs);
            if (resuming) {
              // Attach (or refresh) subagent child subsessions without
              // blocking the open handshake.
              scheduleSubagentSync(state, 0);
            }
            // Work ZCode still has in the background keeps a reopened session
            // showing as running, whatever an earlier stop or failure left.
            state.backgroundTurnSuspended = false;
            scheduleBackgroundReconcile(state);
            // The account an automatic model was put on is the plugin's choice: say which.
            if (chosen) emitCommandNotice(emit, state, `已自动选择 ${chosen}`);
            // Opened on an account that ran out: off it before the first request.
            void leaveSpentAccount(state).catch((error) => log("failover: moving a reopened session failed", String(error)));
            return;
          }
          case "session.prompt": {
            const zcodeSessionId = zcodeIdFor.get(input.sessionId) ?? input.sessionId;
            const state = sessions.get(zcodeSessionId);
            if (!state?.ready || !state.modelSelection) throw new Error("ZCode session is not ready; reopen it before sending");
            // A prompt right behind an interrupt replaces its turn; the
            // background tasks it left must survive.
            clearBackgroundStop(state);
            await refreshSession(state);
            if (input.prompt.input.type === "command") {
              await handleCommandPrompt(state, input.prompt.input, input.prompt.clientMessageId);
              return;
            }
            const prepared = prepareZcodePrompt(input.prompt.input.content);
            // A move to another account under way sends its turn from where
            // it ends: the prompt waits for it.
            while (state.failoverBusy || state.failoverMoving) {
              await Promise.all([state.failoverBusy?.done, state.failoverMoving]);
            }
            if (state.closed || !state.ready || !state.modelSelection) {
              throw new Error("ZCode session is not ready; reopen it before sending");
            }
            // A prompt of the user's is never the resume they stopped, whatever it says.
            if (state.failoverStopped?.text === prepared.text) state.failoverStopped = undefined;
            // Off an account that ran out, before the prompt asks anything of it.
            await leaveSpentAccount(state);
            state.pendingClientMessageId = input.prompt.clientMessageId;
            state.lastPrompt = {
              clientMessageId: input.prompt.clientMessageId,
              text: prepared.text,
              ...(prepared.attachments ? { attachments: prepared.attachments } : {}),
              providerId: state.modelSelection?.providerId,
            };
            log("sending with model", { sessionId: input.sessionId, ...state.modelSelection });
            await withSessionRevision(state, (expectedRevision) => client.requestOk("session/send", {
              sessionId: zcodeSessionId,
              content: prepared.text,
              ...prepared.attachments ? { attachments: prepared.attachments } : {},
              modelSelection: state.modelSelection,
              expectedRevision,
              ...skillsDenylist(state),
            }));
            // ZCode folds a message into a turn that is already running
            // instead of starting one for it, and no turn.started follows:
            // that turn is the prompt's. This includes a turn absorbed by a
            // background turn that a stop or failure has since closed.
            const running = [...state.turns.values()].findLast((turn) => turn.started);
            if (running && state.pendingClientMessageId === input.prompt.clientMessageId) {
              bindPrompt(state, running, input.prompt.clientMessageId);
            }
            return;
          }
          case "session.interrupt": {
            const zcodeSessionId = zcodeIdFor.get(input.sessionId) ?? input.sessionId;
            await client.requestOk("session/stop", { sessionId: zcodeSessionId });
            const state = sessions.get(zcodeSessionId);
            if (state) {
              // Work that outlives the stopped turn must not make the agent
              // look busy again behind the user's back; the next prompt lifts this.
              state.backgroundTurnSuspended = true;
              if (state.backgroundTurnId) closeBackgroundTurn(state, "canceled");
              scheduleBackgroundStop(state);
              stopPendingResume(state);
            }
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.revert": {
            const zcodeSessionId = zcodeIdFor.get(input.sessionId) ?? input.sessionId;
            const state = sessions.get(zcodeSessionId);
            if (!state?.ready) throw new Error("ZCode session is not ready; reopen it before rewinding");
            const targetMessageId = typeof input.token === "string" ? input.token.trim() : "";
            if (!targetMessageId) throw new Error("ZCode rewind target is missing its message ID");
            if (state.revert) throw new Error("ZCode is already rewinding this session");
            await refreshSession(state);
            // ZCode has no rewind RPC: `/rewind` runs as a turn of its own and
            // the send's reply only accepts it, so the turn's end settles it.
            const command = `/rewind ${REVERT_ARGUMENT[input.scope]} ${targetMessageId}`;
            const triggered: Record<string, unknown>[] = [];
            const outcome = await new Promise<RewindOutcome>((resolve) => {
              const pending: PendingRevert = {
                command,
                triggered,
                settle: resolve,
                timer: setTimeout(() => failRevert(state, "ZCode 回退超时：30 秒内未完成"), REVERT_TIMEOUT_MS),
              };
              pending.timer.unref?.();
              state.revert = pending;
              void withSessionRevision(state, (expectedRevision) => client.requestOk("session/send", {
                sessionId: zcodeSessionId,
                content: command,
                expectedRevision,
                ...skillsDenylist(state),
              })).catch((error) => {
                failRevert(
                  state,
                  zcodeFailurePresentation(error as Error & { code?: number })
                    || (error instanceof Error ? error.message : String(error)),
                );
              });
            });
            const result = "failed" in outcome
              ? { ok: false as const, message: outcome.failed }
              : rewindOutcome(input.scope, triggered, outcome.response, outcome.resultType);
            if (!result.ok) {
              log("rewind declined", { sessionId: input.sessionId, scope: input.scope, targetMessageId, message: result.message });
              emit({ type: "request.failed", requestId: input.requestId, error: { message: result.message } });
              return;
            }
            log("rewound", { sessionId: input.sessionId, scope: input.scope, targetMessageId });
            if (input.scope === "files") {
              emitCommandNotice(emit, state, result.response);
            } else if (input.scope === "both") {
              // Paseo replaces the timeline to drop the rewound messages, so
              // the restored-file half of the report waits for that replay.
              const restoredFiles = result.response
                .split("\n")
                .filter((line) => line.trim() && !line.startsWith("Rewind conversation") && !line.startsWith("Rewound conversation"))
                .join("\n");
              postReplayNotices.set(zcodeSessionId, restoredFiles || result.response);
            }
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.configure": {
            const zcodeSessionId = zcodeIdFor.get(input.sessionId) ?? input.sessionId;
            const state = sessions.get(zcodeSessionId);
            if (!state?.ready || !state.modelSelection) throw new Error("ZCode session is not ready; reopen it before configuring");
            const changes = input.changes;
            await refreshSession(state);
            const catalog = state.catalog ?? await ensureCatalog();
            try {
              if (changes.model !== undefined || changes.thinkingOption !== undefined) {
                const chosen = await applyRequestedModel(
                  state,
                  catalog,
                  changes.model === null
                    ? catalog.defaultModel
                    : changes.model ?? (state.autoModel ?? (state.modelSelection ? modelId(state.modelSelection) : undefined)),
                  {
                    thinkingOption: changes.thinkingOption,
                    previousThinkingOption: state.modelSelection.options?.reasoningLevel,
                    // Of an automatic model: its account is chosen with it, while a new effort alone leaves the account.
                    stay: changes.model === undefined,
                  },
                );
                // The user's own account choice: a cooldown that began earlier does not move the session again.
                if (changes.model !== undefined && state.autoModel === undefined) state.manualModelAt = Date.now();
                if (chosen) emitCommandNotice(emit, state, `${changes.model !== undefined ? "已自动选择" : "本会话改用"} ${chosen}`);
              }
              if (changes.mode !== undefined) {
                const mode = changes.mode ?? catalog.defaultMode;
                if (mode) {
                  await applyMode(state, mode);
                }
              }
              // null under providerOptions returns the key to the provider's own default, so it is told from an absent key.
              const options = changes.providerOptions;
              const skills = options && ZCODE_SKILLS_OPTION_KEY in options
                ? options[ZCODE_SKILLS_OPTION_KEY]
                : changes.settings?.[ZCODE_SKILLS_OPTION_KEY];
              if (skills !== undefined) {
                // null returns the key to the provider's own default.
                const injected = skills === null ? true : skillsOnOff(skills);
                if (injected === undefined) {
                  throw new Error(`ZCode option ${ZCODE_SKILLS_OPTION_KEY} takes true or false`);
                }
                if (injected !== state.skillsInjected) {
                  state.skillsInjected = injected;
                  log("skills injection switched", { sessionId: state.paseoSessionId, injected });
                  // The Skill tool ZCode withheld when the session opened stays withheld for good.
                  if (injected && state.skillsDeniedAtOpen) {
                    emitCommandNotice(
                      emit,
                      state,
                      "已开启「注入 Skills」，但这个会话是在关闭状态下打开的：重新打开会话后才生效",
                      "warning",
                    );
                  }
                }
              }
            } catch (error) {
              await refreshSession(state).catch((refreshError) => log("refresh after configure failed", String(refreshError)));
              emitSessionConfig(state, state.catalog ?? catalog);
              throw error;
            }
            emitSessionConfig(state, state.catalog ?? catalog);
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.permission": {
            const pending = permissions.get(input.permissionId);
            if (!pending) return;
            permissions.delete(input.permissionId);
            if (pending.logicalId && pendingPermissionIds.get(pending.logicalId) === input.permissionId) {
              pendingPermissionIds.delete(pending.logicalId);
            }
            if (pending.kind === "question") {
              if (input.response.behavior !== "allow") {
                client.replyServerRequest(pending.request.id, { action: "decline" });
              } else {
                const updated = input.response.updatedInput as Record<string, unknown> | undefined;
                const rawAnswers = updated && typeof updated.answers === "object" && !Array.isArray(updated.answers)
                  ? updated.answers as Record<string, unknown>
                  : {};
                const answers: Record<string, string> = {};
                for (const question of pending.questions ?? []) {
                  const header = typeof question.header === "string" ? question.header : "";
                  const text = typeof question.question === "string" && question.question
                    ? question.question
                    : header;
                  if (!text) continue;
                  const value = (header ? rawAnswers[header] : undefined) ?? rawAnswers[text];
                  const answer = Array.isArray(value)
                    ? value.filter((entry) => typeof entry === "string").join(", ")
                    : typeof value === "string" ? value.trim() : "";
                  if (answer) answers[text] = answer;
                }
                // The question form closes with this answer; the call's row is where it stays.
                const state = stateByPaseoId(input.sessionId);
                if (state && pending.toolCallId && Object.keys(answers).length) {
                  (state.questionAnswers ??= new Map()).set(pending.toolCallId, answers);
                }
                client.replyServerRequest(pending.request.id, {
                  action: "accept",
                  content: { answers },
                });
              }
            } else if (pending.kind === "user_input") {
              if (input.response.behavior === "allow") {
                const answer = input.response.selectedActionId ?? pending.answer ?? "approve";
                client.replyServerRequest(pending.request.id, { action: "accept", content: { answer } });
              } else {
                client.replyServerRequest(pending.request.id, { action: "decline" });
              }
            } else {
              client.replyServerRequest(
                pending.request.id,
                zcodePermissionReply(pending.request.params?.options, input.response),
              );
            }
            emit({ type: "session.permission_resolved", sessionId: input.sessionId, permissionId: input.permissionId });
            return;
          }
          case "session.close": {
            const mapped = zcodeIdFor.get(input.sessionId);
            const state = (mapped ? sessions.get(mapped) : undefined) ?? stateByPaseoId(input.sessionId);
            if (state && state.paseoSessionId !== input.sessionId) {
              // A newer Paseo session already owns this ZCode session. This
              // close is for a superseded provider session, so shutting down
              // the app-server session would break the live one.
              zcodeIdFor.delete(input.sessionId);
              emit({ type: "session.closed", sessionId: input.sessionId });
              emit({ type: "request.completed", requestId: input.requestId });
              return;
            }
            const zcodeSessionId = state?.zcodeSessionId ?? mapped ?? input.sessionId;
            if (state) {
              state.closed = true;
              state.ready = false;
              dropPendingResume(state);
              state.failoverStopped = undefined;
              closeSubagents(state);
            }
            options.skills?.unregisterSession(input.sessionId);
            await client.request("session/close", { sessionId: zcodeSessionId }).catch(() => undefined);
            // An open for a new Paseo session may have rebound the state while
            // the app-server was closing; never delete the new owner's state.
            if (!state || state.paseoSessionId === input.sessionId) {
              sessions.delete(zcodeSessionId);
              zcodeIdFor.delete(input.sessionId);
            }
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.archive":
          case "session.unarchive": {
            const persisted = input.persistence.data as { zcodeSessionId?: string } | undefined;
            const zcodeSessionId = persisted?.zcodeSessionId;
            if (!zcodeSessionId) throw new Error("ZCode session persistence is missing its session ID");
            const state = sessions.get(zcodeSessionId);
            if (state?.ready) {
              const snapshot = await refreshSession(state);
              if (snapshot.projection?.status === "running" || snapshot.session.status === "running") {
                throw new Error("Stop the active ZCode turn before archiving this session");
              }
            }
            await taskIndex.setArchived(zcodeSessionId, input.type === "session.archive");
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          default:
            return;
        }
      };

      return connection;
    },
  };
}
