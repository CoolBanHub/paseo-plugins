const OPEN_ISSUES = "await press('验收演示群', 1200); await press('问题跟踪', 1200);";

export default {
  id: "paseo-lark-bot",
  kind: "screen",
  entry: "飞书机器人",
  fixtures: ["lark-bot"],
  ready: /验收演示群/.source,
  views: [
    { name: "bindings", title: "会话绑定", run: "" },
    { name: "issue-settings", title: "问题跟踪与验收", run: OPEN_ISSUES },
  ],
};
