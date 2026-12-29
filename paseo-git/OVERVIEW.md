# Git 管理 (git-manager) for Paseo

An IDEA-style Git panel for Paseo workspaces, modelled after JetBrains Git
Control: a branch tree on the left, the commit graph in the middle, a
commit-details pane below (a sheet on a phone) — plus a working-tree tab
with the IDEA commit
flow (checked files as the commit scope, amend, stash) and inline
merge/rebase/cherry-pick banners.

## What you get

### 日志 Tab

- **分支树** — 本地 / 远程 / 标签 / Worktrees 分组；本地与远程分支按 `/`
  切段建目录树（单链目录压缩显示 `src/git`），当前分支固定在本地组首行；
  每条本地分支显示与**上游**（upstream）的领先/落后计数（↑绿 ↓蓝），
  按名称筛选；点分支名把提交历史过滤到该分支。
- **分支菜单**（每行末尾的分支图标按钮，替代 IDEA 的右键菜单）— 检出、从此分支新建、合并到
  当前分支、将当前分支变基到它、重命名、删除（未合并需勾选强制）、
  更新（拉取）与推送（仅当前分支）。与标签同名的分支在树里显示为
  `heads/名字`，菜单和确认框用的是分支自己的名字；检出、重命名、删除
  都落在分支上，同名的标签不受影响。
- **标签管理** — 列出全部标签（附注/轻量标识、指向提交与说明），点击
  按标签过滤历史；支持新建（默认 HEAD，填说明则附注）与删除。仓库配置
  了远端时，删除的确认框里默认勾选「同时删除远端上的标签」：只删本地
  引用的话，远端上还在的标签会在下次获取远端更新时被取回来。远端拒绝
  删除（钩子、权限）或访问不了时，提示会点名远端上还留着哪些标签。
  行首的勾选框可多选，组头的三态框对**筛选结果**全选/取消全选（改筛选
  条件不会丢掉已勾选的标签），再用组头的垃圾桶批量删除：确认框逐个列出
  要删的标签（附注标签带标记）；删除后清空勾选，没删掉的标签保留勾选，
  整批被拒绝时勾选原样保留。
- **Worktree 管理** — 添加（目录名解析到仓库同级，可选新分支/检出既有）、
  移除（可勾选强制）、一键 `prune`；路径经 realpath 归一化。每个
  worktree 一行，写着它在做什么：所在分支（分离头指针显示哈希）、相对
  **主 worktree**（列表里标「主」的那个，通常是 `main`）领先 / 落后几个
  提交、几处改动还没提交（警示色）、最新一条提交的信息和时间；面板所在
  的那个 worktree 标「当前」，目录已经不在的标「失效」。点一行打开它的
  详情：主 worktree 还没有的提交（最新在前，点一条打开这个提交的详情）、
  未提交的改动文件（点一个看行内差异，已暂存的有标记），路径
  可以一键复制。
- **提交历史** — IDEA 三段折线图谱（车道着色、merge 同心圆节点、HEAD
  光环、未加载历史的悬空箭头）、列宽拖拽与列显隐（时间/哈希/作者，列头
  右端的「显示选项」里切换，密度也在这里选）；哈希列的宽度跟着已加载
  提交里最长的缩写走，哈希始终一行、不折行；
  本地与远程同名分支合并显示的 ref 徽章（绿本地/紫远程/金标签/红 HEAD）：
  徽章最多占它和提交信息这一行的 45%，放得下的整块显示，放不下的从末尾
  折成「+N」（另有多于 2 个分支或 1 个标签的也折进去），不会被裁掉半块；
  悬停徽章、或用键盘把焦点移到徽章上，都会弹出完整引用列表。手机行的
  第二行里哈希、作者、时间先各占自己的宽度，徽章用剩下的：长名字的徽章
  再缩短一点；本来放得下的徽章放不下时，改为整段不显示时间（时间要么
  完整要么不出现，作者名始终完整）；
  手机布局只放 1 个分支徽章，改为点按弹出、
  作者列（身份按「名字 + 邮箱」识别：已加载历史里同一个名字对应多个
  邮箱时显示 `名字 <邮箱>`，否则只显示名字；提交者与作者身份不同的提交
  在作者列前带 ↻ 标记）；客户端搜索（信息/作者/提交者名字与邮箱/哈希
  前缀）；分页加载（每页 300 条）。
