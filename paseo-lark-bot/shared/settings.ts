import { defineSettings, settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped settings for the Feishu bot. Shared between the settings screen
 * (client) and the event wiring (server) — must not import from server/ or
 * client/. Every field has a default so the plugin loads with no
 * configuration; the event consumer only starts once a chat is bound.
 */

/**
 * `markdown` renders headings/lists/code blocks; `text` preserves literal
 * output; `post` keeps inline `<at user_id=...>` mentions intact so replies
 * can trigger other agents in the chat (agent-at-agent handoff).
 */
export const replyFormatSchema = z.enum(["markdown", "text", "post"]);
export type ReplyFormat = z.output<typeof replyFormatSchema>;

/**
 * Per-binding switch for the topic ledger. `auto` only makes sense for a
 * topic-style chat: every new topic root is recorded, while no agent runs
 * until someone @-mentions the bot.
 */
export const issueTrackingSchema = z.enum(["off", "auto"]);
export type IssueTracking = z.output<typeof issueTrackingSchema>;

/** Emoji reactions accepted as "the requester approves the fix". */
export const DEFAULT_ISSUE_REACTION_EMOJIS = [
  "OK",
  "THUMBSUP",
  "THANKS",
  "DONE",
  "YES",
  "Yes",
  "CheckMark",
  "JIAYI",
] as const;

/** Who may accept a 待验收 record via card or reaction. */
// Acceptors are configured per binding: the requester (optional) plus an
// explicit list of users, and optionally everyone in allowedUsers. The list
// of extra acceptors stays separate from allowedUsers, which gates who may
// trigger the bot.

/**
 * Who to @ after a turn finishes. Mentions are sent as a separate plain-text
 * message because Feishu only fires mention notifications for `text` messages
 * (not post/card), and doing so keeps the answer's markdown intact.
 */
export const mentionOnReplySchema = z.enum(["off", "sender", "topic", "both"]);
export type MentionOnReply = z.output<typeof mentionOnReplySchema>;

export const MENTION_ON_REPLY_OPTIONS: ReadonlyArray<{
  value: MentionOnReply;
  label: string;
  hint: string;
}> = [
  { value: "off", label: "不 @", hint: "完成后不发额外提醒。" },
  {
    value: "sender",
    label: "@ 触发者",
    hint: "在群里 @ 本次发消息的人；单聊不适用。",
  },
  {
    value: "topic",
    label: "@ 话题发起人",
    hint: "在群里 @ 这个话题根消息的发送者；话题发起人≠触发者时也只提醒发起人。",
  },
  {
    value: "both",
    label: "@ 两者",
    hint: "同时 @ 触发者和话题发起人；同一人只 @ 一次。",
  },
];

/**
 * Legacy v2 reply-style preset texts. Kept only for the settings migration:
 * bindings stored under version ≤ 2 fold their `replyStyle` choice into the
 * equivalent `replyInstruction` prompt text.
 */
const LEGACY_CONCISE_INSTRUCTION =
  "回答控制在 3-5 句：先给结论，再给关键下一步或注意事项。只保留必要的细节，不要复述分析过程；代码块、命令、文件路径和链接原样保留，不要省略。";
const LEGACY_PLAIN_INSTRUCTION =
  "面向非技术同事解释：先说结论，以及这对用户意味着什么、需要做什么。少用术语；必须使用术语时用一句话解释。代码块、命令、文件路径和链接原样保留。";

/**
 * Prompt text appended to the main turn's system prompt («### 回复要求»).
 * Empty (default) appends nothing — the model keeps its own answer style.
 * The rewrite pass also uses it as its default instruction (before the
 * built-in DEFAULT_REWRITE_INSTRUCTION fallback), so one prompt shapes both
 * turns unless `rewriteInstruction` / `rewriteIgnoreStyle` override it.
 */

/**
 * Optional post-processing pass: run one extra model turn over the final
 * answer and send the shorter rewrite. Off by default; `long` only rewrites
 * answers over REPLY_REWRITE_LONG_CHARS, `always` rewrites every answer.
 */
export const replyRewriteSchema = z.enum(["off", "long", "always"]);
export type ReplyRewrite = z.output<typeof replyRewriteSchema>;

export const REPLY_REWRITE_LONG_CHARS = 800;

export const REPLY_REWRITE_OPTIONS: ReadonlyArray<{
  value: ReplyRewrite;
  label: string;
  hint: string;
}> = [
  { value: "off", label: "关闭", hint: "直接发送原始回答，不额外调用模型。" },
  {
    value: "long",
    label: "仅长回复",
    hint: `超过 ${REPLY_REWRITE_LONG_CHARS} 字才改写；短回答原样发送。`,
  },
  {
    value: "always",
    label: "总是",
    hint: "每条最终回答都改写；多一次模型调用和等待。",
  },
];

/**
 * How a triggering message is acknowledged. Reaction and text are mutually
 * exclusive by design: the emoji already tells the room the bot is working,
 * so an extra text ack is duplicate noise. `reaction` removes the processing
 * emoji when the turn ends; `reaction-done` additionally swaps in DONE, which
 * some rooms find noisy. `off` keeps a quiet channel.
 */
export const ackModeSchema = z.enum(["reaction", "reaction-done", "text", "off"]);
export type AckMode = z.output<typeof ackModeSchema>;

export const ACK_MODE_OPTIONS: ReadonlyArray<{
  value: AckMode;
  label: string;
  hint: string;
}> = [
  {
    value: "reaction",
    label: "处理中表情",
    hint: "在被 @ 的消息上加「处理中」表情，完成后移除；不再加 DONE 表情。",
  },
  {
    value: "reaction-done",
    label: "处理中 + 完成表情",
    hint: "处理中加「处理中」表情，完成后换成 DONE；不额外发消息。",
  },
  {
    value: "text",
    label: "文字确认",
    hint: "额外回复一条「收到，正在处理」；话题里会多一条消息。",
  },
  {
    value: "off",
    label: "不发送",
    hint: "不加表情也不回复收到；处理完成后仍会回复结果。",
  },
];

/**
 * Reasoning effort asked of the local model, in the levels a Qwen-family
 * chat template knows how to scale. `medium` is left out on purpose: on
 * Qwen4-35B it judged no better than `low` and only took longer.
 */
export const localModelThinkingSchema = z.enum(["off", "low", "high"]);
export type LocalModelThinking = z.output<typeof localModelThinkingSchema>;

export const LOCAL_MODEL_THINKING_OPTIONS: ReadonlyArray<{
  value: LocalModelThinking;
  label: string;
  hint: string;
}> = [
  {
    value: "off",
    label: "不思考",
    hint: "直接出答案：跟踪判断约 1 秒，回复改写 2–3 秒。",
  },
  {
    value: "low",
    label: "低",
    hint: "判断更准（例如较少把抱怨机器人分错类的话登记成问题），但跟踪判断约 4 秒、回复改写慢 2 倍左右。",
  },
  {
    value: "high",
    label: "高",
    hint: "与「低」准确率接近，只是更慢：跟踪判断最长十几秒，回复改写慢 3–4 倍，长文近 20 秒。",
  },
];

export function localModelThinkingLabel(thinking: LocalModelThinking): string {
  return LOCAL_MODEL_THINKING_OPTIONS.find((option) => option.value === thinking)?.label ?? thinking;
}

/** Fallback rewrite instruction when the binding has no reply-style prompt. */
export const DEFAULT_REWRITE_INSTRUCTION =
  "把回答改写成 3-5 句：先给结论，再给关键下一步或注意事项；面向非技术同事，少用术语；代码块、命令、文件路径、链接和数字原样保留。";

/**
 * Rewrite instruction for bindings that set rewriteIgnoreStyle: compress the
 * length only. Unlike DEFAULT_REWRITE_INSTRUCTION it keeps the original tone
 * and terminology instead of simplifying for a general audience, so the
 * rewritten answer still reads like the main turn's answer.
 */
export const NEUTRAL_REWRITE_INSTRUCTION =
  "只压缩长度：在保留全部关键信息的前提下尽量缩短篇幅；保持原文的语气、术语深度和结构，不要简化概念，不要面向特定受众改写。";

/**
 * A Feishu user allowed to drive the bot in one chat. Only `openId` is used
 * for matching; `name` is a display convenience kept from the member picker.
 */
export const allowedUserSchema = z.object({
  openId: z.string().min(1),
  name: z.string().default(""),
});

export type AllowedUser = z.output<typeof allowedUserSchema>;

/**
 * Ledger statuses. Kept in the shared bundle so the settings UI can validate
 * per-action status guards without importing the server. `server/issues.ts`
 * re-exports the same tuple as its canonical `ISSUE_STATUSES`.
 */
export const ISSUE_STATUS_VALUES = [
  "待处理",
  "处理中",
  "待验收",
  "已修复",
  "已发布",
  "已关闭",
] as const;
export const issueStatusSchema = z.enum(ISSUE_STATUS_VALUES);
export type IssueStatusValue = z.output<typeof issueStatusSchema>;

/**
 * One configurable button rendered on an issue card. The plugin only renders
 * the button and turns a click into a normal topic turn; what the prompt
 * actually does (deploy, rollback, …) stays in the agent's own skill, so the
 * plugin never learns a team's release pipeline.
 */
export const issueActionSchema = z.object({
  /** Stable callback id; the prompt never travels in the card payload. */
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u),
  label: z.string().trim().min(1).max(30),
  /** Sent to the topic as the clicker's message, exactly like an @-mention. */
  prompt: z.string().trim().min(1).max(500),
  /**
   * Statuses the button may run from; the Base status is re-read on click.
   * 待验收 puts the button beside 验收通过, so a release can run before the
   * requester accepts (e.g. to verify in production). The card shown after
   * acceptance never carries buttons: an action of any other status only
   * reaches the chat through `/issue card`.
   */
  from: z.array(issueStatusSchema).min(1).default(["待验收", "已修复"]),
  /** Optional second-confirmation dialog text. */
  confirm: z.string().trim().max(200).default(""),
  /**
   * Who may click; empty falls back to the binding's `allowedUsers`. An empty
   * allowlist there means every member of the chat, same as normal turns.
   */
  allowed: z.array(allowedUserSchema).default([]),
  type: z.enum(["primary", "danger", "default"]).default("default"),
});

