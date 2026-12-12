#!/usr/bin/env node
// A stand-in for lark-cli in the isolated instance. It is put first on the instance's PATH
// (<dir>/bin/lark-cli), so the lark-bot plugin finds it before it would look anywhere else —
// among other places at two absolute paths of the real machine.
//
// It answers what the bot center asks for when it is only looked at: its version, the app it is
// configured with, who the bot is, the groups the bot is in and the members of a group. For
// `event consume` it says it is ready and then waits, the way the real one waits for events;
// none ever come, so nothing is ever sent. Everything else is an error, as the real one would
// answer a command it does not know: no step of a tour can reach Feishu through this file.
//
// Nothing here is real: the ids, the names and the app id are made up.

const GROUPS = [
  ["oc_fake_design_review", "设计评审"],
  ["oc_fake_incident_oncall", "故障值班"],
  ["oc_fake_frontend_weekly", "前端周会"],
  ["oc_fake_backend_weekly", "后端周会"],
  ["oc_fake_product_talk", "产品讨论"],
  ["oc_fake_release_notify", "发布通知"],
  ["oc_fake_support", "客服互助群"],
  ["oc_fake_data_platform", "数据平台"],
  ["oc_fake_office_life", "办公室生活"],
];

const MEMBERS = [
  ["ou_fake_zhangsan", "张三"],
  ["ou_fake_lisi", "李四"],
  ["ou_fake_wangwu", "王五"],
  ["ou_fake_zhaoliu", "赵六"],
  ["ou_fake_qianqi", "钱七"],
];

const args = process.argv.slice(2);
const said = args.join(" ");
const out = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const refuse = () => {
  process.stderr.write(`fake lark-cli：没有实现这条命令：${said}\n`);
  process.exit(1);
};

if (said === "version") {
  process.stdout.write("lark-cli version 1.2.0\n");
} else if (said === "config show") {
  out({ appId: "cli_fake_app_0001", brand: "feishu" });
} else if (said === "api GET /open-apis/bot/v3/info --as bot") {
  out({ ok: true, data: { open_id: "ou_fake_bot_0001", app_name: "截图用机器人" } });
} else if (said === "im +chat-list --as bot --page-all --format json") {
  out({ ok: true, data: { chats: GROUPS.map(([chat_id, name]) => ({ chat_id, name })), has_more: false } });
} else if (args.slice(0, 2).join(" ") === "im +chat-members-list" && args.includes("--member-types") && args.includes("user")) {
  const chatId = args[args.indexOf("--chat-id") + 1];
  if (!GROUPS.some(([id]) => id === chatId)) {
    out({ ok: false, error: { message: `fake lark-cli：不认识群 ${chatId}` } });
    process.exit(1);
  }
  out({ ok: true, data: { users: MEMBERS.map(([member_id, name]) => ({ member_id, name })) } });
} else if (args[0] === "event" && args[1] === "consume") {
  // Ready, as the real one says it is on stderr; then wait for events until stdin is closed.
  const key = args[2] ?? "";
  process.stderr.write(`[event] ready event_key=${key}\n`);
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
} else if (said === "event stop") {
  process.exit(0);
} else {
  refuse();
}