- **提交菜单**（每行末尾的提交图标按钮）— 复制哈希、cherry-pick 到当前分支、检出此提交
  （分离头指针）、重置到此处（soft/mixed/hard，hard 需二次确认）、
  revert、在此提交新建分支/标签。复制类操作（哈希、文件路径）成功时
  提示「已复制…」，剪贴板不可用或被拒绝时提示失败原因。
- **筛选条**（工具栏内联下拉）— 放不下时整条折行，搜索框不会被挤到
  视野之外；分支（搜索 + 本地/远程/标签）、作者
  （按「名字 + 邮箱」聚合提交数，同名不同邮箱是各自独立的选项，可按
  名字或邮箱搜索）、日期范围月历、路径（目录树浏览 + 手动输入）、文本搜索。
- **密度** — 「标准」和「紧凑」两档，管列表的字号和行高（标准正文 13、
  行高 36；紧凑正文 12、行高 28，辅助字最低 11）。在列头的「显示选项」
  或设置里的「Git 面板」里选，点了就生效，打开着的面板随之变化；这是
  本机的偏好，按设备保存，不跟仓库走，换一台设备还是标准。手机宽度没有
  列头，只在设置里选；手机上两档的字号相同。
- **提交详情** — 点一条提交打开：完整哈希（点击复制）、父提交、作者与
  邮箱、作者/提交时间（提交者与作者身份不同时另起一行显示提交者）、
  正文；改动文件按目录分组，点击任一文件弹出该提交中此文件的行内
  diff。宽面板里它是日志下方的面板，可拖动上沿调高度，标题是整条
  提交信息（放不下就换行，最多三行）；手机上是抽屉（见「手机布局」）。
- **状态头** — 仓库名、当前分支与上游领先/落后、改动计数（点击切到
  改动 Tab）；fetch（`--prune`）、pull（`--ff-only`）、push、手动刷新；
  每 45 秒静默刷新。拉取/推送只提示一行摘要（推送在后台进行，见「推送」）。
- **拉取** — 「拉取并快进」与分支菜单的「更新（拉取）」都是
  `git pull --ff-only`。未提交的改动与远端改到同一文件时 git 会拒绝移动
  分支，插件加 `--autostash` 重试：改动先自动贮藏、快进后合并回来（改动
  不在同一文件时照常拉取，不贮藏，暂存状态原样保留）。合并回来时冲突则
  停下：文件进入「合并冲突」组，提示改动仍保留在贮藏。git 恢复自动贮藏
  时不还原暂存状态——原先已暂存的修改会变为未暂存，新增文件仍保持暂存。
  其余拒绝也不弹英文原文：当前分支没有上游、处于分离头指针、有未解决的
  冲突（合并/变基/挑拣停在中途）时各给一句说明，远端新增的文件与本地
  未跟踪文件同名时点名列出文件；其他失败取 git 的判定行（跳过前面的
  fetch 输出）。连不上远端时不按本地记着的分叉处理，直接说明是网络或
  代理的问题（见「连不上远端」）。
- **分叉时整合远端** — 领先/落后按上次 fetch 的结果计数，面板不联网；
  远端被别处（另一台机器、其他 worktree、同事）推了新提交后，推送会被
  拒绝（`fetch first`），只快进的拉取也无法完成。这两种情况不再弹 git
  原文：服务端 fetch 后量出两边的差距，面板的领先/落后随即更新，并弹出
  对话框（远端多 N 个提交、本地有 M 个未推送）选择「变基」
  （`git pull --rebase`，历史保持线性）或「合并」（`git pull --no-rebase`，
  生成合并提交）；推送场景下整合完成后接着推送，本地没有未推送提交时
  直接拉取（即上面的「拉取」）。变基/合并时未提交的改动由 `--autostash`
  自动收起、完成后恢复。遇到冲突停在冲突状态交给横幅处理，不会继续推送
  （收起的改动在继续或中止后恢复）；整合完成但恢复这些改动时冲突，改动
  保留在贮藏并提示，同样不推送。默认选中项跟随仓库的 `pull.rebase` /
  `branch.<name>.rebase` 配置（未配置时为合并）。
- **推送** — 推送在后台进行：仓库的推送前钩子可能要跑几分钟（比如逐个
  检查改到的插件），比面板一次调用等得住的时间长，所以面板不等它，而是
  每秒问一次进度，结束后再提示一行摘要。推送期间推送按钮转圈，超过三秒
  先提示一句「推送在后台进行」。同一仓库同时只跑一个推送，推送进行中再点
  会并入正在跑的那个；关掉面板再打开，还在跑的推送会接上并照常提示结果。
  推送超过五分半钟仍没有结果就不再等（服务端到五分钟会停下 git），提示
  稍后刷新查看远端。