export type IssueAction = z.output<typeof issueActionSchema>;

/**
 * Parse the settings textarea. Returns `actions: []` for an empty box, and a
 * Chinese error for malformed JSON / schema / duplicate ids so the client can
 * show it without importing zod's error prose.
 */
export function parseIssueActionsJson(raw: string): {
  actions: IssueAction[];
  error: string | null;
} {
  const text = raw.trim();
  if (!text) return { actions: [], error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      actions: [],
      error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const result = z.array(issueActionSchema).max(5).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue && issue.path.length > 0 ? `（${issue.path.join(".")}）` : "";
    return {
      actions: [],
      error: `格式不正确${path}：${issue?.message ?? "未知错误"}`,
    };
  }
  const ids = new Set<string>();
  for (const action of result.data) {
    if (ids.has(action.id)) return { actions: [], error: `id「${action.id}」重复` };
    ids.add(action.id);
  }
  return { actions: result.data, error: null };
}

/**
 * dsh's permission presets. Kept here (rather than imported from paseo-dsh)
 * because this plugin runs standalone and the values are dsh-protocol level.
 * Empty `permission` keeps the historical danger-full-access default.
 */
export const DSH_PERMISSION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "read-only", label: "仅可查看" },
  { value: "workspace-write", label: "工作区内修改" },
  { value: "danger-full-access", label: "完全权限" },
];

