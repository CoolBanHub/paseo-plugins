// The bot center of the lark-bot plugin with the lark-bot fixture (see ../fixtures/lark-bot.mjs):
// listening on, two groups bound, and a fake lark-cli. Nothing is saved and Feishu is never
// reached: the steps only open pages and dialogs. Every switch and pill on these pages saves at
// once, and what is saved stays saved in the instance — so none is pressed.
//
// Measured on Paseo 0.21.1: the page has a left rail from 960 wide, and a row of chips above the
// page below it; at 400 wide "添加会话" is a button in the header, and the host draws a dialog
// as a sheet.

/** Opens a chat's own page from wherever its row is: the rail on a wide window, the chips on a narrow one. */
const OPEN = "await press('打开 设计评审 的设置', 2000);";

/** 「移除会话」 opened, until what it says about the chat is on the page. */
const REMOVE_SAID = "await waitFor(() => saidInDialog().includes('不再被处理'), 4000);";
// The two ways of opening 「移除会话」 are what one change added. Where they are not (on the baseline), the still
// is of the list, or of the chat's page, as it was. Nothing is confirmed, so nothing is taken away.

export default {
  id: "paseo-lark-bot",
  kind: "screen",
  entry: "飞书机器人",
  fixtures: ["lark-bot"],
  // Drawn once the status has answered: the card titles get their count only then (it holds with nothing bound too).
  ready: /话题会话（\d+）/.source,
  views: [
    { name: "bindings", title: "会话绑定", run: "" },
    {
      name: "add",
      title: "添加会话",
      run: "await press('添加会话', 2500); await waitFor(() => has('添加 前端周会'), 8000);",
    },
    {
      name: "remove",
      title: "移除会话",
      run: `if (find('移除会话 设计评审')) { await press('移除会话 设计评审', 2500); ${REMOVE_SAID} }`,
    },
    { name: "binding-model", title: "会话设置：模型与权限", run: OPEN },
    {
      name: "binding-remove",
      title: "会话设置：移除会话",
      run: `${OPEN} if (find('移除会话')) { await press('移除会话', 2500); ${REMOVE_SAID} }`,
    },
    { name: "binding-runtime", title: "会话设置：运行环境", run: `${OPEN} await press('运行环境', 1500);` },
    { name: "binding-reply", title: "会话设置：回复", run: `${OPEN} await press('回复', 1500);` },
    { name: "binding-mention", title: "会话设置：@ 名单", run: `${OPEN} await press('@ 名单', 1500);` },
    { name: "binding-issues", title: "会话设置：问题跟踪", run: `${OPEN} await press('问题跟踪', 1500);` },
    { name: "credentials", title: "应用凭证", run: "await press('应用凭证', 2500);" },
    { name: "global", title: "全局设置", run: "await press('全局设置', 2000);" },
    { name: "global-limits", title: "全局设置：安全与限制", run: "await press('全局设置', 2000); await press('安全与限制', 1500);" },
    { name: "global-session", title: "全局设置：会话与工作区", run: "await press('全局设置', 2000); await press('会话', 1500);" },
  ],
};