### 改动 Tab（IDEA 提交流程）

- **文件分组** — 合并冲突 / 已暂存 / 未暂存改动 / 未跟踪文件，组头
  三态勾选（全选/半选）、折叠、整组暂存/取消暂存；目录树分组默认开启
  （单链压缩 + 目录计数），可切平铺；未跟踪组可隐藏。
- **勾选即提交范围** — 勾选文件（含未跟踪）按工作区内容提交，其余
  暂存原样保留（`git commit --only`）；提交信息多行输入、amend
  （自动回填上一条信息）、最近 10 条提交信息下拉回填；提交 /
  提交并推送。
- **文件菜单**（每行末尾的文件图标按钮）— 查看差异（工作区/暂存/HEAD 对应模式）、暂存/取消
  暂存、回滚改动（未跟踪与已暂存新增文件均明确提示将从磁盘删除，需确认）、复制路径。
- **冲突解决** — 冲突组内每文件可「采用本方/采用对方」（变基期间自动按
  用户视角翻转 git 的 ours/theirs，使本方始终指向当前分支改动）并自动 stage；
  「日志」「改动」两个标签上方出现提示条，写着进行中的是哪种操作、所在
  分支（变基带 step/total）；有未解决冲突时是警示色、读屏会播报，并写明
  「N 个未解决冲突，在「改动」里逐个解决后继续」。右侧三个按钮：「跳过」
  （合并没有这一项）、「中止」、「继续」。文件里仍有冲突标记时，「继续」和「提交」都会
  拒绝并点名列出，不会把标记提交进去；手工处理掉标记后可直接提交，或用
  「采用本方/对方」选边。没有进行中的合并/变基时（如恢复贮藏、拉取后
  自动贮藏的改动发生冲突）同样如此。
- **贮藏（Stash）子 Tab** — 列出贮藏条目（标题/相对时间/文件数），
  可按勾选文件或全部贮藏（`stash push -u`，含未跟踪）、恢复（保留或
  删除贮藏）、删除。
- **行内 diff 查看器** — 自绘 unified diff（hunk 头、+绿/-红行、新旧
  行号、长行横向滚动并带左右箭头），支持工作区/暂存/HEAD/任意提交/贮藏
  五种模式，超长截断与二进制提示。

### 通用

- **多仓库目录** — 工作区目录本身不是 Git 仓库时，发现其中的子仓库：扫描
  两层（`<工作区>/a/.git`、`<工作区>/a/b/.git`），跳过隐藏目录与
  `node_modules`，命中仓库后不再深入，候选逐个经 git 确认（残留的 `.git`
  目录、失去主仓库的 worktree 不会被列出）。默认显示第一个，点分支窗格
  顶部的仓库名切换（窄布局下在顶栏），列表可搜索；日志、分支、改动、
  贮藏都针对所选仓库，切换时重置针对上一个仓库的分支 / 作者 / 路径
  筛选与提交信息草稿。手动刷新会重新扫描，新克隆或已删除的仓库随之
  增减；所选仓库在应用运行期间被记住。
- **手机布局** — 面板宽度不足 480（手机竖屏）时按触控重新排版，桌面宽度
  不受影响：提交列表每行两行（第一行提交信息，第二行引用徽章、哈希、
  作者与相对时间），不再显示哈希列与列头，图谱车道收窄；工具栏第一行是
  带领先/落后计数的分支按钮和常驻的搜索框，四个筛选在第二行横向滚动；
  各行末尾的菜单按钮、勾选框、图标按钮、弹窗选项、输入框和对话框按钮都
  放大到手指可点（菜单行 44 高）；改动页的文件行改为两行（文件名 / 所在
  目录）。手机没有悬停，点提交行里的引用徽章会弹出该提交的全部引用。
  点提交行打开的是从底部升起的详情抽屉，不在日志下方挤一块面板：信息卡
  在最上面，标题和正文完整换行（列表的一行和抽屉的标题都只有一行，整条
  提交信息在信息卡里读）；抽屉开在宿主给的高度（约五分之三屏，往上拖可
  以占满），正文滚动，底部的「复制哈希」「关闭」始终在原处；文件行是两行
  （文件名 / 所在目录），点一个，差异抽屉叠在详情上面。窗口本身窄到 560
  以下时，宿主把对话框画成从底部升起的抽屉，分支栏、提交详情、文件差异、
  各个筛选对话框都在其中，里面照常是面板的尺寸和主题。
