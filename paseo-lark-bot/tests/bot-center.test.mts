import assert from "node:assert/strict";
import { test } from "node:test";
import type { LarkBotProviderInfo, LarkBotStatus } from "../shared/contracts.ts";
import { DEFAULT_ISSUE_REACTION_EMOJIS, botValuesSchema, chatBindingSchema, type ChatBinding } from "../shared/settings.ts";
import {
  addableChats,
  appSource,
  bindingFacts,
  chatToAsk,
  consumerLabel,
  createSaveQueue,
  defaultAcceptors,
  findBinding,
  findModel,
  findProvider,
  isGuestSession,
  issueMissingFieldHint,
  knownNames,
  layoutX,
  ledgerState,
  modelChoices,
  modelSummary,
  newBinding,
  normalize,
  permissionLabel,
  readOpenIds,
  readValues,
  removalNotes,
  sessionState,
  sessionTitle,
  shortAgentId,
  timeAgo,
  workload,
  withBinding,
  withBindingAdded,
  withUserAdded,
  withUserRemoved,
  withoutBinding,
  withoutKey,
} from "../client/store.ts";

// What the bot center's pages show of the settings, and the changes they
// make to them. The page saves as it goes and has no 「保存」 to catch a bad
// value, so a change that would be refused by the server has to be impossible
// to make here.

const provider: LarkBotProviderInfo = {
  id: "claude",
  label: "Claude",
  models: [
    {
      id: "opus",
      label: "Opus 5.5",
      isDefault: true,
      thinkingOptions: [
        { id: "low", label: "低" },
        { id: "high", label: "高" },
      ],
      defaultThinkingOptionId: null,
    },
    { id: "sonnet", label: "Sonnet 5", isDefault: false, thinkingOptions: [], defaultThinkingOptionId: null },
  ],
  modes: [
    { id: "default", label: "默认", description: null },
    { id: "plan", label: "计划", description: null },
  ],
  permissionKind: "mode",
  permissionOptions: [
    { value: "default", label: "默认" },
    { value: "plan", label: "计划" },
  ],
  defaultPermission: "default",
};

const status = (change: Partial<LarkBotStatus> = {}): LarkBotStatus => ({
  consumerState: "ready",
  lastError: null,
  cardConsumerState: "ready",
  cardLastError: null,
  cliPath: "/usr/local/bin/lark-cli",
  currentAppId: "cli_app",
  enabled: true,
  botOpenId: "ou_bot",
  sessions: [],
  sessionTotal: 0,
  cron: [],
  pendingQuestions: 0,
  ...change,
});

test("a new binding is one the server accepts, answered by the provider it was given", () => {
  const binding = newBinding("oc_design", "设计评审", "claude");
  assert.equal(binding.provider, "claude");
  assert.equal(binding.chatId, "oc_design");
  assert.equal(binding.chatName, "设计评审");
  // The defaults are the schema's, not a list kept beside it: what the page makes is what the server fills in.
  assert.deepEqual(binding, botValuesSchema.parse({ chats: [{ chatId: "oc_design", chatName: "设计评审", provider: "claude" }] }).chats[0]);
  assert.deepEqual(Object.keys(binding).sort(), Object.keys(chatBindingSchema.shape).sort());
});

test("the server refuses a binding without a provider, so adding one needs a provider to give it", () => {
  const without = { ...newBinding("oc_design", "设计评审", "claude"), provider: "" };
  assert.equal(botValuesSchema.safeParse({ chats: [without] }).success, false);
});

test("a binding is changed by what is given for it, or by a function of what it is", () => {
  const values = botValuesSchema.parse({ chats: [newBinding("oc_a", "甲", "claude"), newBinding("oc_b", "乙", "claude")] });
  const patched = withBinding(withBinding(values, "oc_b", { cwd: " ~/x " }), "oc_a", (chat) => ({ model: chat.chatId === "oc_a" ? "opus" : "" }));
  assert.equal(patched.chats[1].cwd, " ~/x ");
  assert.equal(patched.chats[0].model, "opus");
  // The binding not named is left as it was, and so is the object itself when there is no such binding.
  assert.equal(patched.chats[1].model, "");
  assert.equal(withBinding(values, "oc_none", { cwd: "x" }), values);
});

