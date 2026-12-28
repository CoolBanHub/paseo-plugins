import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Builds what the lark-bot plugin's page shows, from nothing, under the instance's directory.
// Nothing here is read from, or written to, the real home directory, and nothing in it is real.
//
//   larkBot(place)
//
//   <home>/plugin-settings/lark-bot/lark_bot.json   the plugin's saved settings: listening on, two groups bound
//   <home>/plugin-data/lark-bot/topic-agents.json   three topic sessions, the oldest archived: the topic list
//   <dir>/bin/lark-cli                              the fake the plugin talks to instead of the real one
//
// The fake is first on the instance's PATH, which is where the plugin looks after its own setting
// and LARK_CLI_PATH. It answers version, the current app, the groups the bot is in and their
// members, and waits for events that never come; everything else is an error.
//
// Every field of the settings has a default, so the file names only what it changes. What a
// tour's step saves — every switch and pill on the page saves at once — stays saved in the
// instance; a step that changes a saved value puts it back in the same run, or the next round
// starts from somewhere else than this file.

/** The groups that are bound, and the Paseo provider each is handled by. */
const BINDINGS = [
  ["oc_fake_design_review", "设计评审", { issueTracking: "auto" }],
  ["oc_fake_incident_oncall", "故障值班", {}],
];
/** Who may @ the bot in the first group, as the plugin keeps it: open ids and names. */
const ALLOWED = [
  ["ou_fake_zhangsan", "张三"],
  ["ou_fake_lisi", "李四"],
  ["ou_fake_wangwu", "王五"],
];
/**
 * Topic sessions, as the plugin's topic store keeps them: the topic's chat, the agent's title in
 * Paseo, the agent id, how many minutes ago the topic was last used, and whether Paseo has the
 * agent archived. The agents do not exist in the instance: the plugin only lists them, and a
 * topic used within the day is never swept, so nothing here is archived or dropped mid-tour.
 */
const TOPICS = [
  ["oc_fake_design_review", "查一下为什么打开订单列表这么慢", "0a1b2c3d-0000-4000-8000-000000000001", 5, false],
  ["oc_fake_design_review", "修复登录页偶发白屏", "0a1b2c3d-0000-4000-8000-000000000002", 3 * 60, false],
  ["oc_fake_incident_oncall", "清理测试服务器的磁盘", "0a1b2c3d-0000-4000-8000-000000000003", 3 * 24 * 60, true],
];

export function larkBot(place) {
  const file = join(place.home, "plugin-settings", "lark-bot", "lark_bot.json");
  rmSync(file, { force: true });
  const values = {
    enabled: true,
    chats: BINDINGS.map(([chatId, chatName, rest], index) => ({
      chatId,
      chatName,
      provider: "claude",
      ...(index === 0 ? { allowedUsers: ALLOWED.map(([openId, name]) => ({ openId, name })) } : {}),
      ...rest,
    })),
  };
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ version: 1, values }, null, 2)}\n`, { mode: 0o600 });

  const now = Date.now();
  const chatNameOf = Object.fromEntries(BINDINGS.map(([chatId, name]) => [chatId, name]));
  const topics = TOPICS.map(([chatId, title, agentId, minutesAgo, archived], index) => ({
    topicKey: `om_fake_topic_${index + 1}`,
    chatId,
    chatName: chatNameOf[chatId],
    agentId,
    title,
    lastActivityAt: now - minutesAgo * 60_000,
    lastSeenMessageId: `om_fake_message_${index + 1}`,
    ...(archived ? { archivedAt: now - 60 * 60_000 } : {}),
  }));
  const topicsFile = join(place.home, "plugin-data", "lark-bot", "topic-agents.json");
  mkdirSync(join(topicsFile, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(topicsFile, `${JSON.stringify({ version: 1, topics }, null, 2)}\n`, { mode: 0o600 });

  mkdirSync(place.bin, { recursive: true });
  const cli = join(place.bin, "lark-cli");
  copyFileSync(new URL("./bin/lark-cli.mjs", import.meta.url), cli);
  chmodSync(cli, 0o755);

  return `绑定了 ${BINDINGS.map(([, chatName]) => chatName).join("、")}；lark-cli：假的 ${cli}`;
}
