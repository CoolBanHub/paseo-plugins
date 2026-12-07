import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ISSUE_REACTION_EMOJIS,
  LOCAL_MODEL_THINKING_OPTIONS,
  botValuesSchema,
  isDshProvider,
  larkBotSettings,
  localModelThinkingLabel,
  parseIssueActionsJson,
  usesLocalIssueAi,
  usesLocalRewrite,
  type BotValues,
} from "../shared/settings.ts";

describe("chat binding schema", () => {
  it("fills the new model/thinking/permission/allowlist fields for old settings", () => {
    const parsed = botValuesSchema.parse({
      chats: [{ chatId: "oc_group", provider: "dsh" }],
    });
    const binding = parsed.chats[0];
    assert.ok(binding);
    assert.equal(binding.model, "");
    assert.equal(binding.thinkingOptionId, "");
    assert.equal(binding.permission, "");
    assert.deepEqual(binding.allowedUsers, []);
    // Existing cwd/system-prompt/reply-format defaults are unchanged.
    assert.equal(binding.cwd, "");
    assert.equal(binding.systemPrompt, "");
    assert.equal(binding.replyInstruction, "");
    assert.equal(parsed.collabEnabled, false);
    assert.equal(binding.replyRewrite, "off");
    assert.equal(binding.rewriteProvider, "");
    assert.equal(binding.rewriteModel, "");
    assert.equal(binding.rewriteLocal, false);
    assert.equal(binding.rewriteIgnoreStyle, false);
    assert.equal(binding.rewriteInstruction, "");
    assert.equal(binding.allowAgentDelegation, false);
    assert.equal(binding.replyFormat, "markdown");
    assert.equal(binding.issueAiClassify, true);
    assert.equal(binding.issueAiStatusReview, true);
    assert.equal(binding.issueAiProvider, "");
    assert.equal(binding.issueAiModel, "");
    assert.equal(binding.issueAiLocal, false);
    assert.equal(binding.issueAiThinkingOptionId, "");
    assert.equal(binding.issueAiPermission, "");
    assert.equal(binding.issueReactionAccept, true);
    assert.deepEqual(binding.issueReactionEmojis, [...DEFAULT_ISSUE_REACTION_EMOJIS]);
    assert.equal(binding.issueAcceptRequester, true);
    assert.deepEqual(binding.issueAcceptUsers, []);
    assert.deepEqual(binding.issueActions, []);
  });

  it("accepts explicit AI rewrite modes and an independent model", () => {
    const parse = (value: string) =>
      botValuesSchema.parse({ chats: [{ chatId: "oc_group", provider: "dsh", replyRewrite: value }] }).chats[0]
        .replyRewrite;
    assert.equal(parse("off"), "off");
    assert.equal(parse("long"), "long");
    assert.equal(parse("always"), "always");

    const binding = botValuesSchema.parse({
      chats: [
        {
          chatId: "oc_group",
          provider: "dsh",
          rewriteProvider: "codex",
          rewriteModel: "gpt-5-mini",
        },
      ],
    }).chats[0];
    assert.equal(binding.rewriteProvider, "codex");
    assert.equal(binding.rewriteModel, "gpt-5-mini");
  });

  it("lets a binding send its rewrite to the local model", () => {
    const binding = botValuesSchema.parse({
      chats: [{ chatId: "oc_group", provider: "dsh", rewriteLocal: true }],
    }).chats[0];
    assert.equal(binding.rewriteLocal, true);
  });

  it("defaults the local endpoint to a loopback llama-server behind a closed switch", () => {
    const defaults = botValuesSchema.parse({});
    assert.equal(defaults.localModelBaseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(defaults.localModelApiKey, "ldc");
    assert.equal(defaults.localModelId, "qwen4");
    // Most machines run no local model, so nothing reaches the endpoint by default.
    assert.equal(defaults.localModelEnabled, false);
    assert.equal(botValuesSchema.parse({ localModelEnabled: true }).localModelEnabled, true);

    const cleared = botValuesSchema.parse({ localModelBaseUrl: "", localModelApiKey: "", localModelId: "" });
    assert.equal(cleared.localModelBaseUrl, "");
    assert.equal(cleared.localModelApiKey, "");
    assert.equal(cleared.localModelId, "");
  });

  it("asks the local model not to think by default and takes a named effort otherwise", () => {
    assert.equal(botValuesSchema.parse({}).localModelThinking, "off");
    for (const thinking of ["low", "high"] as const) {
      assert.equal(botValuesSchema.parse({ localModelThinking: thinking }).localModelThinking, thinking);
    }
    // The host service also knows `medium`, which measured no better than `low`.
    assert.equal(botValuesSchema.safeParse({ localModelThinking: "medium" }).success, false);
    assert.deepEqual(
      LOCAL_MODEL_THINKING_OPTIONS.map((option) => [option.value, localModelThinkingLabel(option.value)]),
      [["off", "不思考"], ["low", "低"], ["high", "高"]],
    );
  });

  it("lets a chat use the local model only while the host switch is on", () => {
    const off = botValuesSchema.parse({});
    const on = botValuesSchema.parse({ localModelEnabled: true });
    const [picked, plain] = botValuesSchema.parse({
      chats: [
        { chatId: "oc_a", provider: "dsh", rewriteLocal: true, issueAiLocal: true },
        { chatId: "oc_b", provider: "dsh" },
      ],
    }).chats as [BotValues["chats"][number], BotValues["chats"][number]];
    assert.equal(usesLocalRewrite(off, picked), false);
    assert.equal(usesLocalIssueAi(off, picked), false);
    assert.equal(usesLocalRewrite(on, picked), true);
    assert.equal(usesLocalIssueAi(on, picked), true);
    assert.equal(usesLocalRewrite(on, plain), false);
    assert.equal(usesLocalIssueAi(on, plain), false);
  });

  it("turns the switch on in migration only where the local model was in use", async () => {
    const migrate = larkBotSettings.migrate;
    assert.ok(migrate);
    const rewrite = { chatId: "oc_1", provider: "dsh", rewriteLocal: true };
    const tracking = { chatId: "oc_2", provider: "dsh", issueAiLocal: true };
    const agent = { chatId: "oc_3", provider: "dsh", rewriteLocal: false, issueAiLocal: false };
    const at = async (values: Record<string, unknown>, fromVersion = 3): Promise<BotValues> =>
      botValuesSchema.parse(await migrate(values, fromVersion));

    const enabled = await at({ chats: [agent, rewrite, tracking] });
    assert.equal(enabled.localModelEnabled, true);
    // The per-chat choices are kept, so they resume while the switch is on.
    assert.deepEqual(enabled.chats.map((chat) => chat.rewriteLocal), [false, true, false]);
    assert.deepEqual(enabled.chats.map((chat) => chat.issueAiLocal), [false, false, true]);

    assert.equal((await at({ chats: [agent] })).localModelEnabled, false);
    assert.equal((await at({})).localModelEnabled, false);

    // v3 switched the local model off by clearing its address; that stays off.
    const cleared = await at({ localModelBaseUrl: "", chats: [rewrite] });
    assert.equal(cleared.localModelEnabled, false);
    assert.equal(cleared.chats[0]?.rewriteLocal, true);

    // Older versions pass through the later migrations too.
    assert.equal((await at({ ackReaction: true, chats: [rewrite] }, 1)).localModelEnabled, true);
    assert.equal(
      (await at({ chats: [{ chatId: "oc_1", provider: "dsh", replyStyle: "plain" }] }, 2)).localModelEnabled,
      false,
    );
  });

  it("turns the capture on in migration only where the local model was in use", async () => {
    const migrate = larkBotSettings.migrate;
    assert.ok(migrate);
    const rewrite = { chatId: "oc_1", provider: "dsh", rewriteLocal: true };
    const tracking = { chatId: "oc_2", provider: "dsh", issueAiLocal: true };
    const agent = { chatId: "oc_3", provider: "dsh" };
    const at = async (values: Record<string, unknown>, fromVersion = 4): Promise<BotValues> =>
      botValuesSchema.parse(await migrate(values, fromVersion));

    assert.equal((await at({ localModelEnabled: true, chats: [agent, rewrite, tracking] })).localModelCapture, true);
    assert.equal((await at({ localModelEnabled: true, chats: [tracking] })).localModelCapture, true);
    // On with nobody using the local model, or off as a whole: nothing to capture.
    assert.equal((await at({ localModelEnabled: true, chats: [agent] })).localModelCapture, false);
    assert.equal((await at({ localModelEnabled: false, chats: [rewrite] })).localModelCapture, false);
    assert.equal((await at({})).localModelCapture, false);
    assert.equal(botValuesSchema.parse({}).localModelCapture, false);

    // Settings older than v4 pass through the earlier migration first.
    assert.equal((await at({ chats: [rewrite] }, 3)).localModelCapture, true);
    assert.equal((await at({ localModelBaseUrl: "", chats: [rewrite] }, 3)).localModelCapture, false);
  });

  it("lets a binding send its tracking AI to the local model", () => {
    const binding = botValuesSchema.parse({
      chats: [{ chatId: "oc_group", provider: "dsh", issueAiLocal: true }],
    }).chats[0];
    assert.equal(binding.issueAiLocal, true);
  });

  it("accepts an independent model for the issue AI passes", () => {
    const binding = botValuesSchema.parse({
      chats: [
        {
          chatId: "oc_group",
          provider: "dsh",
          issueAiProvider: "codex",
          issueAiModel: "gpt-5-mini",
        },
      ],
    }).chats[0];
    assert.equal(binding.issueAiProvider, "codex");
    assert.equal(binding.issueAiModel, "gpt-5-mini");
  });

  it("folds v2 reply-style presets into replyInstruction on migration", () => {
    const migrate = larkBotSettings.migrate;
    assert.ok(migrate);
    const migrated = migrate(
      {
        chats: [
          { chatId: "oc_1", provider: "dsh", replyStyle: "default", replyStylePrompt: "ignored" },
          { chatId: "oc_2", provider: "dsh", replyStyle: "concise", replyStylePrompt: "" },
          { chatId: "oc_3", provider: "dsh", replyStyle: "plain", replyStylePrompt: "" },
          { chatId: "oc_4", provider: "dsh", replyStyle: "custom", replyStylePrompt: "  用三句话回答  " },
          { chatId: "oc_5", provider: "dsh", replyStyle: "custom", replyStylePrompt: "   " },
        ],
      },
      2,
    ) as { chats: Array<{ chatId: string; replyInstruction: string; replyStyle?: unknown }> };
    assert.equal(migrated.chats[0]?.replyInstruction, "");
    assert.ok(!("replyStyle" in (migrated.chats[0] ?? {})));
    assert.match(migrated.chats[1]?.replyInstruction ?? "", /3-5 句/);
    assert.match(migrated.chats[2]?.replyInstruction ?? "", /非技术同事/);
    assert.equal(migrated.chats[3]?.replyInstruction, "用三句话回答");
    assert.equal(migrated.chats[4]?.replyInstruction, "");

    const parsed = botValuesSchema.parse(migrated);
    assert.equal(parsed.chats[4]?.replyInstruction, "");
  });

  it("keeps an explicit allowlist and trims nothing implicitly", () => {
    const parsed = botValuesSchema.parse({
      chats: [
        {
          chatId: "oc_group",
          provider: "claude",
          model: "claude-opus-4",
          thinkingOptionId: "high",
          permission: "plan",
          allowedUsers: [{ openId: "ou_boss", name: "老板" }],
        },
      ],
    });
    const binding = parsed.chats[0];
    assert.ok(binding);
    assert.equal(binding.model, "claude-opus-4");
    assert.equal(binding.thinkingOptionId, "high");
    assert.equal(binding.permission, "plan");
    assert.deepEqual(binding.allowedUsers, [{ openId: "ou_boss", name: "老板" }]);
  });

  it("enables question cards while keeping permission notices opt-in", () => {
    const parsed = botValuesSchema.parse({});
    assert.equal(parsed.questionCards, true);
    assert.equal(parsed.notifyPermission, false);
    assert.equal(parsed.enabled, true);
    assert.equal(botValuesSchema.parse({ enabled: false }).enabled, false);
  });

  it("defaults to reaction receipts, progress cards and split replies", () => {
    const parsed = botValuesSchema.parse({});
    assert.equal(parsed.ackMode, "reaction");
    assert.equal(parsed.progressCard, true);
    assert.equal(parsed.replySplit, true);
    assert.equal(parsed.maxReplyChunks, 4);
    assert.equal(parsed.replyFooter, false);
    assert.equal(parsed.attachmentSend, true);
    assert.equal(parsed.attachmentMaxMb, 50);
    assert.equal(parsed.rateLimitPerHour, 20);
    assert.equal(parsed.workspacePerBinding, false);
    assert.equal(parsed.stuckTurnMinutes, 120);
    assert.equal(botValuesSchema.safeParse({ stuckTurnMinutes: 4 }).success, false);
    assert.equal(botValuesSchema.safeParse({ stuckTurnMinutes: 721 }).success, false);
  });

  it("accepts one ack mode at a time and rejects combinations", () => {
    for (const mode of ["reaction", "reaction-done", "text", "off"] as const) {
      assert.equal(botValuesSchema.parse({ ackMode: mode }).ackMode, mode);
    }
    assert.equal(botValuesSchema.safeParse({ ackMode: "both" }).success, false);
  });

  it("migrates v1 ack flags into one mutually exclusive mode", async () => {
    assert.equal(larkBotSettings.version, 5);
    const migrate = larkBotSettings.migrate;
    assert.ok(migrate);
    const at = async (values: Record<string, unknown>) =>
      (await migrate(values, 1)) as Record<string, unknown>;

    assert.equal((await at({ ackReaction: true, ackOnReceive: false })).ackMode, "reaction");
    // Both on in v1 produced the duplicate text ack; the emoji wins.
    assert.equal((await at({ ackReaction: true, ackOnReceive: true })).ackMode, "reaction");
    assert.equal((await at({ ackReaction: false, ackOnReceive: true })).ackMode, "text");
    assert.equal((await at({ ackReaction: false, ackOnReceive: false })).ackMode, "off");
    // Missing flags use the v1 defaults: reaction on, text off.
    assert.equal((await at({})).ackMode, "reaction");

    const migrated = await at({ ackReaction: false, ackOnReceive: true, enabled: false });
    assert.equal(migrated.enabled, false);
    assert.equal("ackReaction" in migrated, false);
    assert.equal("ackOnReceive" in migrated, false);

    // v1 values also pass through the v2→v3 reply-style fold.
    const v1Chats = await at({
      chats: [{ chatId: "oc_1", provider: "dsh", replyStyle: "plain", replyStylePrompt: "" }],
    });
    const chat = (v1Chats.chats as Array<Record<string, unknown>>)[0];
    assert.match(String(chat.replyInstruction), /非技术同事/);
    assert.ok(!("replyStyle" in chat));
  });

  it("defaults completion mentions off and preserves a per-chat choice", () => {
    const parsed = botValuesSchema.parse({
      chats: [{ chatId: "oc_group", provider: "dsh", mentionOnReply: "both" }],
    });
    assert.equal(parsed.chats[0]?.mentionOnReply, "both");
    assert.equal(botValuesSchema.parse({ chats: [{ chatId: "oc_group", provider: "dsh" }] }).chats[0]?.mentionOnReply, "off");
  });
});

describe("isDshProvider", () => {
  it("matches the bare dsh provider and dsh/model only", () => {
    assert.equal(isDshProvider("dsh"), true);
    assert.equal(isDshProvider("dsh/deepseek-v4.1-flash"), true);
    assert.equal(isDshProvider("claude"), false);
    assert.equal(isDshProvider("dshx"), false);
  });
});

describe("issue action config", () => {
  it("fills defaults from a minimal action", () => {
    const result = parseIssueActionsJson(
      JSON.stringify([{ id: "release", label: " 发布到生产 ", prompt: " 发布到生产 " }]),
    );
    assert.equal(result.error, null);
    assert.deepEqual(result.actions, [
      {
        id: "release",
        label: "发布到生产",
        prompt: "发布到生产",
        // A release is offered beside 验收通过 by default, and again after acceptance.
        from: ["待验收", "已修复"],
        confirm: "",
        allowed: [],
        type: "default",
      },
    ]);
  });

  it("requires a release before 待验收 unless a chat opts out", () => {
    assert.equal(
      botValuesSchema.parse({ chats: [{ chatId: "oc_group", provider: "dsh" }] }).chats[0]
        ?.issueRequireRelease,
      true,
    );
    assert.equal(
      botValuesSchema.parse({
        chats: [{ chatId: "oc_group", provider: "dsh", issueRequireRelease: false }],
      }).chats[0]?.issueRequireRelease,
      false,
    );
  });

  it("treats an empty box as no actions", () => {
    assert.deepEqual(parseIssueActionsJson("  "), { actions: [], error: null });
  });

  it("rejects malformed JSON, unknown statuses, duplicate ids and more than five", () => {
    assert.match(parseIssueActionsJson("{").error ?? "", /JSON/u);
    const badStatus = parseIssueActionsJson(
      JSON.stringify([{ id: "release", label: "发布", prompt: "发布", from: ["已上线"] }]),
    );
    assert.ok(badStatus.error);
    const duplicate = parseIssueActionsJson(
      JSON.stringify([
        { id: "release", label: "A", prompt: "A" },
        { id: "release", label: "B", prompt: "B" },
      ]),
    );
    assert.match(duplicate.error ?? "", /重复/u);
    const six = Array.from({ length: 6 }, (_, index) => ({
      id: `action${index}`,
      label: "动作",
      prompt: "动作",
    }));
    assert.ok(parseIssueActionsJson(JSON.stringify(six)).error);
  });

  it("validates action ids and the five-button cap in the settings schema", () => {
    assert.throws(() =>
      botValuesSchema.parse({
        chats: [
          {
            chatId: "oc_group",
            provider: "dsh",
            issueActions: [{ id: "Release", label: "发布", prompt: "发布" }],
          },
        ],
      }),
    );
    const parsed = botValuesSchema.parse({
      chats: [
        {
          chatId: "oc_group",
          provider: "dsh",
          issueActions: [
            {
              id: "release",
              label: "发布到生产",
              prompt: "发布到生产",
              from: ["已修复"],
              allowed: [{ openId: "ou_boss", name: "老板" }],
            },
          ],
        },
      ],
    });
    assert.equal(parsed.chats[0]?.issueActions[0]?.type, "default");
    assert.deepEqual(parsed.chats[0]?.issueActions[0]?.allowed, [
      { openId: "ou_boss", name: "老板" },
    ]);
  });
});