- **窄面板** — 以上按手机排的布局认的是面板宽度（不足 480），不是设备：
  把面板拖到侧边这么窄时也是这样。
- **键盘与读屏** — 面板里的控件都有名称；提交行、文件行、菜单行按回车
  触发，Esc 关掉对话框和菜单；勾选框和三态框认空格也认回车（三态框的
  「半选」状态会报给读屏）；「日志 / 改动」「改动 / 贮藏」两组标签是单选
  组，Tab 移到哪一个、回车或空格就选它（方向键不在标签之间移动）；冲突
  提示条是警示（alert），出现时读屏会播报。浅色、深色两套主题下，1280、860、400 三个宽度的文字都在
  4.5:1 以上、图标在 3:1 以上（按实际背景逐项量过）。
- **提示** — 分支栏顶部只有图标的四个操作按钮（获取、拉取、推送、刷新）
  悬停片刻后出提示，键盘把焦点移上去时同样显示；指针移开就收起，鼠标
  点击留下的焦点不会让提示留着。
- **对话框与菜单** — 对话框按内容收高，最高到窗口的 85%；菜单和选项行
  32 高，标题前带一个说明用途的图标。确认框的主操作在右下，「取消」在
  它左边，危险操作是红色描边。
- **网络代理** — 设置页（Paseo 设置 > Git 代理）填写代理地址，
  拉取/推送时注入 `HTTP(S)_PROXY`/`ALL_PROXY`；`git@` SSH 远端可选经
  `nc` 走代理。
- 非 Git 工作区显示友好空态（子目录中也没发现仓库时会注明）；git 报错
  以 toast 展示原文（推送被拒、拉取分叉、连不上远端及「拉取」所列的
  几种拒绝除外）。
- **连不上远端** — 获取、拉取、推送（包括删除远端上的标签）没连上远端
  时，不弹 git 那句「请确认有正确的访问权限」：提示先说「连不上远端
  仓库」和是哪里不通（解析不了主机名、连接被拒绝或超时、SSH 握手前就
  断开、代理连不上、传输中断），再说明这是网络或代理的问题，与密钥权限
  无关。远端收下了连接却一直不回应、到超时（获取/拉取 120 秒，推送 5 分钟
  ——它还要等推送前钩子——读远端标签 30 秒）才被停下时也一样，只是说
  「多半是」：推送前的钩子一个字不输出地跑过 5 分钟也是这个样子。钩子有
  输出时显示钩子的输出。
  密钥被拒（`Permission denied`）、仓库不存在、HTTP 状态码、证书
  不受信任仍显示 git 原文。

## How it works

- Client: a workspace panel (`addWorkspacePanel`, workspace + explorer
  locations) with a top tab bar (日志/改动). It resolves the workspace
  `directory` via `useWorkspace`, asks the daemon what that folder holds
  (`git.repos`), and calls the daemon over typed zod RPC contracts
  (`shared/contracts.ts`). A workspace inside a repository is used as it
  is; a folder that only holds repositories offers them, and the panel
  targets the selected one — the rule that picks the path is
  `client/repos.ts` (pure, tested). Responses for a repository the panel
  has since left are dropped.
- Server: handlers run `git` through the SDK's `execCommand`
  (`server/git-runner.ts`) with `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0`,
  `GIT_EDITOR=true`, and `GIT_SEQUENCE_EDITOR=true`;
  every invocation also carries `-c core.quotepath=false` so non-ASCII
  paths print verbatim. Parsing lives in `server/git-ops.ts` with runner
  injection so tests exercise the real git binary. Repositories nested in
  a plain-folder workspace are found by a `.git` probe two levels deep
  (`server/repo-discovery.ts`) and confirmed by git in `gitRepos`.
  Working-tree changes
  parse `status --porcelain=v1 -z -uall` (double-status files become two
  rows); the sequence state (merge/rebase/cherry-pick/revert) reads `.git`
  bookkeeping files (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
  `rebase-merge`/`rebase-apply`). Proxy settings apply as extra
  environment variables on every git invocation.
