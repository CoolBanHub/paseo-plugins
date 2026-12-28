// What the bot center shows of the settings and the changes it makes to them.
// Nothing here draws and nothing here talks to the server, so the tests
// import it directly.
import type {
  LarkBotIssueBase,
  LarkBotProviderInfo,
  LarkBotStatus,
  LarkBotUnmatchedChat,
} from "../shared/contracts.ts";
import { botValuesSchema, chatBindingSchema, type BotValues, type ChatBinding, type IssueAction } from "../shared/settings.ts";

/** What an action on the settings came to; a failure carries the reason to show. */
export type Outcome = { ok: true } | { ok: false; error: string };

/** A change to the settings as the page shows them; it resolves once its save has run. */
export type Change = (build: (latest: BotValues) => BotValues, said?: string) => Promise<Outcome>;

/** What a page is given of the settings: what to show, the way to change it, and the latest between renders. */
export interface PageSettings {
  values: BotValues;
  commit: Change;
  current(): BotValues | null;
}

/** One option of a choice. */
export interface Choice {
  value: string;
  label: string;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The x where a chip was laid out, from its onLayout event. React Native
 * recycles the event object: `nativeEvent` can be null by the time a state
 * updater reads the event it was made from. Read the number at the event, and
 * treat an event without a layout (a view already gone) as no measurement.
 */
export function layoutX(event: { nativeEvent?: { layout?: { x?: number } } | null } | null | undefined): number | null {
  const x = event?.nativeEvent?.layout?.x;
  return typeof x === "number" ? x : null;
}

/** Saves sent one at a time, in the order they were made. */
export interface SaveQueue {
  /**
   * Sends `save` once the ones added before it have come back. It is not
   * sent when the one just before it failed: the page has gone back to the
   * server's copy by then, so it no longer describes a change.
   */
  add(save: () => Promise<Outcome>): Promise<Outcome>;
  /**
   * For a failure that has been dealt with — said, and the page put back.
   * What is added from then on is a new attempt, not something that was
   * waiting behind the failure.
   */
  startOver(): void;
}

/**
 * Saves go out one at a time, each with what the one before it came back
 * with. A failure ends the line of saves waiting behind it, and `startOver`
 * is what opens the next one: without it every later save on the page would
 * be taken for one of those and never sent.
 */
export function createSaveQueue(): SaveQueue {
  let tail: Promise<Outcome | null> = Promise.resolve(null);
  const startOver = (): void => {
    tail = Promise.resolve(null);
  };
  return {
    add(save) {
      const run = tail.then(async (previous): Promise<Outcome> => {
        if (previous && !previous.ok) return { ok: false, error: "前一次保存没有成功，这次的改动没有发出" };
        try {
          return await save();
        } catch (error) {
          // Nothing put the page back for this one, but the next save must still go out.
          startOver();
          return { ok: false, error: errorMessage(error) };
        }
      });
      tail = run;
      return run;
    },
    startOver,
  };
}

/** The settings as the server holds them, with every default filled in. */
export function readValues(raw: unknown): { values: BotValues } | { error: string } {
  const parsed = botValuesSchema.safeParse(raw ?? {});
  return parsed.success
    ? { values: parsed.data }
    : { error: `已保存的设置无效：${parsed.error.issues[0]?.message ?? ""}` };
}

// Bindings

/** A binding as 「添加会话」 creates it: every choice at its default, answered by `provider`. */
export function newBinding(chatId: string, chatName: string, provider: string): ChatBinding {
  // The schema's defaults are the one place the defaults of a binding live.
  return chatBindingSchema.parse({ chatId, chatName, provider });
}

export function findBinding(values: BotValues, chatId: string): ChatBinding | undefined {
  return values.chats.find((chat) => chat.chatId === chatId);
}

/** `values` with one binding changed. A binding that is not there leaves `values` as it is. */
export function withBinding(
  values: BotValues,
  chatId: string,
  change: Partial<ChatBinding> | ((chat: ChatBinding) => Partial<ChatBinding>),
): BotValues {
  let found = false;
  const chats = values.chats.map((chat) => {
    if (chat.chatId !== chatId) return chat;
    found = true;
    return { ...chat, ...(typeof change === "function" ? change(chat) : change) };
  });
  return found ? { ...values, chats } : values;
}

export function withBindingAdded(values: BotValues, binding: ChatBinding): BotValues {
  return findBinding(values, binding.chatId) ? values : { ...values, chats: [...values.chats, binding] };
}

export function withoutBinding(values: BotValues, chatId: string): BotValues {
  return findBinding(values, chatId)
    ? { ...values, chats: values.chats.filter((chat) => chat.chatId !== chatId) }
    : values;
}

/** A record without one key: the same record when the key was never there. */
export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * The chat 「移除会话」 asks about: the one the page has now, for as long as
 * it has it — renamed elsewhere, that is the one to name — and, while the
 * page shows it as already taken away because its removal is being saved,
 * the one the dialog was opened with. On the page's values alone the dialog
 * would go away with that optimistic update and come back new, without a
 * word of how the save came out, once the page rereads.
 */
export function chatToAsk(values: BotValues, opened: ChatBinding): ChatBinding {
  return findBinding(values, opened.chatId) ?? opened;
}

/**
 * What 「移除会话」 says for the chat at hand, on top of what is true of
 * every chat: what this one still has going on that taking it away neither
 * stops nor erases. Nothing is said before the status was read — nothing is
 * known then, and nothing is guessed.
 */
export function removalNotes(status: Pick<LarkBotStatus, "sessions" | "cron"> | null, chatId: string): string[] {
  if (!status) return [];
  const notes: string[] = [];
  const running = status.sessions.filter((session) => session.chatId === chatId && session.busy).length;
  if (running > 0) {
    notes.push(`这个会话还有 ${running} 个话题在处理中，移除不会打断它们，结果仍会回复到话题里。`);
  }
  const scheduled = status.cron.filter((job) => job.chatId === chatId).length;
  if (scheduled > 0) {
    notes.push(`它的 ${scheduled} 个定时任务会留着，但移除后到点不再执行；重新添加这个会话后恢复。`);
  }
  return notes;
}

/**
 * Adds to a binding's list of people, each once. Names already on the list
 * are kept: the catalog only knows a name after 「读取群成员」.
 */
export function withUserAdded(
  values: BotValues,
  chatId: string,
  list: "allowedUsers" | "issueAcceptUsers",
  users: readonly { openId: string; name?: string }[],
): BotValues {
  return withBinding(values, chatId, (chat) => {
    const current = chat[list];
    const missing = users.filter((user) => !current.some((entry) => entry.openId === user.openId));
    return missing.length ? { [list]: [...current, ...missing.map((user) => ({ openId: user.openId, name: user.name ?? "" }))] } : {};
  });
}

export function withUserRemoved(values: BotValues, chatId: string, list: "allowedUsers" | "issueAcceptUsers", openId: string): BotValues {
  return withBinding(values, chatId, (chat) => ({ [list]: chat[list].filter((entry) => entry.openId !== openId) }));
}

/**
 * The open_ids typed into a 「添加成员」 box, several at a time: split on
 * commas and whitespace. `problem` names the first one that is not an open_id.
 */
export function readOpenIds(text: string): { openIds: string[] } | { problem: string } {
  const tokens = text.split(/[\s,，;；]+/u).map((token) => token.trim()).filter(Boolean);
  const invalid = tokens.find((token) => !token.startsWith("ou_"));
  if (invalid) return { problem: `open_id 应以 ou_ 开头：${invalid}` };
  return { openIds: [...new Set(tokens)] };
}

/** A name for each open_id, from every list on the page and from the chat's member catalog. */
export function knownNames(
  values: BotValues,
  catalog: readonly { openId: string; name: string }[] | undefined,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const chat of values.chats) {
    for (const user of [...chat.allowedUsers, ...chat.issueAcceptUsers]) {
      if (user.name) names.set(user.openId, user.name);
    }
  }
  for (const member of catalog ?? []) {
    if (member.name) names.set(member.openId, member.name);
  }
  return names;
}

