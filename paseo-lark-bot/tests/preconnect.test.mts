import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPreconnectNotifier, PRECONNECT_NOTICE } from "../server/preconnect.ts";
import type { LarkMessageEvent } from "../server/lark-events.ts";
import { DEFAULT_BOT_VALUES, type BotValues, type ChatBinding } from "../shared/settings.ts";

const BOT = "ou_bot";

const binding: ChatBinding = {
  chatId: "oc_group",
  chatName: "测试群",
  provider: "dsh",
  model: "",
  thinkingOptionId: "",
  permission: "",
  allowedUsers: [],
  cwd: "/tmp/project",
  systemPrompt: "",
  replyInstruction: "",
  replyRewrite: "off",
  rewriteProvider: "",
  rewriteModel: "",
  rewriteLocal: false,
  replyFormat: "markdown",
  mentionOnReply: "off",
  allowAgentDelegation: false,
  issueTracking: "off",
  issueAiClassify: true,
  issueAiStatusReview: true,
  issueRequireRelease: true,
  issueAiProvider: "",
  issueAiModel: "",
  issueAiLocal: false,
  issueAiThinkingOptionId: "",
  issueAiPermission: "",
  issueBaseToken: "",
  issueTableId: "",
  issueBaseUrl: "",
  issueReactionAccept: true,
  issueReactionEmojis: ["OK"],
  issueAcceptRequester: true,
  issueAcceptUsers: [],
  issueAcceptAllowedUsers: true,
  issueActions: [],
  issueSyncChat: false,
  rewriteIgnoreStyle: false,
  rewriteInstruction: "",
};

/** Settings whose bindings are exactly `chats` (the test group by default). */
const values = (chats: ChatBinding[] = [binding]): BotValues => ({ ...DEFAULT_BOT_VALUES, chats });

const mention = (overrides: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  chat_id: "oc_group",
  chat_type: "group",
  content: "@_user_1 修一下登录",
  message_id: "om_1",
  message_type: "text",
  sender_id: "ou_user",
  sender_type: "user",
  mentions: [{ id: BOT, key: "@_user_1", name: "测试机器人" }],
  ...overrides,
});

function harness(
  options: {
    identity?: { openId: string | null; appId: string | null };
    failFirstReply?: boolean;
  } = {},
) {
  const replies: { chatId: string; messageId: string; text: string }[] = [];
  const logs: string[] = [];
  let attempts = 0;
  const notifier = createPreconnectNotifier({
    reply: async (chatId, messageId, text) => {
      attempts += 1;
      if (options.failFirstReply && attempts === 1) throw new Error("飞书限流");
      replies.push({ chatId, messageId, text });
    },
    identity: async () => options.identity ?? { openId: BOT, appId: "cli_app" },
    log: (message) => logs.push(message),
  });
  return { notifier, replies, logs };
}