export const DSH_DEFAULT_PERMISSION = "danger-full-access";

/** True for the bare dsh provider or `dsh/<model>`; custom ids stay untouched. */
export function isDshProvider(provider: string): boolean {
  return provider.split("/", 1)[0] === "dsh";
}

export const chatBindingSchema = z.object({
  /** Feishu chat_id (oc_…); group chats and p2p chats are keyed the same way. */
  chatId: z.string().min(1),
  /** Display name kept in sync from the chat list for the settings UI. */
  chatName: z.string().default(""),
  /** Paseo provider id, optionally `provider/model`. */
  provider: z.string().min(1),
  /** Model id; empty means the provider's default model. */
  model: z.string().default(""),
  /** Provider thinking option id; empty means the provider/model default. */
  thinkingOptionId: z.string().default(""),
  /**
   * Provider mode id for most providers (Claude/Codex/ZCode use modes for
   * approval behavior). For dsh this stores a permission preset such as
   * `workspace-write` and is applied as the dsh permission feature instead.
   * Empty keeps the plugin/provider default.
   */
  permission: z.string().default(""),
  /**
   * Who may @ the bot in this chat. Empty means everyone (default). Feishu
   * sender_id is an open_id, so entries are matched against `openId`.
   * This only gates triggering: messages from other members (including their
   * @-mentions) still contribute thread context.
   */
  allowedUsers: z.array(allowedUserSchema).default([]),
  /**
   * Working directory for the agent session; empty means the user's home
   * directory (resolved server-side — this shared bundle cannot import
   * node:os because the client loads it too).
   */
  cwd: z.string().default(""),
  /** Optional system prompt for this chat; replaces the plugin default when set. */
  systemPrompt: z.string().default(""),
  /**
   * Prompt appended to the effective system prompt as a «### 回复要求»
   * section; empty appends nothing. Replaces the v2 replyStyle preset +
   * replyStylePrompt pair with one plain prompt box.
   */
  replyInstruction: z.string().default(""),
  /** Optional AI rewrite of the final answer before sending it to Feishu. */
  replyRewrite: replyRewriteSchema.default("off"),
  /** Provider used only for the rewrite; empty follows the main binding. */
  rewriteProvider: z.string().default(""),
  /** Model used only for the rewrite; empty means that provider's default. */
  rewriteModel: z.string().default(""),
  /**
   * Run the rewrite on the local OpenAI-compatible model from the global
   * settings instead of a one-shot Paseo agent. When true it wins over
   * `rewriteProvider` / `rewriteModel`; the settings UI keeps the three
   * choices mutually exclusive.
   */
  rewriteLocal: z.boolean().default(false),
  /**
   * Rewrite without any style instruction: compress length only, keeping the
   * original tone and terminology (NEUTRAL_REWRITE_INSTRUCTION). When false
   * (default) the rewrite carries the binding's reply-style instruction,
   * falling back to DEFAULT_REWRITE_INSTRUCTION for the `default` style.
   */
  rewriteIgnoreStyle: z.boolean().default(false),
  /**
   * Dedicated rewrite instruction. When non-empty it wins over both the
   * reply-style instruction and rewriteIgnoreStyle, and it never reaches the
   * main turn's system prompt — the way to rewrite for a different audience
   * than the main answer without touching it.
   */
  rewriteInstruction: z.string().default(""),
  replyFormat: replyFormatSchema.default("markdown"),
  /** Who to @ in the group after the turn finishes. */
  mentionOnReply: mentionOnReplySchema.default("off"),
  /** Allow whitelisted members to use /agents and /delegate. */
  allowAgentDelegation: z.boolean().default(false),
  /** Capture every new topic in this chat into its issue Base. */
  issueTracking: issueTrackingSchema.default("off"),
  /** Run a one-shot model gate before recording a new topic. */
  issueAiClassify: z.boolean().default(true),
  /**
   * Only a change that already reached production may become 待验收
   * automatically. Gates completed-turn review and ambient comments;
   * test/staging releases keep 处理中.
   * The user does not need to advance acceptance status manually.
   */
  issueRequireRelease: z.boolean().default(true),
  /** Let the model advance 待处理/处理中 → 待验收 from comments and completed turns. */
  issueAiStatusReview: z.boolean().default(true),
  /**
   * Mirror each tracked topic's whole chat (member messages, the bot's
   * answers, cards) into the record's 聊天记录 column, rebuilt from Feishu
   * whenever the topic changes. Off by default: the ledger then keeps only
   * ledger metadata, never the chat itself. Base visibility is chat
   * visibility.
   */
  issueSyncChat: z.boolean().default(false),
  /** Provider for the issue AI passes; empty follows the main binding. */
  issueAiProvider: z.string().default(""),
  /** Model for the issue AI passes; empty means that provider's default. */
  issueAiModel: z.string().default(""),
  /**
   * Run the issue AI passes (topic classification, consultation review,
   * acceptance review) on the local OpenAI-compatible model from the global
   * settings instead of one-shot Paseo agents. When true it wins over the
   * other `issueAi*` fields; the settings UI keeps the choices mutually
   * exclusive.
   */
  issueAiLocal: z.boolean().default(false),
  /**
   * Reasoning effort for the issue AI passes. Empty follows the binding's
   * main agent (dsh falls back to `max` when that is unset too).
   */
  issueAiThinkingOptionId: z.string().default(""),
  /**
   * Permission for the issue AI passes: a dsh permission preset or another
   * provider's mode id. Empty follows the binding's main agent (dsh falls
   * back to full access when that is unset too).
   */
  issueAiPermission: z.string().default(""),
  /**
   * The one ledger this chat may use. Empty means "not configured"; the
   * plugin can create one with the bot identity and store the coordinates in
   * plugin-data. Several chats may point at the same token/table.
   */
  issueBaseToken: z.string().default(""),
  issueTableId: z.string().default(""),
  issueBaseUrl: z.string().default(""),
  /** Whether OK-like reactions on bot messages count as acceptance. */
  issueReactionAccept: z.boolean().default(true),
  /** Emoji ids accepted; empty disables reaction acceptance. */
  issueReactionEmojis: z.array(z.string()).default([...DEFAULT_ISSUE_REACTION_EMOJIS]),
  /** Whether the topic root sender may accept. */
  issueAcceptRequester: z.boolean().default(true),
  /** Additional people allowed to accept; names are display-only. */
  issueAcceptUsers: z.array(allowedUserSchema).default([]),
  /**
   * Members of `allowedUsers` may accept or reject on the card (and by
   * reaction) as well. An empty `allowedUsers` means every member of the
   * chat, same as a normal turn.
   */
  issueAcceptAllowedUsers: z.boolean().default(true),
  /**
   * Extra buttons on the issue cards: on the acceptance card for the actions
   * whose `from` covers 待验收, and on the card `/issue card` re-sends for
   * any other status. Each one is just a trusted prompt injected into the
   * topic; no deploy logic lives here.
   */
  issueActions: z.array(issueActionSchema).max(5).default([]),
});