test("a binding is added once and taken away for good", () => {
  const first = newBinding("oc_a", "甲", "claude");
  const values = withBindingAdded(botValuesSchema.parse({}), first);
  assert.equal(values.chats.length, 1);
  assert.equal(withBindingAdded(values, newBinding("oc_a", "甲", "claude")), values);
  const second = withBindingAdded(values, newBinding("oc_b", "乙", "claude"));
  assert.deepEqual(second.chats.map((chat) => chat.chatId), ["oc_a", "oc_b"]);
  const removed = withoutBinding(second, "oc_a");
  assert.deepEqual(removed.chats.map((chat) => chat.chatId), ["oc_b"]);
  assert.equal(withoutBinding(removed, "oc_a"), removed);
  assert.equal(findBinding(removed, "oc_a"), undefined);
  assert.equal(findBinding(removed, "oc_b")?.chatName, "乙");
});

test("what the page kept for a chat goes with it, and the record given is left as it was", () => {
  const kept = { oc_a: 1, oc_b: 2 };
  assert.deepEqual(withoutKey(kept, "oc_a"), { oc_b: 2 });
  assert.deepEqual(kept, { oc_a: 1, oc_b: 2 });
  // A chat the page kept nothing for leaves the record itself, not a copy.
  assert.equal(withoutKey(kept, "oc_none"), kept);
});

test("the chat the dialog asks about is the page's, or the one it was opened with while the page shows it as gone", () => {
  const opened = newBinding("oc_a", "甲", "claude");
  const renamed = withBindingAdded(botValuesSchema.parse({}), { ...opened, chatName: "甲（新）" });
  // Renamed elsewhere since: the dialog asks about the chat as it is now.
  assert.equal(chatToAsk(renamed, opened)?.chatName, "甲（新）");
  // The page shows it as already taken away while its removal is being saved: the dialog keeps the chat it was opened with.
  const saving = withoutBinding(renamed, "oc_a");
  assert.equal(chatToAsk(saving, opened), opened);
});

test("taking a chat away says what it still has going on, and nothing before the status was read", () => {
  const session = (chatId: string, topicKey: string, busy: boolean) => ({
    chatId,
    chatName: "",
    topicKey,
    title: null,
    agentId: null,
    busy,
    queued: 0,
    lastActivityAt: 0,
    archived: false,
  });
  const job = (id: string, chatId: string) => ({
    id,
    chatId,
    expression: "0 6 * * *",
    prompt: "总结",
    enabled: true,
    nextRunAt: null,
    lastRunAt: null,
    lastError: null,
  });
  // Nothing to add for a chat with nothing going on, and nothing known before the status was read.
  assert.deepEqual(removalNotes(status(), "oc_a"), []);
  assert.deepEqual(removalNotes(null, "oc_a"), []);
  assert.deepEqual(
    removalNotes(
      status({
        sessions: [session("oc_a", "t1", true), session("oc_a", "t2", false), session("oc_b", "t3", true)],
        cron: [job("j1", "oc_a"), job("j2", "oc_b")],
      }),
      "oc_a",
    ),
    [
      "这个会话还有 1 个话题在处理中，移除不会打断它们，结果仍会回复到话题里。",
      "它的 1 个定时任务会留着，但移除后到点不再执行；重新添加这个会话后恢复。",
    ],
  );
  // An idle topic is not one in progress, and another chat's are not this chat's.
  assert.deepEqual(removalNotes(status({ sessions: [session("oc_a", "t2", false), session("oc_b", "t3", true)] }), "oc_a"), []);
  assert.deepEqual(removalNotes(status({ cron: [job("j2", "oc_b")] }), "oc_a"), []);
  assert.deepEqual(
    removalNotes(status({ sessions: [session("oc_a", "t1", true), session("oc_a", "t4", true)] }), "oc_a"),
    ["这个会话还有 2 个话题在处理中，移除不会打断它们，结果仍会回复到话题里。"],
  );
});

test("people go onto a list once, and a name already known there is kept", () => {
  const values = withUserAdded(
    botValuesSchema.parse({}),
    "oc_x",
    "allowedUsers",
    [
      { openId: "ou_1", name: "张敏" },
      { openId: "ou_2" },
    ],
  );
  // That chat is not bound, so nothing changed.
  assert.equal(values.chats.length, 0);
  const bound = withBindingAdded(values, newBinding("oc_x", "甲", "claude"));
  const added = withUserAdded(withUserAdded(bound, "oc_x", "allowedUsers", [{ openId: "ou_1", name: "张敏" }]), "oc_x", "allowedUsers", [
    { openId: "ou_1", name: "" },
    { openId: "ou_2" },
  ]);
  assert.deepEqual(added.chats[0].allowedUsers, [
    { openId: "ou_1", name: "张敏" },
    { openId: "ou_2", name: "" },
  ]);
  // The other list is its own.
  assert.deepEqual(added.chats[0].issueAcceptUsers, []);
  const removed = withUserRemoved(added, "oc_x", "allowedUsers", "ou_1");
  assert.deepEqual(removed.chats[0].allowedUsers, [{ openId: "ou_2", name: "" }]);
});

