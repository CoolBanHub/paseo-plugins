# paseo-plugins

Paseo 插件集合：把本地编码智能体注册为 [Paseo](https://github.com/getpaseo) 的原生 provider，或为 Paseo 工作区补充新的面板——智能体与 Claude Code、Codex 等并列出现，可以发起会话、发送 prompt、查看时间线（推理、工具调用、回复）、应答权限确认，并在 Paseo 内切换模型与模式。

## 插件一览

| 目录 | 插件 ID | 说明 | 额外依赖 |
| --- | --- | --- | --- |
| [`paseo-dsh/`](paseo-dsh/) | `dsh` | 通过 dsh 的 ACP 接口（`dsh --profile acp`）把 DeepSeek 编码智能体 [dsh](https://www.npmjs.com/package/@deepseek-ai/dsh) 接入 Paseo：独立切换 Agent 模式（标准 / PTC / 极简 / 创造）与权限预设，PTC 模式下每个子工具调用都展开为独立时间线行，工具读取的图片直接显示在时间线里；输入框的 Features 面板里可按会话开关「注入 Skills」，并在 Skills 列表里查看、逐个启停 skills | dsh（装有 DeepSeek Harness 桌面应用时优先用它自带的，其次全局 / npx 缓存 / `DSH_BIN`）、DeepSeek 账号、Node 版本见环境要求 |
| [`paseo-git/`](paseo-git/) | `git-manager` | IDEA 风格的 Git 面板：左侧分支 / 标签 / Worktree 树，右侧提交图谱（车道着色、合并斜线、徽章）与提交详情，筛选条（分支 / 作者 / 日期 / 路径 / 文本），fetch / pull，以及可配置的网络代理设置 | `git` 在 PATH 上 |
| [`paseo-zcode/`](paseo-zcode/) | `zcode` | 通过本地 `zcode app-server --stdio` 协议把 ZCode（GLM）接入 Paseo，会话与桌面端共享，工具读取的图片直接显示在时间线里；附带智谱 Coding Plan 配额的用量展示，以及可选的额度用完自动切换账号（默认关闭）；同一个人配了几个 Coding Plan 账号时，模型列表里的「自动/GLM-x」由插件按剩余额度代选账号，不用自己挑；输入框的 Features 面板里可按会话开关「注入 Skills」，并在 Skills 列表里查看、逐个启停 skills（逐个启停写入 ZCode 配置，桌面端同步生效） | macOS + ZCode 桌面端（`zcode login`）；Coding Plan 以 API Key 接入 |
| [`paseo-lark-bot/`](paseo-lark-bot/) | `lark-bot` | 飞书群机器人接入 Paseo：按会话绑定 provider，群里 @ 机器人（或单聊直发）即由对应智能体处理并以话题回复返回；支持话题内命令、进度卡片、附件回传、定时任务、可配置的完成 @ 提醒、按会话生效的 `/remember` 纠正记忆、限时只读的访客协作，话题闲置超过 24 小时自动归档智能体（默认值，可设；再用时自动恢复），以及把群话题登记到多维表格的问题跟踪台账（未 @ 也采集，验收/发布分离，可按会话把话题聊天全文同步进记录），权限请求默认只在 Paseo 内处理，可选用通知到群 | `lark-cli`（长连接事件订阅 + 机器人入群，详见 OVERVIEW） |
| [`paseo-claude-models/`](paseo-claude-models/) | `claude-models` | 把自有 API Key 的模型（DeepSeek、GLM、Kimi、通义千问及任意 Anthropic / OpenAI 兼容端点）注入 Claude provider 的模型选择器：会话经内置本机代理桥按所选模型路由到对应厂商，Anthropic 协议直通、OpenAI Chat 协议自动转换 | 各厂商 API Key（或自建 vLLM / Ollama 等端点）、Claude provider 可用 |
| [`paseo-token-usage/`](paseo-token-usage/) | `token-usage` | 给 Paseo 内置的 Claude Code 和 Codex 会话加上「Token 用量」时间线行，和 ZCode、dsh 会话里的那一行一样：每次模型请求记一行输入、缓存读写、输出和生成速度。在 Paseo 和 provider 的命令之间挂一个透明的计数进程读出来，两个 provider 各有开关 | macOS / Linux；Claude、Codex provider 可用；按本地目录添加 |
| [`paseo-agent-badges/`](paseo-agent-badges/) | `agent-badges` | 在侧边栏每个工作区标题下方那行按状态显示这个工作区里 agent 的数量：运行中、待查看、待处理、出错各一个徽章。「待查看」数的是跑完了一个回合、还没人点进去看的会话（宿主自己的未读标记，看过就消失）。一个工作区有多个 agent 时，工作区自己的状态只跟着根 agent 走，有一个在跑就显示「进行中」，看不出其他的早跑完了；有了徽章一眼能看出几个在跑、几个在等你看。只读 Paseo 应用已有的 agent 状态，不发请求、没有服务端逻辑；不到两个 agent 的工作区不显示 | — |
| [`paseo-agent-identity/`](paseo-agent-identity/) | `agent-identity` | 给每个 agent 加一个 Paseo 原生工具 `agent_whoami`（agent 看到的是 `mcp__paseo__agent_whoami`），返回调用者自己的 Paseo 身份：agentId、workspaceId、parentAgentId、provider、cwd、title。Paseo 不给 agent 注入 `PASEO_AGENT_ID`，ZCode 的会话协议又没有按会话传 env 的入口，agent 以前只能按标题在列表里猜自己是谁；这个工具经 Paseo 按 agent 下发的 MCP server 进入会话，ZCode、dsh 等 provider 通用。只注册一个 `agent.open.before` 钩子，没有界面 | — |
| [`paseo-remote-browser/`](paseo-remote-browser/) | `remote-browser` | 在 Paseo 工作区面板里观看并操作运行守护进程这台电脑上的真实 Chrome / Ego：多标签、地址栏、鼠标键盘、中文输入、弹窗、上传下载；可直接接入这台电脑已登录的 Chrome，或使用保留登录、无需确认的 AI 专用 Chrome 配置；同时给交互式会话注入 `remote_browser` 工具，让 AI 打开页面、读 DOM、点击填表、截图并分析控制台与网络 | Node >= 24.0.0、Google Chrome（接入已运行 Chrome 需 144+）、Ego Lite（可选） |
| [`paseo-generative-ui/`](paseo-generative-ui/) | `generative-ui` | 生成式 UI：回复里出现的 `paseo-ui` 代码块会被 Paseo 就地画成可交互的界面（图表、带滑块的模拟器、并排对比、界面草稿），跟随主题；界面上的操作可以变成发给智能体的追问，发送前先把原文给用户看；界面能记住用户调过的参数。插件往会话的系统提示词追加一段格式说明，内置的 Claude Code、Codex 会话因此会自己用这种写法（`zcode`、`dsh` 这类插件 provider 目前不转发追加的说明，要在提问里告诉模型写法）。界面在宿主的隔离帧里运行：不能 fetch、不能跳转，脚本库只允许从固定 CDN 加载（可关）。只有一个代码块渲染器和一个设置页 | 桌面 App 和手机 App >= 0.23.0 |

每个插件目录内都有各自的 `OVERVIEW.md`，详细说明架构、能力边界、环境要求与已知限制。

## 环境要求

下表从各插件的 `paseo-plugin.json` 和 `package.json` 生成，CI 会检查是否过期。Paseo 要求表示声明的宿主兼容范围；开发 SDK 版本不代表已在所有宿主版本上完成实测。额外 Node 要求用于以 npm 方式安装的 dsh 子进程（DeepSeek Harness 桌面应用自带运行时），其他插件使用 Paseo 宿主运行时。

<!-- plugin-requirements:start -->
| 目录 | 插件 ID | 显示名称 | Paseo 要求 | 开发 SDK | 额外 Node 要求 |
| --- | --- | --- | --- | --- | --- |
| [paseo-agent-badges/](paseo-agent-badges/) | `agent-badges` | Agent 状态徽章 | `>=0.18.2` | `0.18.2` | — |
| [paseo-agent-identity/](paseo-agent-identity/) | `agent-identity` | Agent 身份（whoami） | `>=0.18.2` | `0.18.2` | — |
| [paseo-claude-models/](paseo-claude-models/) | `claude-models` | Claude 自定义模型 | `>=0.18.2` | `0.18.2` | — |
| [paseo-dsh/](paseo-dsh/) | `dsh` | dsh (DeepSeek) | `>=0.18.2` | `0.18.2` | `>=22.15.0` |
| [paseo-generative-ui/](paseo-generative-ui/) | `generative-ui` | 生成式 UI | `>=0.18.2` | `0.23.2` | — |
| [paseo-git/](paseo-git/) | `git-manager` | Git 管理 | `>=0.18.2` | `0.18.2` | — |
| [paseo-lark-bot/](paseo-lark-bot/) | `lark-bot` | 飞书机器人 | `>=0.18.2` | `0.18.2` | — |
| [paseo-remote-browser/](paseo-remote-browser/) | `remote-browser` | 远程浏览器 | `>=0.18.2` | `0.18.2` | `>=24.0.0` |
| [paseo-token-usage/](paseo-token-usage/) | `token-usage` | Claude / Codex Token 用量 | `>=0.18.2` | `0.18.2` | — |
| [paseo-zcode/](paseo-zcode/) | `zcode` | ZCode（GLM） | `>=0.18.2` | `0.18.2` | — |
<!-- plugin-requirements:end -->

各插件自身的其他依赖与限制见上表及对应 `OVERVIEW.md`。

## 安装

前提：守护进程开了插件（Paseo 设置 > Plugins > Enable plugins；插件是不受沙箱限制的受信代码），守护进程和 App 都满足上表的 Paseo 要求；`generative-ui` 另外要求 App >= 0.23.0。插件 ID 分别为 `dsh`、`git-manager`、`zcode`、`lark-bot`、`claude-models`、`token-usage`、`agent-badges`、`agent-identity`、`generative-ui`、`remote-browser`。

### 从 GitHub 安装

每个插件是本仓库的一个子目录，用 `git:<owner>/<repo>:<目录>` 安装，插件 ID 取自目录里的 `paseo-plugin.json`。除 `dsh`、`remote-browser` 外插件只依赖 Paseo 宿主提供的库，守护进程不需要 npm；`dsh` 自带第三方依赖（`@agentclientprotocol/sdk`、`yaml`），`remote-browser` 自带 `chrome-devtools-mcp` 运行时依赖，两者清单里声明了 `build`，安装和更新时守护进程会跑 `npm ci --omit=dev --ignore-scripts`，PATH 上要有 npm：

```bash
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-dsh              # dsh
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-git              # git-manager
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-zcode            # zcode
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-lark-bot          # lark-bot
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-claude-models    # claude-models
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-token-usage      # token-usage
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-agent-badges      # agent-badges
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-agent-identity    # agent-identity
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-remote-browser    # remote-browser
paseo plugin install git:CoolBanHub/paseo-plugins:paseo-generative-ui     # generative-ui
paseo plugin ls    # 每个都应是 running
```

加 `--ref <分支 | tag | commit>` 固定跟踪的版本，不指定就跟 `main`。

安装和更新由守护进程执行 `git clone`，读的是 git 自己的配置，**不走系统代理**。到 GitHub 不稳的网络（装到一半超时、`Failed to connect to github.com port 443`）给 git 单独配一条，只对 github.com 生效：

```bash
git config --global http.https://github.com.proxy http://127.0.0.1:7897   # 换成本机代理端口
```

### 更新

```bash
paseo plugin update --all --check          # 只看哪些有新提交，不动手（要带 --all 或指定 ID）
paseo plugin update git-manager            # 更新一个
paseo plugin update --all                  # 全部
paseo plugin update git-manager --ref v1   # 改跟别的分支 / tag / commit
```

更新会自动重启插件，不用 reload；`zcode` 重启会断开进行中的 ZCode 会话，挑空闲时更新。Paseo 把托管安装的目录记在 `config.json` 的 `plugins.<id>.path` 里，更新时先启动新版本、再改这个路径、最后删旧目录——需要读自己目录的插件（`token-usage`、`zcode`、`dsh`、`remote-browser`）都按这个时序处理了，更新后不用手动 reload。

### 按本地目录安装

要改代码、提 PR 的走这条路：克隆后把插件目录按路径添加，改动用 `git pull` 拉下来再 `paseo plugin reload <id>`。本地目录安装的插件 `paseo plugin update` 不管，它只看 Git / npm 来源。

```bash
git clone https://github.com/CoolBanHub/paseo-plugins.git
paseo plugin install /绝对路径/paseo-plugins/paseo-git
```

同一个插件 ID 只能用一种方式装着。从本地目录换成从 GitHub 安装，先 `paseo plugin remove <id>`，这会连带删掉该插件已保存的设置。

## 开发

开发与 CI 使用根目录 `.node-version` 固定的 Node 版本。GitHub Actions 在 push、PR 和手动触发时，先校验元数据，再自动发现所有插件并分别检查：`npm ci` → `npm run typecheck` → `npm test`。

每个插件是独立的 npm 包，在各自目录内安装依赖并开发：

```bash
cd paseo-dsh   # 或 paseo-git / paseo-zcode / paseo-lark-bot / paseo-claude-models / paseo-token-usage / paseo-agent-badges / paseo-agent-identity / paseo-remote-browser / paseo-generative-ui
npm install
npm test          # 回归测试（git 插件使用临时目录内的真实 git 仓库作为 fixture）
npm run typecheck # TypeScript 检查
```

每个插件的版本在自己的 `package.json` 的 `version`（目前都是 0.1.0），锁文件跟着同步，`node scripts/check-metadata.mjs` 会检查；有行为变化就升一位。Paseo 的插件清单没有版本字段，从 GitHub 安装的更新按提交跟踪，不看版本号。

类型检查包含 `.ts`、`.tsx` 和 `.mts`，也覆盖 dsh 的手动诊断脚本；ZCode 现有 `.cjs` 测试继续通过 `npm test` 执行，尚未纳入静态类型检查。CI 使用 mock、临时文件和本机回环服务，不执行需要真实账号的诊断脚本，也不代表完成了真实 Paseo 客户端验收。

在根目录运行 `node scripts/check-metadata.mjs` 可检查插件 ID、显示名称、版本与锁文件声明、打包入口以及 OVERVIEW 环境要求；修改元数据后运行 `node scripts/check-metadata.mjs --write` 更新上面的环境表。校验器的回归测试通过 `node --test scripts/*.test.mjs` 执行。

插件界面的字号、尺寸、颜色和基础组件共用根目录的 `ui-kit/`（规范见 [`ui-kit/README.md`](ui-kit/README.md)）。每个插件目录里的 `client/kit/` 是它的原样拷贝：改组件改 `ui-kit/`，再运行 `node scripts/sync-ui-kit.mjs --write` 同步；`--check` 发现拷贝与源不一致会报错，`node scripts/check-ui-rules.mjs` 检查已接入的插件有没有绕开组件库自己写颜色、字号和图标，以及同一组按钮是不是最多一个主按钮、大小一致。这两条 CI 都会跑。一个插件是否已接入，看它目录下有没有 `client/kit/`。

插件界面的验收截图用共用的截图工具：`node scripts/ui-shots.mjs run --base main` 会在一个隔离的 Paseo 实例里把各插件的画面在多种宽度和主题下各拍一遍（改动前后各一次），读页面文字找问题，并生成左右并排的对比页；在用的 Paseo 不受影响。怎么用、怎么给插件写导览见 [`scripts/ui-shots/README.md`](scripts/ui-shots/README.md)。

行为改动的提交或 PR 说明应记录自动检查结果、真实客户端操作和结果，并明确列出尚未验证项；需要截图时可放入已忽略的 `artifacts/acceptance/日期-主题/` 目录。要让 CI 阻止不合格的远端合并，还需在 GitHub 分支规则中将对应检查设为必需。

仓库带了 git 钩子，默认不启用。启用一次即可，各工作树共用（每个工作树用的是它自己检出的那份 `.githooks/`）：

```bash
git config core.hooksPath .githooks
```

启用后，提交前会拦下这次提交新加的合并冲突标记和指向国内镜像地址的 `package-lock.json`，不到一秒；确实要跳过这一次用 `SKIP_GIT_HOOKS=1`。推送前不自动检查（以前会，一次推送碰到多个插件要等一两分钟，已去掉）：该跑的 `npm run typecheck`、`npm test` 和根目录检查由写代码的人在推送前自己跑完，CI 在推送后兜底。

检查做什么在 `scripts/hooks.mjs` 开头的注释里。

修改插件后，在 Paseo 中执行 `paseo plugin reload <插件ID>` 重新加载：

- `git-manager`：直接 reload 即可；
- `dsh`：每个会话对应一个 `dsh --profile acp` 子进程，reload 会中断进行中的 dsh 回合；会话由 dsh 持久化，重新打开可接着聊。建议避开活跃会话；
- `lark-bot`：reload 会重启事件监听并中断所有进行中的轮次等待，不影响 Paseo 里已有的智能体会话；
- `claude-models`：reload 会重启本机代理桥（自动恢复端口与路由），建议避开正在流式输出的自定义模型会话；
- `token-usage`：reload 只重启插件进程，不断 Claude / Codex 会话；开着的会话从 reload 后的下一回合起继续记 Token 用量；
- `agent-badges`：reload 只重启插件进程，不影响任何会话；
- `agent-identity`：reload 只重启插件进程；它带 `agent.open.before` 钩子，Paseo 会让每个打开的 agent 在各自的下一回合前重新打开一次，进行中的回合不会被打断；
- `generative-ui`：reload 只重启插件进程；它同样带 `agent.open.before` 钩子，Paseo 会让每个打开的 agent 在各自的下一回合前重新打开一次，进行中的回合不会被打断；设置页的改动不用 reload；
- `remote-browser`：reload 会结束远程浏览器 helper 子进程并释放当前租约；接入的 Chrome 及其标签页继续保留，helper 启动的 AI 专用 / 演示浏览器会关闭；每个交互式会话在下一回合前重新注入 `remote_browser` 工具；
- `zcode`：reload 会断开所有进行中的 ZCode 会话，建议使用 `npm run reload:check` 检查存活智能体、`npm run reload` 安全重载（有智能体运行时、或找不到任何 ZCode 智能体无法确认状态时都会拒绝重载，后者需手动确认后直接 reload）。

文档、测试或开发脚本的改动不需要 reload。

## 仓库结构

```
paseo-plugins/
├── paseo-claude-models/ # 自定义模型注入插件（claude-models）
├── paseo-dsh/    # dsh (DeepSeek) provider 插件
├── paseo-git/    # Git 管理面板插件（git-manager）
├── paseo-lark-bot/    # 飞书群机器人插件（lark-bot）
├── paseo-token-usage/  # Claude / Codex 会话的 Token 用量行（token-usage）
├── paseo-agent-badges/  # 侧边栏工作区行上的 Agent 状态徽章（agent-badges）
├── paseo-agent-identity/  # agent 自报 Paseo 身份的 agent_whoami 工具（agent-identity）
├── paseo-generative-ui/  # 回复里的 paseo-ui 代码块画成可交互界面（generative-ui）
├── paseo-remote-browser/  # 真实 Chrome 远程浏览器面板与 AI 工具（remote-browser）
├── paseo-zcode/  # ZCode (GLM) provider 插件
└── ui-kit/       # 各插件共用的界面规范与组件（拷贝进各插件的 client/kit/）
```
