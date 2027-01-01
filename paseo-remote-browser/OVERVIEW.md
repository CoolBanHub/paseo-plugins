# 远程浏览器（remote-browser）

在 Paseo 工作区里打开一个「远程浏览器」面板，实时观看并操作运行 Paseo 守护进程的这台电脑上的真实 Chrome / Ego；AI 会话也可以通过 `remote_browser` 工具直接打开网页、读取页面、点击和填表。

## 做什么

- **观看与操作真实浏览器**：工作区面板里显示这台电脑上的 Chrome 画面，支持多标签、地址栏、前进后退刷新、鼠标点击拖拽、滚轮、键盘与中文输入、粘贴复制、网页弹窗、文件上传和下载。直接使用浏览器里的网站登录态，不复制 Cookie 或密码库。
- **三种接入方式**：接入用户正在运行的 Chrome（Chrome 144+ 在本机开启远程调试后，需要本机主人处理 Chrome 的允许提示）；打开 AI 专用浏览器（独立的持久 Chrome 配置，登录一次后一直保留，AI 可自行打开，不需要确认）；打开独立演示浏览器（每次新建空白配置，断开时关闭）。
- **AI 浏览器工具**：插件向交互式会话注入 `remote_browser` 工具。AI 可以 `open` 打开页面、`status` 读取连接、`tools` 查看工具目录、`call` 调用 Chrome DevTools MCP 1.13.0 的 33 项工具及页面/文件补充工具（DOM 快照、语义点击、坐标点击、拖拽、输入、表单、上传下载、脚本、控制台、网络、截图、性能分析等），`profiles` 查看登录身份，`close` 关闭浏览器。
- **自动打开面板**：AI 在自己的工作区运行 `open` 时，插件会事件通知已连接的客户端，自动打开该工作区的「远程浏览器」标签（不支持事件的老客户端可从工作区标签栏或命令中心打开）。

## 怎么工作

- 插件服务端管理一个浏览器租约和一个本机 helper 子进程。helper 来自插件内置的 `runtime/` 目录（team-work 中独立 `remote-browser` 包的 `src/` 与观看页 `viewer.html`），绑定进程内只监听 `127.0.0.1` 随机端口，所有 HTTP 请求要求一个随机的 48 位十六进制会话令牌。
- 令牌只留在插件服务端。客户端通过插件 RPC 转发白名单内的 helper 路由（`/state`、`/poll`、`/bridge-viewer`、`/action`、`/connect`、`/tools/call` 等）；观看页运行在沙箱 iframe 中，通过 `postMessage` 与宿主面板通信，收不到令牌，也访问不了其他地址。
- 面板以约 60ms 间隔最多并发 3 个 `/poll` 请求拉取状态和 JPEG 页面帧；后台或隐藏时降频，窗口获得焦点时立即恢复。输入事件按顺序批量转发，对话框答复可以越过被阻塞的输入。
- 一个租约同时只服务一个工作区：同一工作区的多个面板与 AI 会话共享同一个浏览器；另一个工作区会被拒绝，直到原租约释放。没有面板或 AI 活动 15 分钟后自动释放；面板全部关闭时若 AI 仍持有则保留；插件重载或停止会销毁 helper 子进程。
- helper 启动时自动读取这台电脑 Chrome / Ego 的登录身份目录：默认 AI 身份在 `dedicated-profile`，其他 Chrome 身份在 `chrome-profiles/<名字>`，Ego 身份在 `ego-profiles/<名字>`，每个身份是一个独立浏览器数据目录。`remote_browser` 的 `open` 默认打开 AI 专用身份；`profile` 指定身份名；没有指定且存在多个身份时返回 `choose_profile` 让 AI 询问用户；新的名字会新建身份，需要用户在该身份里登录一次。

## 环境要求