describe("preconnect notifier", () => {
  it("answers a trigger once per chat while the plugin is not connected", async () => {
    const h = harness();
    const other: ChatBinding = { ...binding, chatId: "oc_other" };
    await h.notifier.announce(mention(), values());
    await h.notifier.announce(mention({ message_id: "om_2" }), values());
    await h.notifier.announce(
      mention({
        chat_id: "oc_other",
        message_id: "om_3",
        mentions: [{ id: "cli_app", key: "@_user_1", name: "测试机器人" }],
      }),
      values([binding, other]),
    );
    assert.deepEqual(h.replies, [
      { chatId: "oc_group", messageId: "om_1", text: PRECONNECT_NOTICE },
      { chatId: "oc_other", messageId: "om_3", text: PRECONNECT_NOTICE },
    ]);
    assert.deepEqual(h.logs, []);
  });

  it("announces a p2p message in a bound chat", async () => {
    const h = harness();
    await h.notifier.announce(
      mention({ chat_id: "oc_p2p", chat_type: "p2p", mentions: [] }),
      values([{ ...binding, chatId: "oc_p2p" }]),
    );
    assert.equal(h.replies.length, 1);
    assert.equal(h.replies[0].chatId, "oc_p2p");
  });

  it("stays silent for messages that would not start a turn or a command", async () => {
    // An unbound chat is never buffered, so it gets no explanation either.
    const unbound = harness();
    await unbound.notifier.announce(mention({ chat_id: "oc_unknown" }), values());
    // Context without an @ needs no dispatcher.
    const context = harness();
    await context.notifier.announce(mention({ mentions: [], content: "随便聊聊" }), values());
    // A sender outside the allowlist gets the dispatcher's own refusal later.
    const restricted = harness();
    await restricted.notifier.announce(
      mention({ sender_id: "ou_stranger" }),
      values([{ ...binding, allowedUsers: [{ openId: "ou_user", name: "张三" }] }]),
    );
    // A non-text message never runs a turn.
    const file = harness();
    await file.notifier.announce(mention({ message_type: "file", mentions: [] }), values());
    // Without either bot id a group @ cannot be verified.
    const blind = harness({ identity: { openId: null, appId: null } });
    await blind.notifier.announce(mention(), values());
    for (const h of [unbound, context, restricted, file, blind]) assert.deepEqual(h.replies, []);
  });

  it("answers another bot's @ too: with no allowlist it also starts a turn", async () => {
    const h = harness();
    await h.notifier.announce(mention({ sender_id: "ou_peer", sender_type: "bot" }), values());
    assert.equal(h.replies.length, 1);
    // Under an allowlist that omits it, its @ is silently dropped later.
    const restricted = harness();
    await restricted.notifier.announce(
      mention({ sender_id: "ou_peer", sender_type: "bot" }),
      values([{ ...binding, allowedUsers: [{ openId: "ou_user", name: "张三" }] }]),
    );
    assert.deepEqual(restricted.replies, []);
  });

  it("matches the bot by app id when only that is known", async () => {
    const h = harness({ identity: { openId: null, appId: "cli_app" } });
    await h.notifier.announce(
      mention({ mentions: [{ id: "cli_app", key: "@_user_1", name: "测试机器人" }] }),
      values(),
    );
    assert.equal(h.replies.length, 1);
  });

  it("sends one notice at a time so a burst cannot answer twice", async () => {
    const order: string[] = [];
    const notifier = createPreconnectNotifier({
      reply: async (_chatId, messageId) => {
        order.push(`start ${messageId}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`end ${messageId}`);
      },
      identity: async () => ({ openId: BOT, appId: null }),
    });
    await Promise.all([
      notifier.announce(mention({ message_id: "om_a" }), values()),
      notifier.announce(mention({ message_id: "om_b" }), values()),
      notifier.announce(mention({ message_id: "om_c" }), values()),
    ]);
    // The later @s only run once the first notice is out, and find the chat told.
    assert.deepEqual(order, ["start om_a", "end om_a"]);
  });

  it("tries again on the next trigger when the reply fails", async () => {
    const h = harness({ failFirstReply: true });
    await h.notifier.announce(mention(), values());
    assert.deepEqual(h.replies, []);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /发送重载提示失败：飞书限流/);
    await h.notifier.announce(mention({ message_id: "om_2" }), values());
    assert.deepEqual(h.replies, [{ chatId: "oc_group", messageId: "om_2", text: PRECONNECT_NOTICE }]);
  });

  it("treats the bot as unidentified when its identity cannot be read", async () => {
    const logs: string[] = [];
    let replies = 0;
    const notifier = createPreconnectNotifier({
      reply: async () => {
        replies += 1;
      },
      identity: async () => {
        throw new Error("lark-cli 不可用");
      },
      log: (message) => logs.push(message),
    });
    await notifier.announce(mention(), values());
    assert.equal(replies, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /读取机器人身份失败：lark-cli 不可用/);
  });
});
