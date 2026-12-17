// The Git panel in a workspace of the demo-shop fixture (see ../fixtures/demo-shop.mjs): the
// commits, dates and authors are fixed, so the hash a step names is the same on every run. Its two
// pages in the host's Settings close the tour.
//
// Measured on Paseo 0.21.1: at 400 wide the window has no sidebar, the panel has no column header
// and so no view menu, and the host draws a dialog as a sheet.

const COMMIT = "提交 feat(nav): 工作树里的导航实验";
// A commit whose message runs past a row of the log and past a details pane's title (the fixture writes it
// long on purpose): what the details are for, on a phone above all.
const LONG = "提交 feat(legacy): 导出接口支持按时间范围筛选，并兼容旧客户端不带分页参数的请求";
const CHANGES = "await press('改动', 1800);";
// The branch pane with its Worktrees section open and in view: a column at 1280, and at 400 a modal
// the branch button opens. The section sits below the branches and the tags, so it is scrolled for.
const WORKTREES =
  "if (!(await has('Worktrees（2）'))) await press('查看分支', 1500); await press('Worktrees（2）', 1200); find('Worktrees（2）')?.scrollIntoView({ block: 'start' }); await sleep(700);";
// A worktree's row opens its commits and changes. It is named by all it shows (rowLabel in
// client/worktrees.ts), and the fixture fixes each part. The build before had no such control: there
// the step is skipped.
const WORKTREE = ["worktree demo-shop-wt", "feature/worktree-demo", "领先 main 1 个提交", "2 处改动未提交", "最新提交 feat(nav): 工作树里的导航实验"].join("，");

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
    // On a phone a sheet: its message whole, where a row of the log and the pane's title cut it. The diff
    // opened from it stacks a second sheet, which the scan reads through (see worktree-diff): not a view here.
    { name: "commit-long", title: "信息很长的提交", run: `await press(${JSON.stringify(LONG)}, 2500);` },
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
    // What each worktree is doing — changes not committed, commits the main worktree lacks, its newest commit — in the branch pane.
    { name: "worktrees", title: "Worktrees", run: WORKTREES },
    // A worktree's details, and the diff of one of its changed files opened from there. Each stacks one dialog
    // on another — at 400 the branch pane's modal, then the details under the diff — and the scan reads what the
    // lower layer says too: its "covered text" there is that layer showing through, not a defect of the one on top.
    { name: "worktree-details", title: "一个 worktree 的提交与改动", run: `${WORKTREES} if (find(${JSON.stringify(WORKTREE)})) await press(${JSON.stringify(WORKTREE)}, 2500);` },
    { name: "worktree-diff", title: "worktree 里改动的差异", run: `${WORKTREES} if (find(${JSON.stringify(WORKTREE)})) { await press(${JSON.stringify(WORKTREE)}, 2500); await press('文件 src/features/nav/NavExperiments.tsx', 2500); }` },
    // The plugin's two pages in the host's Settings, each opened by its address: a view that names a `screen` starts there,
    // and says itself what that page says once drawn.
    { name: "settings-view", title: "设置：Git 面板", screen: "git-manager-view", ready: "密度", run: "" },
    { name: "settings-proxy", title: "设置：Git 代理", screen: "git-manager-proxy", ready: "代理地址", run: "" },
  ],
};