export type ChatBinding = z.output<typeof chatBindingSchema>;

export const botValuesSchema = z.object({
  /**
   * Feishu app credentials. When both are set the plugin validates them
   * against the tenant_access_token endpoint and writes them into lark-cli
   * (non-interactive config init). Empty values keep lark-cli's existing
   * keychain configuration. Stored in plain text by design for local-only use:
   * the user explicitly does not want encryption here. Changing only the
   * secret for the same App ID is detected and written as well.
   */
  appId: z.string().default(""),
  appSecret: z.string().default(""),
  /**
   * Whether the plugin should listen for Feishu events. Turning this off is
   * the "unbind" switch: consumers stop, but the app, lark-cli config, and
   * chat bindings stay in place and can be re-enabled.
   */
  enabled: z.boolean().default(true),
  /** Explicit lark-cli binary path; empty means auto-discovery. */
  larkCliPath: z.string().default(""),
  /** Reply inside the source message's thread instead of the main stream. */
  replyInThread: z.boolean().default(true),
  /**
   * Split replies longer than this many characters into several thread
   * replies (code-fence aware) instead of clipping them.
   */
  maxReplyChars: z.number().int().min(200).max(30_000).default(4000),
  /** Hard cap on split parts per reply; the remainder is clipped. */
  maxReplyChunks: z.number().int().min(1).max(10).default(4),
  /** Reply with a hint when an unconfigured chat @-mentions the bot. */
  notifyUnmatched: z.boolean().default(false),
  /**
   * Single visible receipt style for a triggering message: an OnIt reaction
   * (optionally followed by DONE), an explicit "received, working on it" text
   * reply, or nothing. The two visible styles are mutually exclusive so a
   * reaction never comes with a duplicate text ack.
   */
  ackMode: ackModeSchema.default("reaction"),
  /**
   * Keep one live progress card per topic while a turn runs: elapsed time,
   * queue depth, current tool and the latest output line. Requires the
   * app to be able to send interactive cards; card updates never push a
   * notification, so the final reply (or the optional DONE reaction) marks
   * completion.
   */
  progressCard: z.boolean().default(true),
  /** Split long replies into thread parts. */
  replySplit: z.boolean().default(true),
  /** Append model/tokens/duration to each answer. */
  replyFooter: z.boolean().default(false),
  /**
   * Accept files the agent drops into the plugin's outbox (or presents in the
   * Paseo timeline) and post them back to the topic. Off means the helper
   * exists but its requests are discarded and present results are ignored.
   */
  attachmentSend: z.boolean().default(true),
  /** Largest outbound attachment accepted, in MiB (inbound files cap at 20MB). */
  attachmentMaxMb: z.number().int().min(1).max(200).default(50),
  /**
   * Per-sender inbound turn budget per hour. 0 disables the limit. Commands
   * and messages from other senders do not consume another user's budget.
   */
  rateLimitPerHour: z.number().int().min(0).max(500).default(20),
  /**
   * Allow a topic owner to open time-boxed guest access in that topic
   * (`/collab open`). Off by default: guest turns run in a separate session
   * with the provider's read-only mode, but sharing the agent with teammates
   * is still an explicit per-host decision.
   */
  collabEnabled: z.boolean().default(false),
  /**
   * Strict per-chat isolation: give each chat binding its own workspace
   * (named after the chat) even when several chats share a cwd. By default
   * one "飞书任务" workspace is created per working directory and reused by
   * every chat pointing at that directory.
   */
  workspacePerBinding: z.boolean().default(false),
  /**
   * Wall-clock threshold before the watchdog probes a long-running turn.
   * Elapsed time alone never rebuilds a session: the probe checks whether the
   * agent is still running. Default 2 hours; implementation + deployment
   * turns routinely take longer than the old 30 minutes.
   */
  stuckTurnMinutes: z.number().int().min(5).max(720).default(120),
  /**
   * Name a topic session with a one-shot AI turn when the topic has no words
   * of its own (an @ that is only an image). Every other session is titled
   * with the topic's own text, whatever this says. On failure or timeout the
   * session is called 「新话题」.
   */
  aiTitle: z.boolean().default(true),
  /**
   * Archive a topic's agent in Paseo once nobody has written to the topic for
   * this many hours, so finished topics do not pile up in the agent list. The
   * mapping stays: the next message in the topic lifts the archive and resumes
   * the same session. 0 keeps every agent where it is.
   */
  autoArchiveHours: z.number().int().min(0).max(720).default(24),
  /**
   * Post permission requests to the chat. Off by default: requests are
   * resolved in the Paseo client, and the finished answer still returns to
   * the thread, so the extra notice is noise for most workflows.
   */
  notifyPermission: z.boolean().default(false),
  /**
   * Post dsh's ask_user_question as an interactive card in the topic and
   * accept the answer there. Requires the Feishu app's card.action.trigger
   * callback event. On by default because a pending question blocks the turn;
   * without the card the user has to answer in the Paseo client.
   */
  questionCards: z.boolean().default(true),
  /** Create a chat's ledger automatically when tracking is on but unset. */
  issueAutoCreate: z.boolean().default(true),
  /** Display name for a bot-created ledger. */
  issueBaseName: z.string().default("问题跟踪"),
  /**
   * Host switch for the local model. Off by default because most machines
   * run none: while it is off no「本地模型」choice is offered, and a pass
   * that had selected the local model runs on its Paseo provider again. The
   * per-chat choices are kept, so turning the switch back on restores them.
   */
  localModelEnabled: z.boolean().default(false),
  /**
   * Local OpenAI-compatible endpoint for the chat features that opt into the
   * local model (the reply rewrite and the tracking AI judgments). The
   * defaults match a plain llama-server / Splash setup on the host. An empty
   * base URL makes every local pass fail, and each falls back as it would on
   * an unreachable endpoint.
   */
  localModelBaseUrl: z.string().default("http://127.0.0.1:8080/v1"),
  /** Bearer key for the local endpoint; empty sends no Authorization header. */
  localModelApiKey: z.string().default("ldc"),
  /** Model id sent as `model` in the request. */
  localModelId: z.string().default("qwen4"),
  /**
   * Reasoning effort asked of the local model on every local pass (the reply
   * rewrite and the tracking AI judgments). Off by default: it keeps a
   * rewrite at a couple of seconds, and the judgments were measured accurate
   * enough without it. Thinking buys back some misjudgments on meta talk
   * about the bot, at several times the latency.
   */
  localModelThinking: localModelThinkingSchema.default("off"),
  chats: z.array(chatBindingSchema).default([]),
});