/** Trims what a save sends, so cosmetic edits are not writes, and drops entries that carry nothing. */
export function normalize(values: BotValues): BotValues {
  const people = (users: { openId: string; name: string }[]) =>
    users
      .map((user) => ({ openId: user.openId.trim(), name: user.name.trim() }))
      .filter((user, index, all) => user.openId.length > 0 && all.findIndex((entry) => entry.openId === user.openId) === index);
  return {
    ...values,
    appId: values.appId.trim(),
    appSecret: values.appSecret.trim(),
    larkCliPath: values.larkCliPath.trim(),
    issueBaseName: values.issueBaseName.trim(),
    localModelBaseUrl: values.localModelBaseUrl.trim(),
    localModelApiKey: values.localModelApiKey.trim(),
    localModelId: values.localModelId.trim(),
    chats: values.chats.map((chat) => ({
      ...chat,
      chatName: chat.chatName.trim(),
      provider: chat.provider.trim(),
      model: chat.model.trim(),
      thinkingOptionId: chat.thinkingOptionId.trim(),
      permission: chat.permission.trim(),
      allowedUsers: people(chat.allowedUsers),
      cwd: chat.cwd.trim(),
      systemPrompt: chat.systemPrompt.trim(),
      replyInstruction: chat.replyInstruction.trim(),
      rewriteProvider: chat.rewriteProvider.trim(),
      rewriteModel: chat.rewriteModel.trim(),
      rewriteInstruction: chat.rewriteInstruction.trim(),
      issueAiProvider: chat.issueAiProvider.trim(),
      issueAiModel: chat.issueAiModel.trim(),
      issueAiThinkingOptionId: chat.issueAiThinkingOptionId.trim(),
      issueAiPermission: chat.issueAiPermission.trim(),
      issueBaseToken: chat.issueBaseToken.trim(),
      issueTableId: chat.issueTableId.trim(),
      issueBaseUrl: chat.issueBaseUrl.trim(),
      issueReactionEmojis: [...new Set(chat.issueReactionEmojis.map((emoji) => emoji.trim()).filter(Boolean))],
      issueAcceptUsers: people(chat.issueAcceptUsers),
    })),
  };
}