test("open_ids are read out of a box whatever separates them, and one that is not an open_id is named", () => {
  assert.deepEqual(readOpenIds(" ou_a, ou_b，ou_c；ou_a\nou_d "), { openIds: ["ou_a", "ou_b", "ou_c", "ou_d"] });
  assert.deepEqual(readOpenIds("   "), { openIds: [] });
  assert.deepEqual(readOpenIds("ou_a on_123"), { problem: "open_id 应以 ou_ 开头：on_123" });
});

test("a name is found for an open_id from any list on the page or from the chat's members", () => {
  const values = withUserAdded(
    withBindingAdded(botValuesSchema.parse({}), newBinding("oc_a", "甲", "claude")),
    "oc_a",
    "issueAcceptUsers",
    [{ openId: "ou_1", name: "李伟" }],
  );
  const names = knownNames(values, [{ openId: "ou_2", name: "王芳" }]);
  assert.equal(names.get("ou_1"), "李伟");
  assert.equal(names.get("ou_2"), "王芳");
  assert.equal(names.has("ou_9"), false);
});

test("what a save sends is trimmed and carries nothing empty or twice", () => {
  const binding: ChatBinding = {
    ...newBinding(" oc_a ", " 甲 ", " claude "),
    allowedUsers: [
      { openId: " ou_1 ", name: " 张敏 " },
      { openId: "ou_1", name: "张敏" },
      { openId: " ", name: "空的" },
    ],
    issueAcceptUsers: [{ openId: "ou_9", name: "" }],
    issueReactionEmojis: [" OK ", "OK", "", "DONE"],
    replyInstruction: "  简短  ",
    issueBaseToken: " bascn123 ",
  };
  const sent = normalize(botValuesSchema.parse({ appId: " cli_x ", chats: [binding] }));
  assert.equal(sent.appId, "cli_x");
  const chat = sent.chats[0];
  assert.equal(chat.chatId, " oc_a ", "the id is the server's key and is not touched");
  assert.equal(chat.provider, "claude");
  assert.equal(chat.chatName, "甲");
  assert.deepEqual(chat.allowedUsers, [{ openId: "ou_1", name: "张敏" }]);
  assert.deepEqual(chat.issueAcceptUsers, [{ openId: "ou_9", name: "" }]);
  assert.deepEqual(chat.issueReactionEmojis, ["OK", "DONE"]);
  assert.equal(chat.replyInstruction, "简短");
  assert.equal(chat.issueBaseToken, "bascn123");
});

test("a provider is found by its id or by the model-qualified id a binding stores", () => {
  assert.equal(findProvider([provider], "claude")?.label, "Claude");
  assert.equal(findProvider([provider], "claude/opus")?.id, "claude");
  assert.equal(findProvider([provider], "dsh"), undefined);
});

test("the model a binding runs on is its own pick, else the provider's default", () => {
  assert.equal(findModel(provider, "sonnet")?.id, "sonnet");
  assert.equal(findModel(provider, "")?.id, "opus");
  // A pick the provider no longer has is the default, not a model that is not there.
  assert.equal(findModel(provider, "gone")?.id, "opus");
  assert.equal(findModel(undefined, "opus"), undefined);
  assert.equal(permissionLabel(provider, "plan"), "计划");
  assert.equal(permissionLabel(provider, ""), "默认");
  assert.equal(permissionLabel(provider, "mode-x"), "mode-x");
});

test("the model list leads with the provider's default and names it", () => {
  assert.deepEqual(modelChoices(provider), [
    { value: "", label: "默认（Opus 5.5）" },
    { value: "opus", label: "Opus 5.5" },
    { value: "sonnet", label: "Sonnet 5" },
  ]);
  assert.deepEqual(modelChoices(undefined), [{ value: "", label: "默认" }]);
  assert.equal(modelSummary(provider, ""), "默认（Opus 5.5）");
  assert.equal(modelSummary(provider, "sonnet"), "Sonnet 5");
  // 「默认」 is the first option, not a value missing from the list.
  assert.equal(modelSummary(provider, "gone"), "gone（不在列表里）");
});