- A push the remote refuses (`[rejected] … (fetch first)` /
  `(non-fast-forward)`) and a fast-forward pull that finds the branches
  diverged come back as a measured `BranchGap` (`rejected` / `diverged`)
  instead of git's stderr: the daemon fetches, counts both ways against the
  upstream and reads `pull.rebase`. The refusal is recognised in git's
  complete output — a pre-push hook writing to stderr can push the verdict
  past the four lines a toast keeps. `git.pull` takes a `strategy`;
  merge/rebase run `pull --rebase` / `--no-rebase` with `--autostash` (with
  nothing of ours to replay, that is the plain fast-forward pull below), and
  because git still exits 0 when restoring the autostash conflicts, the
  unmerged paths decide whether the pull really finished. The integrate
  dialog's wording is `client/integrate.ts` (pure, tested).
- A push goes on in the background (`server/push-jobs.ts`): a pre-push hook
  may take minutes, longer than a call into the daemon may wait, so
  `git.push` answers at once with the push still running, and
  `git.push.state` says how it is going and, once it has ended, how it came
  out. The panel asks every second until then, the push button turning, and
  says so once a push has gone on for three seconds; it reports the outcome
  as one call would have, and picks a push still going back up when the
  panel opens on its repository. One push to a repository at a time — one
  asked for while another is going joins it — and what is kept is this
  daemon's own: a push from a terminal, or one started before the plugin was
  reloaded, is not seen. The push gets five minutes (`PUSH_TIMEOUT_MS`)
  where a fetch or a pull gets two; the panel stops waiting a little after.
- What each worktree is doing is read next to its entry in `gitWorktrees`:
  three git processes per worktree, eight worktrees at a time —
  `status --porcelain=v2 --branch` in its folder for the changes it has not
  committed and where its branch stands against its upstream,
  `rev-list --left-right --count` between the main worktree's HEAD and its
  own for the commits each holds that the other lacks, and `log -1` for its
  newest commit. Each is read on its own: one that cannot be made is left
  out (`null`) rather than taking the list down, so a worktree whose folder
  is gone (`prunable`) still lists with its commits, which are read by hash
  from the repository and need no folder. The fields are optional on the
  wire: a daemon still on the previous bundle leaves them out, and the panel
  lists the worktree as it used to. The details dialog reads its two lists
  through the RPCs that take a folder: the commits by `git.log` on the range
  of the two HEADs (by hash, so a name shared with a tag cannot send it
  elsewhere), the changes by `git.changes` with the worktree's path as the
  repository. The wording is `client/worktrees.ts` (pure, tested).
- A fast-forward pull runs `git pull --ff-only` and, only when git refused
  it over uncommitted changes to files the remote also changed, once more
  with `--autostash`; changes elsewhere are never stashed, so their staged
  state survives. The refusals git always words the same way (no upstream,
  detached HEAD, unmerged files, local or untracked files in the way) come
  back in the panel's words, recognised in the whole stderr because a pull
  reports its fetch before anything else; anything else keeps git's verdict
  lines (`verdictLines`). A refusal with words outranks divergence: a merge
  stopped on conflicts is diverged too, and cannot be acted on yet. A remote
  that could not be reached — or had said nothing until the timeout — comes
  before both, and without asking the tracking refs anything: what they
  remember is an earlier fetch.
- Every command's failure goes through `describeError`, which says a remote
  that could not be reached in the panel's words (`unreachableRemote`) before
  falling back to git's first lines: git ends a transport failure with the
  same advice about access rights as a refused key, which sends the user to
  the keys for a dropped connection. Only the transport's own lines count
  (`ssh:`, curl's `unable to access`, `nc` refusing to dial a proxy); an
  access refusal keeps git's words. A remote command (`fetch`, `pull`, `push`,
  `ls-remote`) that the timeout stopped — two minutes; five for a push, which
  also waits for the repository's pre-push hook — execFile's error carries
  `killed` — having printed nothing is said the same way in `runChecked`
  (`remoteWhy` keeps the cause for a sentence that names the remote itself),
  with 多半 rather than 是: a silent pre-push hook looks no different.
- Committing checked files stages them first, which would resolve a
  conflicted file whatever it holds and bypass git's own "unmerged files"
  refusal. So, like 继续, the commit refuses files that are unmerged and
  still carry conflict markers (or are binary); marker-free ones go through.