// Providers and models

/** Provider ids can be `provider/model`; the picker lists the bare id. */
export function findProvider(providers: readonly LarkBotProviderInfo[], providerId: string): LarkBotProviderInfo | undefined {
  const base = providerId.split("/", 1)[0] ?? providerId;
  return providers.find((candidate) => candidate.id === base) ?? providers.find((candidate) => candidate.id === providerId);
}

/** The model a binding runs on: the one it picked, else the provider's default. */
export function findModel(provider: LarkBotProviderInfo | undefined, modelId: string) {
  if (!provider) return undefined;
  if (modelId) {
    const selected = provider.models.find((model) => model.id === modelId);
    if (selected) return selected;
  }
  return provider.models.find((model) => model.isDefault) ?? provider.models[0] ?? undefined;
}

export function permissionLabel(provider: LarkBotProviderInfo | undefined, value: string): string {
  if (!value) return "默认";
  return provider?.permissionOptions.find((option) => option.value === value)?.label ?? value;
}

/** The models a binding can pick from: 「默认」 names the provider's default model, the rest follow. */
export function modelChoices(provider: LarkBotProviderInfo | undefined): Choice[] {
  const fallback = findModel(provider, "");
  return [
    { value: "", label: fallback ? `默认（${fallback.label}）` : "默认" },
    ...(provider?.models ?? []).map((model) => ({ value: model.id, label: model.label })),
  ];
}

/** How a model pick reads on a folded row: 「默认（…）」 for the empty pick, the model's label, or that it is gone. */
export function modelSummary(provider: LarkBotProviderInfo | undefined, model: string): string {
  if (!model) return modelChoices(provider)[0].label;
  return provider?.models.find((entry) => entry.id === model)?.label ?? `${model}（不在列表里）`;
}

/** What a page says of who answers a chat. */
export interface BindingFacts {
  /** The provider as a person reads it; its label, or the bare id when Paseo no longer lists it. */
  provider: string;
  /** The model as a person reads it, e.g. 「默认（Opus 5.5）」. */
  model: string;
  /** Why the chat would not be answered as it is set up; null when it would be. */
  problem: string | null;
  /** The same in a few words, for the row's tag. */
  short: string | null;
}