test("a chat without a usable provider or model is said to need attention", () => {
  assert.deepEqual(bindingFacts({ provider: "", model: "" }, [provider]), {
    provider: "未选择 Provider",
    model: "",
    problem: "还没有选 Provider，这个会话里的 @ 不会被处理",
    short: "未选 Provider",
  });
  const gone = bindingFacts({ provider: "zcode", model: "glm" }, [provider]);
  assert.equal(gone.provider, "zcode");
  assert.equal(gone.short, "Provider 不可用");
  const lostModel = bindingFacts({ provider: "claude", model: "haiku" }, [provider]);
  assert.equal(lostModel.provider, "Claude");
  assert.equal(lostModel.model, "haiku（不在列表里）");
  assert.equal(lostModel.short, "模型不可用");
  const fine = bindingFacts({ provider: "claude/opus", model: "" }, [provider]);
  assert.equal(fine.provider, "Claude");
  assert.equal(fine.model, "默认（Opus 5.5）");
  assert.equal(fine.problem, null);
  assert.equal(bindingFacts({ provider: "claude", model: "sonnet" }, [provider]).model, "Sonnet 5");
});

test("the add dialog offers the chats no binding covers, and says who a direct chat is with", () => {
  const values = botValuesSchema.parse({ chats: [newBinding("oc_bound", "已绑定", "claude")] });
  const offered = addableChats(
    values,
    [
      { chatId: "oc_bound", name: "已绑定" },
      { chatId: "oc_group", name: "" },
    ],
    [
      { chatId: "oc_bound", chatType: "p2p", lastSeenAt: 1, peerName: "已绑定" },
      { chatId: "oc_p2p", chatType: "p2p", lastSeenAt: 2, peerName: "王芳", peerDepartment: "研发部", peerOrganization: "某某公司" },
      { chatId: "oc_p2p_id", chatType: "p2p", lastSeenAt: 3, peerOpenId: "ou_123" },
      { chatId: "oc_room", chatType: "topic_group", lastSeenAt: 4 },
    ],
  );
  assert.deepEqual(
    offered.map((chat) => [chat.chatId, chat.label, chat.note, chat.chatName]),
    [
      ["oc_group", "oc_group", undefined, ""],
      ["oc_p2p", "单聊 · 王芳", "研发部 · 某某公司 · 最近有人给机器人发过消息", "王芳"],
      ["oc_p2p_id", "单聊 oc_p2p_id", "open_id ou_123 · 最近有人给机器人发过消息", ""],
      ["oc_room", "会话 oc_room", "最近有人给机器人发过消息", ""],
    ],
  );
  // A tenant that starts the department path is not said twice.
  const repeated = addableChats(values, [], [
    { chatId: "oc_p2p", chatType: "p2p", lastSeenAt: 2, peerName: "王芳", peerDepartment: "某某公司研发部", peerOrganization: "某某公司" },
  ]);
  assert.equal(repeated[0].note, "某某公司研发部 · 最近有人给机器人发过消息");
});

test("what the listener is doing is a word and a tone, and stopped covers every state", () => {
  assert.deepEqual(consumerLabel(status()), { text: "监听中", tone: "success" });
  assert.deepEqual(consumerLabel(status({ consumerState: "starting" })), { text: "连接中…", tone: "warning" });
  assert.deepEqual(consumerLabel(status({ consumerState: "retrying" })), { text: "重试中", tone: "danger" });
  assert.deepEqual(consumerLabel(status({ consumerState: "stopped" })), { text: "未运行 · 没有绑定", tone: "neutral" });
  assert.deepEqual(consumerLabel(status({ enabled: false, consumerState: "ready" })), { text: "已停止 · 未启用", tone: "neutral" });
  assert.deepEqual(consumerLabel(status({ consumerState: "elsewhere" as LarkBotStatus["consumerState"] })), { text: "elsewhere", tone: "neutral" });
});

