// The Git panel in a workspace of the demo-shop fixture (see ../fixtures/demo-shop.mjs): the
// commits, dates and authors are fixed, so the hash a step names is the same on every run. Its two
// pages in the host's Settings close the tour.
//
// Measured on Paseo 0.21.1: at 400 wide the window has no sidebar, the panel has no column header
// and so no view menu, and the host draws a dialog as a sheet.

const COMMIT = "提交 feat(nav): 工作树里的导航实验";
const CHANGES = "await press('改动', 1800);";

export default {
  id: "paseo-git",
  kind: "panel",
  workspace: "demo-shop",
  fixtures: ["demo-shop"],
  // Drawn once the first rows are there: the HEAD commit's subject and the one the first step presses
  // are fixed by the fixture, at every width (a phone has no column header, so a title would prove nothing).
  ready: /perf: 首屏只加载当前路由的代码|feat\(nav\): 工作树里的导航实验/.source,
  views: [
    { name: "log", title: "日志", run: "" },
    { name: "commit", title: "展开一个提交", run: `await press(${JSON.stringify(COMMIT)}, 2000);` },
    { name: "changes", title: "改动", run: CHANGES },
    { name: "commit-menu", title: "提交的菜单", run: "await press('提交 1cd491b2bd 的操作', 1000);" },
    { name: "branch-filter", title: "按分支筛选", run: "await press('所有分支', 1000);" },
    { name: "author-filter", title: "按作者筛选", run: "await pressAny(['按作者筛选（当前：全部）', '作者'], 1000);" },
    { name: "date-filter", title: "按日期筛选", run: "await press('日期', 1000);" },
    { name: "path-filter", title: "按路径筛选", run: "await press('路径', 1500);" },
    { name: "file-menu", title: "文件的菜单", run: `${CHANGES} await press('文件 client.ts 的操作', 1000);` },
    // The diff of a changed file, opened by pressing its row on the changes tab.
    { name: "diff", title: "差异", run: `${CHANGES} await press('文件 src/components/Header.tsx', 2000);` },
    // The fetch button against demo-shop's origin, which nobody answers (the fixture points it at a
    // closed loopback port): the toast that follows says so. Narrower than the branch pane's own
    // column, that pane is behind 查看分支.
    {
      name: "fetch-unreachable",
      title: "连不上远端",
      run: "if (!find('获取远端更新')) await press('查看分支', 1500); await press('获取远端更新', 2000);",
    },
    // The plugin's two pages in the host's Settings, each opened by its address: a view that names a `screen` starts there,
    // and says itself what that page says once drawn.
    { name: "settings-view", title: "设置：Git 面板", screen: "git-manager-view", ready: "密度", run: "" },
    { name: "settings-proxy", title: "设置：Git 代理", screen: "git-manager-proxy", ready: "代理地址", run: "" },
  ],
};