export function bindingFacts(
  binding: Pick<ChatBinding, "provider" | "model">,
  providers: readonly LarkBotProviderInfo[],
): BindingFacts {
  if (!binding.provider) {
    return {
      provider: "未选择 Provider",
      model: "",
      problem: "还没有选 Provider，这个会话里的 @ 不会被处理",
      short: "未选 Provider",
    };
  }
  const provider = findProvider(providers, binding.provider);
  if (!provider) {
    return {
      provider: binding.provider,
      model: binding.model || "默认模型",
      problem: `Paseo 里已经没有「${binding.provider}」这个 Provider，换一个`,
      short: "Provider 不可用",
    };
  }
  const picked = binding.model ? provider.models.find((model) => model.id === binding.model) : undefined;
  if (binding.model && !picked) {
    return {
      provider: provider.label,
      model: `${binding.model}（不在列表里）`,
      problem: `「${provider.label}」已经不提供模型 ${binding.model}，换一个`,
      short: "模型不可用",
    };
  }
  const model = picked ?? findModel(provider, "");
  return {
    provider: provider.label,
    model: picked?.label ?? (model ? `默认（${model.label}）` : "默认模型"),
    problem: null,
    short: null,
  };
}

// Chats the bot is in but no binding covers

export interface AddableChat {
  chatId: string;
  label: string;
  /** A line under the label: who is on the other side of a direct chat. */
  note?: string;
  /** The name a binding starts with; empty for a direct chat. */
  chatName: string;
}

/** The chats 「添加会话」 offers: the groups the bot is in, then the direct chats and groups it has already seen a message in. */
export function addableChats(
  values: BotValues,
  catalog: readonly { chatId: string; name: string }[],
  unmatched: readonly LarkBotUnmatchedChat[],
): AddableChat[] {
  const bound = new Set(values.chats.map((chat) => chat.chatId));
  return [
    ...catalog
      .filter((chat) => !bound.has(chat.chatId))
      .map((chat) => ({ chatId: chat.chatId, label: chat.name || chat.chatId, chatName: chat.name })),
    ...unmatched
      .filter((chat) => !bound.has(chat.chatId))
      .map((chat) => {
        const peerName = chat.peerName?.trim() ?? "";
        const department = chat.peerDepartment?.trim() ?? "";
        const tenant = chat.peerOrganization?.trim() ?? "";
        // Department paths often start with the tenant name; don't repeat it.
        const organization =
          department && tenant && !department.includes(tenant) ? `${department} · ${tenant}` : department || tenant;
        return {
          chatId: chat.chatId,
          label: chat.chatType === "p2p" ? (peerName ? `单聊 · ${peerName}` : `单聊 ${chat.chatId}`) : `会话 ${chat.chatId}`,
          note: [organization || (chat.peerOpenId ? `open_id ${chat.peerOpenId}` : ""), "最近有人给机器人发过消息"]
            .filter(Boolean)
            .join(" · "),
          chatName: peerName,
        };
      }),
  ];
}

// Status

export type Tone = "neutral" | "success" | "warning" | "danger";

const CONSUMER_LABELS: Record<string, { text: string; tone: Tone }> = {
  stopped: { text: "未运行 · 没有绑定", tone: "neutral" },
  starting: { text: "连接中…", tone: "warning" },
  ready: { text: "监听中", tone: "success" },
  retrying: { text: "重试中", tone: "danger" },
};

const CARD_CONSUMER_LABELS: Record<string, { text: string; tone: Tone }> = {
  stopped: { text: "未运行", tone: "neutral" },
  starting: { text: "连接中…", tone: "warning" },
  ready: { text: "监听中", tone: "success" },
  retrying: { text: "重试中", tone: "danger" },
};

/** What the event listener is doing, as a word and a tone. */
export function consumerLabel(status: Pick<LarkBotStatus, "enabled" | "consumerState">): { text: string; tone: Tone } {
  if (!status.enabled) return { text: "已停止 · 未启用", tone: "neutral" };
  return CONSUMER_LABELS[status.consumerState] ?? { text: status.consumerState, tone: "neutral" };
}

export function cardConsumerLabel(state: string): { text: string; tone: Tone } {
  return CARD_CONSUMER_LABELS[state] ?? { text: state, tone: "neutral" };
}

/** Where the app in use came from, as the credentials page says it. */
export function appSource(
  status: Pick<LarkBotStatus, "currentAppId"> | null,
  values: Pick<BotValues, "appId" | "appSecret">,
): string {
  if (!status?.currentAppId) return values.appId.trim() ? "已填写，尚未生效" : "未配置";
  return values.appId.trim() === status.currentAppId ? "插件保存的凭证" : "lark-cli 当前应用";
}