- Paseo >= 0.18.2。
- Node >= 24.0.0（插件服务端和 helper 使用 Paseo 守护进程自带的 Node；Paseo 0.23.2 内置 Electron 的 Node 为 24.23.0）。Node 版本不足时 `remote_browser` 和面板会返回明确的启动错误。
- 本机安装 Google Chrome；接入正在运行的 Chrome 需要 Chrome 144+ 并在 `chrome://inspect/#remote-debugging` 开启远程调试；Ego Lite（macOS）可用于 `browser: "ego"` / `"ego-existing"`。
- 插件依赖 `chrome-devtools-mcp` 1.13.0（清单声明 `build`，安装或更新时执行 `npm ci --omit=dev --ignore-scripts` 安装到插件目录）。开发时也可使用本机已装的依赖。
- 面板画面只在桌面客户端（Electron / 浏览器界面）显示；手机或原生 App 会显示请在桌面客户端打开的提示。
- 支持在 macOS、Windows、Linux 上运行 Paseo 守护进程的电脑上工作。Chrome / Ego 路径沿用运行时默认查找，可用 `REMOTE_BROWSER_CHROME`、`REMOTE_BROWSER_EGO`、`REMOTE_BROWSER_PROFILE`、`REMOTE_BROWSER_EGO_PROFILE`、`REMOTE_BROWSER_DEDICATED_PROFILE`、`REMOTE_BROWSER_CHROME_PROFILES`、`REMOTE_BROWSER_EGO_PROFILES` 覆盖。

## 面板与入口

- 工作区标签「远程浏览器」（同时在 Explorer 面板条中可用）；命令中心条目「远程浏览器：打开面板」。
- 面板顶部细标题栏显示「远程浏览器」和连接阶段；下方是远程浏览器观看页：左侧垂直标签栏，顶部地址栏与后退/前进/刷新，连接对话框（接入已登录 Chrome / 打开 AI 专用浏览器 / 打开独立演示 / 断开连接），右上 `⋮` 抽屉（暂停画面、重新连接、断开连接、AI 工具状态与历史、发送文字、文件传输）。
- 连接失败或组件异常时面板显示错误与「重新连接」；重试会重新建立租约并重新加载观看页。

### AI 工具

工具名：`remote_browser`（由 `agent.open.before` 仅在交互式会话中注入，并附带一段简短系统提示）。

```json
{"command":"open","url":"https://example.com/"}
```

- `open`：默认打开这台电脑的 AI 专用 Chrome；可带 `url`、`profile`、`browser`（`dedicated` / `existing` / `ego` / `ego-existing`）。带 `url` 时空白标签页会直接导航，否则新开标签页。连接需要等待时最多等待 60 秒，返回 `connectionId` 和目标标签的 `targetId`、`url`、`title`。在 macOS 上读取系统空闲时间，当这台电脑连续 2 分钟没有键盘鼠标输入时，`existing` / `ego-existing` 会自动改用这台电脑自己的 Chrome / Ego 并在返回消息里说明原因，避免无人处理的 Chrome 允许提示卡住；其他系统或读不到空闲时间时视为有人在，不会自动切换。
- `status`：读取当前连接状态；未打开时返回 `not_open` 和下一步提示。
- `tools`：返回完整工具目录（33 项 Chrome DevTools MCP 工具加页面/文件补充工具）。
- `call`：`{"command":"call","connectionId":"<当前连接>","name":"<工具>","arguments":{...}}`，传入 `targetId` 而不是 `pageId`；旧连接的 `connectionId` 在重连后会被拒绝。
- `profiles`：列出 Chrome / Ego 的登录身份。
- `close`：关闭当前工作区的浏览器。

## 数据、权限与传输