- The commit graph is rendered from a lane model computed client-side
  (`client/graph.ts`, gitgraph.js-style assignment) and drawn with plain
  RN Views: vertical stubs, rotated diagonals whose height equals the
  lane distance (IDEA shape), merge rings and a HEAD halo. Row pitch and
  lane spacing come from a `GraphGeometry` (`DESKTOP_GRAPH`, the taller
  `PHONE_GRAPH`), so both layouts share one segment model. Segments that
  reach the bottom of a row run one pixel into the next, which keeps a
  lane unbroken on screens with a fractional device scale. Directory
  grouping for file/branch lists lives in `client/filetree.ts` (pure,
  tested), and author identities (name + email, disambiguating a name
  shared by several emails) in `client/identity.ts` (pure, tested).
  Host-scoped proxy settings (`shared/settings.ts`,
  `server/proxy-env.ts`).
- The layout follows the measured panel width, not the window: below
  `PHONE_WIDTH` (480) GitPanel lays the log out for a phone, below
  `NARROW_WIDTH` (640) the branch pane moves into a modal, below
  `STACK_WIDTH` (760) the working-tree tab stacks, below `MEDIUM_WIDTH`
  (860) the author column goes. GitPanel decides and hands one `Metrics`
  down (`client/metrics.ts`, `metricsFor({ phone, density })`, pure and
  tested) through `MetricsContext` and the phone flag through
  `TouchContext` (`client/parts.tsx`); every view takes its type, row and
  icon sizes from `useMetrics()`, so nothing has a size of its own and the
  density switch reaches the whole panel.
- The commit details are one `DetailBody` in two shells
  (`client/CommitDetails.tsx`): the pane under the log where the panel is
  not a phone, and where it is a sheet — with `fill`, so that the message
  and the file list scroll and the row of actions stays. The sheet leads
  its message card with the subject, since its title is one line as the
  log's row was; the pane's title wraps, to three lines. Both show the
  commit picked (`hash`): the details of the one before are not passed off
  as these while these load, and when the read failed nothing opens — the
  log's toast says why.
- The parts come from the repository's `ui-kit/` (buttons, tags, notices,
  dialogs, fields), copied verbatim into `client/kit/`: change `ui-kit/`
  and run `node scripts/sync-ui-kit.mjs --write`, never the copy. Colours
  are derived from the host theme only. Two places are the panel's own:
  `PanelFrame` provides the kit's theme and `GitPanel`, which sits above
  it, makes its palette with `makePalette(theme.colors)` — `useKit()`
  there would return the kit's fallback colours whatever the theme. And a
  dialog on a phone is drawn by the host as a sheet outside the panel's
  React tree, where the panel's metrics are gone (the kit's colours hold
  there by themselves): `Dialog` in `client/parts.tsx` wraps what it shows
  in `InPanel` to give them back, so a dialog of this panel is that
  `Dialog`, never the kit's own.
- The density is a device-scoped setting (`shared/view.ts`,
  `defineSettings`): the panel and the settings screen read and write it
  through `useSettings`, and the server does not register it. A save that
  fails is said under the row in the settings and in a toast in the panel.
- How many reference chips a row shows is decided from what laid out:
  each chip reports its full width once, the row reports the width of the
  line, and `chipsThatFit` (`client/metrics.ts`, pure and tested) folds
  from the end until they fit the room `chipRoom` gives them: their share
  (`CHIP_SHARE`) of the line beside the subject; on a phone's second line,
  what the hash, the author and the time leave once whole (`chipFit` says
  whether a chip then shortens, being cut short already, or asks for room
  by `onCrowded`, and the row drops the time).
- Safe by construction: names typed to be created (branch, tag and worktree
  branch names) are regex-validated before being passed to git, paths always
  travel after `--`, and `execCommand` spawns without a shell. A ref that
  already exists is held to what the repository lists instead: names to
  delete or rename are resolved against git's own list and handed back
  behind `--`, and a ref named by an operation (history scope, checkout,
  merge, rebase, a start point) passes when it fits the character rule or
  when `for-each-ref` lists that very spelling, full or short. So a ref made
  elsewhere — `中文版`, say — works like any other, while nothing unlisted
  reaches the command line: a leading dash is refused outright, and a list
  that cannot be read counts as empty.