test("the line under the title counts what the bot has going on", () => {
  const values = botValuesSchema.parse({ chats: [newBinding("oc_a", "甲", "claude"), newBinding("oc_b", "乙", "claude")] });
  assert.equal(workload(null, values), "2 个会话");
  assert.equal(workload(status(), values), "2 个会话");
  assert.equal(
    workload(
      status({
        pendingQuestions: 3,
        sessions: [
          {
            chatId: "oc_a", chatName: "", topicKey: "t1", title: null, agentId: null, busy: true, queued: 1,
            lastActivityAt: 0, archived: false,
          },
          {
            chatId: "oc_b", chatName: "", topicKey: "t2", title: null, agentId: "a", busy: false, queued: 0,
            lastActivityAt: 0, archived: false,
          },
          {
            chatId: "oc_b", chatName: "", topicKey: "t3", title: null, agentId: "b", busy: true, queued: 0,
            lastActivityAt: 0, archived: false,
          },
        ],
      }),
      values,
    ),
    "2 个会话 · 2 个话题处理中 · 3 个问题待回答",
  );
});

test("a topic row is named by its agent's title, else by the tail of its topic id", () => {
  assert.equal(sessionTitle({ title: "排查登录异常", topicKey: "om_1" }), "排查登录异常");
  assert.equal(sessionTitle({ title: "  ", topicKey: "om_x100b7dd5745ba4acddad9baae4a4638" }), "话题 …d9baae4a4638");
  // A guest session's key is the topic's key with a suffix of its own; the topic is what is named.
  assert.equal(sessionTitle({ title: null, topicKey: "om_abcdef::guest" }), "话题 …om_abcdef");
  assert.equal(isGuestSession("om_abcdef::guest"), true);
  assert.equal(isGuestSession("om_abcdef"), false);
});