- 数据目录：`~/.paseo/plugin-data/remote-browser`（遵循 `PASEO_HOME`）。包含 `dedicated-profile/`、`chrome-profiles/`、`ego-profiles/` 等登录身份目录，以及每个租约一个子目录，存放 `agent-session.json`、`runtime.json`、下载、上传和导出的文件。超过 7 天未用的旧租约子目录会在启动时清理。
- 只读取 Chrome 配置目录里的 `DevToolsActivePort` 来找到调试端点；不读取、复制或上传 Chrome 的 Cookie、密码库和个人配置。AI 专用浏览器是由 helper 启动的独立配置目录，helper 只结束自己启动的浏览器进程；接入用户正在运行的 Chrome 时，断开只释放调试连接，不关闭 Chrome 或用户的标签页，也不会回滚已经完成的网页操作。
- 所有浏览器流量只走本机回环地址；插件不连接任何托管服务或 Team Work 后台，也不上报遥测。`chrome-devtools-mcp` 的使用统计和更新检查已关闭。
- 单次插件 RPC 传输上限 24MB；观看页上传一次最多 12 个文件、共 16MB；AI `download_file` 把已完成下载复制到租约目录的 `artifacts/` 并返回路径，`/artifact` 只允许读取 `artifacts/` 下支持的文件类型且拒绝符号链接逃逸。
- 插件是运行在守护进程上的受信代码，沿用 Paseo 的插件 RPC 鉴权：能调用该插件 RPC 的客户端就相当于能操作这台电脑上的浏览器。不要把守护进程权限授予不受信任的客户端。复制到系统剪贴板只在用户刚在面板里操作过（浏览器用户激活窗口内）才允许。

## 已知限制

- 每台守护进程主机同一时间只有一个浏览器连接，且只属于一个工作区；多个工作区同时需要浏览器时请先关闭当前工作区的浏览器。
- 画面是经插件 RPC 轮询传输的 JPEG 帧流，不是嵌入式浏览器引擎；高刷新内容会有延迟，帧率受轮询并发限制。页面尺寸不随面板改变而去调整用户自己 Chrome 的窗口；AI 专用浏览器也不会被 resize。
- 只支持 Google Chrome（144+ 可接入已运行实例）和 macOS 上的 Ego Lite；Firefox、Safari、Edge、手机浏览器等未适配。
- Chrome 原生权限提示、系统权限、密码管理器、证书选择等浏览器外界面不能由面板或 AI 远程控制，需要本机主人处理；接入用户自己正在运行的 Chrome / Ego 时每次连接都会显示 Allow 提示。
- 观看页的连接对话框默认使用 `默认` 身份打开 AI 专用浏览器；要使用或新建其他 Chrome 登录身份，请让 AI 用 `profile` 参数调用 `remote_browser` 的 `open`。
- 面板的自动打开依赖客户端支持插件面板事件订阅和 `openPanel`；较老的客户端需要手动从工作区标签栏或命令中心打开。
- AI 工具依赖宿主 Paseo 支持插件 `agent.open.before` 的 tools 与 appendSystemPrompt 注入；只对交互式会话生效，历史回放会话不注入。
- 插件重载或停止时 helper 子进程会被销毁：接入的 Chrome 与标签页继续保留，由 helper 启动的 AI 专用 / 演示浏览器会被关闭。

## 验证

- 自动检查：在插件目录运行 `npm run typecheck` 与 `npm test`。测试覆盖 RPC 路径白名单、轮询并发与顺序、租约按工作区隔离与释放、真实内置 runtime 回环启动并返回观看页、AI `open`/`status`/`tools`/`call`/`close` 流程、身份选择与无人值守回退、`agent.open.before` 注入以及工具错误返回。
- 真实客户端验收：在隔离的 Paseo 实例中加载本插件，插件状态为 `running`，工作区面板能打开，观看页经插件 RPC 加载；截图工具在 1280 / 400 宽、浅色 / 深色主题下拍摄 4 张且无问题（见 `scripts/ui-shots/tours/paseo-remote-browser.mjs`）。尚未验证项：命令中心入口手动点击、真实 Chrome 画面推流、Chrome 原生允许提示、文件上传下载与 AI 在真实页面上调用工具需要在本机 Chrome 上人工验收。