export type BotValues = z.output<typeof botValuesSchema>;

export const DEFAULT_BOT_VALUES: BotValues = botValuesSchema.parse({});

/**
 * Whether a chat's pass really runs on the local model. The host switch
 * gates every per-chat choice: a chat that selected the local model keeps
 * that choice while the switch is off, but runs on its Paseo provider again
 * until the switch is turned back on.
 */
export function usesLocalRewrite(
  values: Pick<BotValues, "localModelEnabled">,
  chat: Pick<ChatBinding, "rewriteLocal">,
): boolean {
  return values.localModelEnabled && chat.rewriteLocal;
}

/** See `usesLocalRewrite`; same gate for the tracking AI judgments. */
export function usesLocalIssueAi(
  values: Pick<BotValues, "localModelEnabled">,
  chat: Pick<ChatBinding, "issueAiLocal">,
): boolean {
  return values.localModelEnabled && chat.issueAiLocal;
}

export const larkBotSettings = defineSettings({
  id: "lark_bot",
  scope: "host",
  version: 4,
  schema: botValuesSchema,
  /**
   * v1 had independent `ackReaction` / `ackOnReceive` flags, so both could be
   * on at once. Collapse them into one mode; when both were enabled the emoji
   * wins, because the duplicate text ack was the reason for this change.
   *
   * v2 replaced the replyStyle preset enum + replyStylePrompt pair with a
   * single `replyInstruction` prompt box: `custom` keeps its prompt text,
   * `concise`/`plain` fold into their preset texts, `default` becomes empty.
   *
   * v4 added the host switch for the local model, after the per-chat choices
   * had shipped without one. A chat that had already picked the local model
   * was using it, so the switch turns on for exactly those settings — unless
   * the address had been cleared, which was v3's way of switching it off.
   * Everyone else starts with it off.
   */
  migrate: (values, fromVersion) => {
    if (!values || typeof values !== "object") return values;
    let next = values as Record<string, unknown>;
    if (fromVersion === 1) {
      const { ackReaction, ackOnReceive, ...rest } = next;
      const reaction = ackReaction !== false;
      const text = ackOnReceive === true;
      next = { ...rest, ackMode: text && !reaction ? "text" : reaction ? "reaction" : "off" };
    }
    if (fromVersion <= 2) {
      const chats = Array.isArray(next.chats) ? next.chats : [];
      next = {
        ...next,
        chats: chats.map((chat) => {
          if (!chat || typeof chat !== "object") return chat;
          const { replyStyle, replyStylePrompt, ...rest } = chat as Record<string, unknown>;
          const instruction =
            replyStyle === "custom"
              ? String(replyStylePrompt ?? "").trim()
              : replyStyle === "concise"
                ? LEGACY_CONCISE_INSTRUCTION
                : replyStyle === "plain"
                  ? LEGACY_PLAIN_INSTRUCTION
                  : "";
          return { ...rest, replyInstruction: instruction };
        }),
      };
    }
    if (fromVersion <= 3) {
      // v3 had no switch: the local model was off exactly when its address
      // was cleared, so that setup stays off.
      const chats = Array.isArray(next.chats) ? next.chats : [];
      const pickedLocal =
        next.localModelBaseUrl !== "" &&
        chats.some(
          (chat) =>
            chat &&
            typeof chat === "object" &&
            ((chat as { rewriteLocal?: unknown }).rewriteLocal === true ||
              (chat as { issueAiLocal?: unknown }).issueAiLocal === true),
        );
      next = { ...next, localModelEnabled: pickedLocal };
    }
    return next;
  },
});

/** read/write contracts handled host-side once registerSettings ran. */
export const larkBotSettingsRpc = settingsRpc(larkBotSettings.id);