- Deleting tags — one from its row or the whole selection — is one request
  (`git.tag.delete.many`; `git.tag.delete` stays for a client still on the
  previous bundle). The daemon lists the tags and keeps only names that are
  there, so a tag goes by its own name whatever its characters and anything
  else is reported as never there. With the remote option the remote is
  cleaned first: `ls-remote --tags` says what it has, `git push <remote>
  :refs/tags/<name>` deletes in batches of 200, and a second `ls-remote`
  confirms — a push the remote refuses in part still exits non-zero after
  deleting the rest. The remote is the current branch's upstream remote,
  else `origin`, else the only one; when nothing picks it, the panel offers
  no option. Remote before local because the Paseo host fetches each
  workspace every three minutes: a tag deleted only locally comes back with
  the next fetch while the remote still has it. Locally, `git tag -d` then
  runs over batches of 200. git resolves every name before deleting
  anything: a tag that is already gone costs the rest nothing (git still
  exits non-zero), while a repeated name makes git give up the whole
  command (2.54), so the names are deduplicated. After a non-zero exit the
  tag lists from before and after the run tell which names were deleted;
  the ones still there — or never there — come back by name in a warning
  instead of a clean success, and a run that deleted nothing fails with
  git's words. What the remote kept is reported the same way, with git's
  reason (`hook declined`) and a note that those tags return with the next
  fetch. The panel deletes by the tag's own name, not by git's disambiguated
  short form (`tags/v1` for a tag sharing a branch's name), which git
  refuses.
- Checking out a local branch goes by the branch's own name. git switches to
  a branch only when it is named that way: `heads/v1`, how the panel lists a
  branch sharing a tag's name, and `refs/heads/v1` both leave HEAD detached,
  which the panel would report as a plain checkout.
- When a refresh cannot load the history of the scoped branch or tag
  because it no longer exists, the scope falls back to 所有分支 instead of
  leaving an empty list under a filter that no longer resolves.

## Requirements

- `git` (>= 2.16 for pathspec stash) on the daemon's PATH. 变基/合并整合
  远端与拉取时的自动贮藏需要 >= 2.27（`pull --autostash` 依赖
  `merge --autostash`）；更旧的 git 上变基/合并报错，拉取则退回为提示
  先提交或贮藏，其余功能不受影响。
- Paseo >= 0.18.2.

## Limits

- 没有编辑器级功能：行内 blame 注解、行号变更标记、资源管理器文件
  着色（Paseo 插件平台没有编辑器装饰 API）。
- 冲突解决为本方/对方二选一 + 继续变基/合并；没有 3-way merge 编辑器。
- Merge diffs use `--first-parent`, not combined diffs.
- Search only covers loaded pages (first 300 by default).
- 作者身份只按已加载的提交判定：翻页加载出同一名字的另一个邮箱后，
  作者列标签与筛选候选随之变化；候选最多列出提交数最多的 12 个身份。
- Push 面板暂未做远端分支选择；推送始终针对当前分支的上游
  （`--force-with-lease` 已在服务端支持，UI 暂未暴露）。
- 分叉整合只针对已有上游的当前分支：没有上游的分支首次推送被拒
  （远端已有同名分支）或强推被拒时仍显示 git 原文。远端新增了与本地
  未跟踪文件同名的文件时，拉取与整合都会被 git 拒绝（拉取点名列出
  文件），需先移走、提交或删除该文件。
- 除两种分叉、连不上远端和「拉取」所列的几种拒绝外，git 报错仍只取
  stderr 的前 4 行：pre-push 等钩子往 stderr 输出较多时，toast 里可能只剩
  钩子输出。连不上远端只认传输层自己打印的行（`ssh:`、curl 的
  `unable to access` 等），在 stderr 的任何位置都认：钩子输出恰好和这些行
  一模一样时也会被当成原因。被超时停下又打印过东西的（多半是钩子）显示
  打印的内容，不说超时。
- 拉取后恢复自动贮藏时冲突，留下的 `autostash` 贮藏条目不会自动清除，
  解决冲突后需在「贮藏」子 Tab 手动删除。
- 标签删除清理的远端是当前分支上游所在的那个，其次 `origin`，再次唯一的
  一个；仓库有多个远端又无从选择时只删本地。只删本地（取消勾选，或没有
  可选的远端）时，远端上还在的标签会在下次获取远端更新时被取回来；远端
  拒绝删除（如 `update` / `pre-receive` 钩子）或访问不了时同样如此，提示
  里会点名。没有推送标签、在远端新建标签的入口。一次最多删除 5000 个
  标签，确认框只列出前 200 个（其余按总数注明）。与分支同名的标签在列表
  里显示为 `tags/名字`（git 短名消歧的结果，对应的分支显示为
  `heads/名字`），删除、检出不冲突。
- 新建分支、标签、worktree 分支时输入的名字只接受字母、数字和
  `._/@+-`。仓库里别处建出来的引用不受这条限制：含中文等字符的分支和
  标签可以照常筛选历史、检出、合并、变基、重命名、删除，也能作为新建
  分支 / 标签 / worktree 的起点，前提是名字与 git 列出的写法一致（照面板
  显示的写）。横线开头的引用（`-x`）只能删除（分支还能重命名），不能检出、
  合并或当起点。
- Cherry-pick 一次一个提交（菜单逐个触发）。
- 多仓库目录一次只展示一个仓库：没有跨仓库的改动汇总，切换列表里也
  不显示各仓库的分支与改动数；只扫两层、最多列出 50 个；工作区目录
  自身是仓库时不扫描其中嵌套的仓库。
- worktree 的改动数与领先 / 落后随面板一起刷新（每 45 秒静默刷新，操作
  后立即刷新），在别处做的改动最多要等这么久才显示；「领先」的基准是主
  worktree 的 HEAD，不是远端的默认分支。详情里最多列出 50 个提交；未跟踪
  的文件没有差异可看（同「改动」页）；详情只读，暂存、提交仍在那个
  worktree 里打开面板来做。

## Development

`npm run typecheck`, `npm test` (real-git fixture repo in a temp dir —
covers status/porcelain v2, for-each-ref with upstream tracking, log
pagination, numstat/name-status -z ordering, checkout failures, tag/branch
management, batch tag deletion (several at once, a tag that is already
gone, nothing deleted, names the repository does not list, repeated names,
batches of 200 and a failed batch not stopping the rest, a tag sharing a
branch's name; against a bare origin: tags brought back by a fetch unless
the remote is cleaned too, a remote that refuses in part or cannot be
reached, which remote gets cleaned, remote batches of 200 cleaned before the
local ones), branch delete/rename/checkout for a branch sharing a tag's
name and for refs made with other characters (history scope, checkout,
merge, rebase and start points, names git does not list, a list that cannot
be read, the RPC contracts' name rules), worktree
operations, changes parsing (double status/conflicts/
rename -z order), stage/unstage round-trips, checked-files commit via
`commit --only`, stash push/list/apply/drop (incl. pathspec), merge/rebase/
cherry-pick conflict flows with continue/abort, reset/revert/rollback,
diff modes with truncation (also against a HEAD still unborn) and the diff viewer's line
parsing (an empty patch, git's file header, lines that look like one), author/committer identity parsing with
same-name grouping, the graph lane + IDEA segment models for both the
desktop and the phone geometry, status ahead/behind counts (behind stays
non-negative although git prints it signed), repository discovery under a
folder of repositories, the workspace-to-repository path rule, a push the
remote refuses because it moved on (and one that fails for any other
reason), pull with rebase/merge (autostash, conflict pauses, a conflicting
autostash restore), a fast-forward pull that parks uncommitted changes
(clean and conflicting restore, a git without `--autostash`), the pull
refusals put in the panel's words, a commit that refuses files still
carrying conflict markers, a remote that cannot be reached from fetch, pull
either way, push and remote tag deletion, a remote that says nothing until
the timeout (against a local port that takes the connection and never
answers; a hook that printed, a local command stopped — both keep their own
words), a pull that must not read a divergence into tracking refs left stale
by a remote it could not reach, and the integrate dialog's wording), and the
panel's own maths, loaded straight into Node: the sizes of the two
densities and the hash column (`tests/metrics.test.mts`, with the folding
of reference chips), the status letter's ink against every status colour
(`tests/colors.test.mts`), and the density setting's schema
(`tests/view.test.mts`).
After editing, `paseo plugin reload git-manager` picks up server changes.

## 参数校验（2026-11 加固）

- 切换/检出（`gitCheckout`）的目标 ref 与提交详情（`gitCommit`）的哈希
  均按白名单校验：拒绝会被 git 解释为选项的值（如 `--output=…`），提交
  哈希要求 4-64 位十六进制；非法输入返回中文错误，不影响正常分支与
  缩写哈希。
- 仓库里已有的引用按 git 列出的名字放行，不再套用新建名字的字符规则：
  删除、重命名分支或标签时，只把仓库列出的名字交给 git，并放在 `--`
  之后（`gitTagDeleteMany`、`gitBranchDelete`、`gitBranchRename`），别的
  名字到不了 git；筛选历史、检出、合并、变基和作为新建的起点时，名字
  要么符合那条字符规则，要么与 git 列出的完整名或短名一字不差。横线开头
  的拼法一律拒绝，引用表读不出来时按不认识处理；校验先于任何操作。