/** The line under the list's title: how much the bot has going on. */
export function workload(status: LarkBotStatus | null, values: Pick<BotValues, "chats">): string {
  const parts = [`${values.chats.length} 个会话`];
  if (status) {
    const running = status.sessions.filter((session) => session.busy).length;
    if (running) parts.push(`${running} 个话题处理中`);
    if (status.pendingQuestions > 0) parts.push(`${status.pendingQuestions} 个问题待回答`);
  }
  return parts.join(" · ");
}

// Topic sessions

/** One row of 「话题会话」, as the status carries it. */
export type TopicSession = LarkBotStatus["sessions"][number];

/** Rows shown before 「显示全部」; the rest wait behind it. */
export const TOPIC_ROWS = 20;

/** A guest collaboration session rides under the topic's key with this suffix. */
const GUEST_SUFFIX = "::guest";

/** True for the read-only session a `/collab open` guest gets in a topic. */
export function isGuestSession(topicKey: string): boolean {
  return topicKey.endsWith(GUEST_SUFFIX);
}

/** The first characters of an agent id, the short form Paseo's own lists show. */
export function shortAgentId(agentId: string | null): string {
  return agentId ? agentId.slice(0, 8) : "";
}

/** What a topic is called on its row: the agent's title in Paseo, else the tail of its topic id. */
export function sessionTitle(session: Pick<TopicSession, "title" | "topicKey">): string {
  const title = session.title?.trim();
  if (title) return title;
  const root = isGuestSession(session.topicKey) ? session.topicKey.slice(0, -GUEST_SUFFIX.length) : session.topicKey;
  return `话题 …${root.slice(-12)}`;
}

/** How long ago something happened, in the words the page uses. */
export function timeAgo(at: number, now = Date.now()): string {
  if (!at) return "还没用过";
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days} 天前` : new Date(at).toLocaleDateString();
}

/** The tag on a topic's row: what its agent is doing, or that Paseo has it archived. */
export function sessionState(session: Pick<TopicSession, "archived" | "busy">): { text: string; tone: Tone } {
  if (session.busy) return { text: "处理中", tone: "warning" };
  if (session.archived) return { text: "已归档", tone: "neutral" };
  return { text: "空闲", tone: "neutral" };
}

// Issue tracking

/** Columns the plugin creates itself on first use; no need to add them by hand. */
const SELF_CREATED_FIELDS = ["聊天记录"];

export function issueMissingFieldHint(missing: readonly string[]): string {
  const manual = missing.filter((name) => !SELF_CREATED_FIELDS.includes(name));
  return [
    manual.length > 0 ? `表里缺少字段：${manual.join("、")}。到 Base 里补齐，或清除配置后重建。` : "",
    missing.some((name) => SELF_CREATED_FIELDS.includes(name)) ? "「聊天记录」列会在首次同步聊天时自动补建。" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** How a chat's ledger stands, from what the plugin last checked and what is saved. */
export function ledgerState(binding: Pick<ChatBinding, "issueBaseToken">, base: LarkBotIssueBase | undefined): { text: string; tone: Tone } {
  if (base?.state === "ready") return { text: "已就绪", tone: "success" };
  if (base?.state === "creating") return { text: "创建中…", tone: "warning" };
  if (base?.state === "error") return { text: "需要处理", tone: "danger" };
  return binding.issueBaseToken.trim() ? { text: "未验证", tone: "warning" } : { text: "未配置", tone: "neutral" };
}

/** Who accepts when the extra acceptor list is empty. */
export function defaultAcceptors(chat: Pick<ChatBinding, "issueAcceptRequester" | "issueAcceptAllowedUsers">): string {
  const groups = [chat.issueAcceptRequester ? "提出人" : null, chat.issueAcceptAllowedUsers ? "允许 @ 的成员" : null].filter(
    (group): group is string => group !== null,
  );
  return groups.length > 0 ? `额外验收人留空时由${groups.join("和")}验收。` : "额外验收人留空时没有人能验收，只能到 Base 里手动改状态。";
}

/** Pretty-print configured actions; an empty list shows the placeholder. */
export function formatIssueActions(actions: IssueAction[]): string {
  return actions.length > 0 ? JSON.stringify(actions, null, 2) : "";
}

// Local model

/** Identifies the endpoint values a 「测试连接」 result was produced for. */
export function localModelSignature(baseUrl: string, apiKey: string, modelId: string): string {
  return JSON.stringify([baseUrl.trim(), apiKey.trim(), modelId.trim()]);
}