test("how long ago something happened, as the page says it", () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  assert.equal(timeAgo(0, now), "还没用过");
  assert.equal(timeAgo(now - 20_000, now), "刚刚");
  // A clock a little behind is not "in the future".
  assert.equal(timeAgo(now + 30_000, now), "刚刚");
  assert.equal(timeAgo(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(timeAgo(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(timeAgo(now - 2 * 86_400_000, now), "2 天前");
  assert.equal(timeAgo(now - 30 * 86_400_000, now), new Date(now - 30 * 86_400_000).toLocaleDateString());
});

test("what a topic's agent is doing, or that Paseo has it archived", () => {
  assert.deepEqual(sessionState({ busy: true, archived: false }), { text: "处理中", tone: "warning" });
  assert.deepEqual(sessionState({ busy: false, archived: true }), { text: "已归档", tone: "neutral" });
  assert.deepEqual(sessionState({ busy: false, archived: false }), { text: "空闲", tone: "neutral" });
});

test("an agent is named by the short form of its id, the one Paseo's own lists show", () => {
  assert.equal(shortAgentId("45e40894-aaaa-bbbb-cccc-dddddddddddd"), "45e40894");
  assert.equal(shortAgentId(null), "");
});

test("where the app in use came from", () => {
  assert.equal(appSource(status({ currentAppId: "cli_app" }), { appId: "", appSecret: "" }), "lark-cli 当前应用");
  assert.equal(appSource(status({ currentAppId: "cli_app" }), { appId: "cli_app", appSecret: "s" }), "插件保存的凭证");
  assert.equal(appSource(status({ currentAppId: "cli_other" }), { appId: "cli_app", appSecret: "s" }), "lark-cli 当前应用");
  assert.equal(appSource(status({ currentAppId: null }), { appId: "cli_app", appSecret: "s" }), "已填写，尚未生效");
  assert.equal(appSource(status({ currentAppId: null }), { appId: "", appSecret: "" }), "未配置");
});

test("how a chat's ledger stands", () => {
  const none = { issueBaseToken: "" };
  const linked = { issueBaseToken: "bascn1" };
  assert.deepEqual(ledgerState(none, undefined), { text: "未配置", tone: "neutral" });
  assert.deepEqual(ledgerState(linked, undefined), { text: "未验证", tone: "warning" });
  assert.deepEqual(ledgerState(none, { state: "ready", baseUrl: null, baseToken: "bascn1", tableId: "tbl1", error: null, missingFields: [] }), { text: "已就绪", tone: "success" });
  assert.deepEqual(ledgerState(none, { state: "creating", baseUrl: null, baseToken: null, tableId: null, error: null, missingFields: [] }), { text: "创建中…", tone: "warning" });
  assert.deepEqual(ledgerState(none, { state: "error", baseUrl: null, baseToken: null, tableId: null, error: "坏了", missingFields: [] }), { text: "需要处理", tone: "danger" });
});

test("what is missing from a table is said once, and the column the plugin makes itself is told apart", () => {
  assert.equal(issueMissingFieldHint([]), "");
  assert.equal(issueMissingFieldHint(["负责人"]), "表里缺少字段：负责人。到 Base 里补齐，或清除配置后重建。");
  assert.equal(issueMissingFieldHint(["聊天记录"]), "「聊天记录」列会在首次同步聊天时自动补建。");
  assert.equal(
    issueMissingFieldHint(["负责人", "聊天记录"]),
    "表里缺少字段：负责人。到 Base 里补齐，或清除配置后重建。 「聊天记录」列会在首次同步聊天时自动补建。",
  );
});

test("who accepts when the list of extra acceptors is empty", () => {
  assert.equal(defaultAcceptors({ issueAcceptRequester: true, issueAcceptAllowedUsers: true }), "额外验收人留空时由提出人和允许 @ 的成员验收。");
  assert.equal(defaultAcceptors({ issueAcceptRequester: false, issueAcceptAllowedUsers: true }), "额外验收人留空时由允许 @ 的成员验收。");
  assert.equal(
    defaultAcceptors({ issueAcceptRequester: false, issueAcceptAllowedUsers: false }),
    "额外验收人留空时没有人能验收，只能到 Base 里手动改状态。",
  );
});

test("settings that do not read as the schema say so instead of coming back half-made", () => {
  const whole = readValues({});
  assert.equal("values" in whole && whole.values.maxReplyChars, 4000);
  const broken = readValues({ maxReplyChars: 1 });
  assert.equal("values" in broken, false);
  assert.match(("error" in broken ? broken.error : ""), /已保存的设置无效/);
});

test("a binding keeps the schema's list of emojis it accepts by default", () => {
  assert.deepEqual(newBinding("oc_a", "甲", "claude").issueReactionEmojis, [...DEFAULT_ISSUE_REACTION_EMOJIS]);
});

test("saves go out one at a time, in the order they were made", async () => {
  const queue = createSaveQueue();
  const seen: string[] = [];
  let answer: () => void = () => {};
  const first = queue.add(async () => {
    seen.push("first out");
    await new Promise<void>((resolve) => {
      answer = resolve;
    });
    seen.push("first back");
    return { ok: true };
  });
  const second = queue.add(async () => {
    seen.push("second out");
    return { ok: true };
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // The second waits for the first to come back.
  assert.deepEqual(seen, ["first out"]);
  answer();
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }]);
  assert.deepEqual(seen, ["first out", "first back", "second out"]);
});

test("a save waiting behind one that fails is not sent, and says so", async () => {
  const queue = createSaveQueue();
  const sent: string[] = [];
  let answer: () => void = () => {};
  const failed = queue.add(async () => {
    await new Promise<void>((resolve) => {
      answer = resolve;
    });
    return { ok: false, error: "设置已被其他端修改，已重新加载，请再次操作" };
  });
  // Made while the first was out: by the time it could go, the page shows the server's copy again.
  const waiting = queue.add(async () => {
    sent.push("waiting");
    return { ok: true };
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer();
  assert.equal((await failed).ok, false);
  assert.deepEqual(await waiting, { ok: false, error: "前一次保存没有成功，这次的改动没有发出" });
  assert.deepEqual(sent, []);
});

test("a failure ends the saves behind it until it has been dealt with; then the next one goes out", async () => {
  const queue = createSaveQueue();
  await queue.add(async () => ({ ok: false, error: "保存失败" }));
  // Still the same failure: nothing goes out behind it.
  assert.equal((await queue.add(async () => ({ ok: true }))).ok, false);
  // Said, and the page put back on the server's copy.
  queue.startOver();
  assert.deepEqual(await queue.add(async () => ({ ok: true })), { ok: true });
});

test("a save that throws does not keep the next one from going out", async () => {
  const queue = createSaveQueue();
  assert.deepEqual(await queue.add(async () => { throw new Error("boom"); }), { ok: false, error: "boom" });
  assert.deepEqual(await queue.add(async () => ({ ok: true })), { ok: true });
});

test("a chip's layout position is read from the event itself, not from the event object after React Native recycles it", () => {
  assert.equal(layoutX({ nativeEvent: { layout: { x: 42 } } }), 42);
  assert.equal(layoutX({ nativeEvent: { layout: { x: 0 } } }), 0);
  // A state updater runs after the handler; by then the event carries no layout.
  assert.equal(layoutX({ nativeEvent: null }), null);
  assert.equal(layoutX(null), null);
});
