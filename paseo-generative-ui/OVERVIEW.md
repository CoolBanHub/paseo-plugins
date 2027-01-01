# paseo-generative-ui

让智能体在回复里直接写出可交互的界面。Claude、Codex、dsh、ZCode，以及任何在这台宿主上打开的会话，都可以在回复里放一个 `paseo-ui` 代码块，Paseo 把它原地画成一个可以操作的界面：图表、带滑块的模拟器、并排对比、界面草稿。界面上的操作可以反向变成发给智能体的消息，由用户确认后发送。

## 解决什么问题

模型原来只能用文字和 Markdown 表格回答。要让人「看见」一个关系、「试一试」一组参数，只能把文件写到工作区再让人打开，或者口头描述。这个插件给模型一种直接在对话里画界面的写法，并把画出来的界面关在宿主的隔离帧里，交互可以回到模型。

## 怎么工作

### 模型侧：一段格式说明

- 守护进程在 `agent.open.before` 钩子里，把格式说明追加到会话的系统提示词（`appendSystemPrompt`）。它不保存在 agent 上，每次打开会话追加一次；设置页可以整体关掉。
- 说明能否到达模型取决于 provider：内置的 Claude Code 和 Codex 由守护进程直接追加；zcode、dsh 这类由插件注册的 provider 要自己把会话配置里的 `systemPrompt` 交给各自的运行时，而本仓库的 `paseo-zcode`、`paseo-dsh` 目前都不读这个字段，所以它们的会话收不到说明（实测 ZCode 会话的模型输入里没有这段文字）。在这样的会话里，模型仍然能显示别处写出的 `paseo-ui` 块，只是不会自己用；要它用，得在提问里把写法告诉它，或让对应的 provider 插件转发 `systemPrompt`。
- 说明教模型：写一个 ```` ```paseo-ui ```` 代码块，内容是 HTML 片段（不含 html / head / body），首行可以写 `<!--paseo-ui title="标题"-->`；不能 fetch；脚本库只能从 jsdelivr、unpkg、cdnjs、esm.sh 用 `<script src>` 引，字体只从 fonts.googleapis.com；颜色只用给定的 CSS 变量；交互通过 `window.paseoUi` 回传。完整文案是 `shared/protocol.ts` 的 `SYSTEM_PROMPT`，测试钉住它提到的每个名字。

### 渲染侧：代码块渲染器加宿主的隔离帧

- 客户端用 `addCodeBlockRenderer` 接管 `paseo-ui` 代码块。代码块还没闭合时显示「正在生成界面…」，闭合后挂宿主的 `HtmlFrame`。
- `HtmlFrame` 是宿主给「模型写的 HTML」准备的隔离帧：`sandbox="allow-scripts"`、不透明源，没有存储、Cookie、弹窗、表单和下载，跳转被宿主拦下；CSP 只放行设置里允许的 CDN 源，`connect-src` 为空。
- 文档由 `client/shell.ts` 拼：主题变量（11 个宿主色加 6 个系列色）、一份小的样式表（`.paseo-card`、`.paseo-btn` 等基础类）、桥脚本、初始状态，然后是模型写的片段原文。主题切换只给帧发一条消息，不重载界面。
- 桥 `window.paseoUi` 提供 `sendFollowUp({ prompt, title })`、`setWidgetState({ model, view })` 与 `widgetState`、`openExternal(href)`、`theme` 与 `onTheme(callback)`。它只会 `postMessage`，没有任何宿主能力。
- 界面发来的每条消息先过 `client/bridge.ts` 的 `parseInbound`：追问最长 8000 字，标题最长 120 字，状态最大 16 KiB，外链只收 http(s)。
- 追问默认先弹对话框展示将发送的原文，确认后 `agents.ref(agentId).send(…, { activeTurnBehavior: "queue" })`。消息是界面写的 prompt，加一句来源说明，再加（有则）界面保存的 `model` 状态，并标明当作数据。界面不在任何会话里（拿不到 agentId）时，`sendFollowUp` 直接失败。
- 控件状态按「agent 加片段」哈希成 16 位的键，存在守护进程一侧的 `~/.paseo/plugin-data/generative-ui/widget-states.json`：每条最多 16 KiB，最多 300 条，最旧的先淘汰，原子写。片段改了一个字就是另一个界面，状态从头开始。

## 使用

1. 装好插件后开一个会话，直接让它「画个图」「做个能拖滑块的小工具」「把这个界面的草稿画出来」。
2. 回复里的界面可以直接操作。界面上让智能体继续的动作会先弹出确认，看清楚要发送的内容再点「发送」。
3. 标题栏右侧的「查看源码」展开模型写的原始片段。

## 安全边界

界面是模型写的，可能被对话里的内容带偏，所以宿主一侧的限制不依赖模型自觉：

- **隔离帧**：界面拿不到 Paseo 的 DOM、Cookie 和存储，不能跳转、弹窗、提交表单或下载；网络只到白名单 CDN，不能 fetch。
- **不能悄悄发消息**：追问必须经过展示原文的确认对话框（设置里可以关）；`model` 状态只作为标明来源的数据附在消息里。
- **外链**：只收 http(s)，经宿主的 `openExternalUrl` 打开。
- **嵌入的内容关不掉自己的脚本**：写进文档的状态和标题里的 `<` 一律转义。

## 能力边界与已知限制

- 对话里的代码块渲染器要 App >= 0.23.0（清单里的 `requirements.app`），守护进程只要 Paseo >=0.18.2。手机端 App 同样要 App >= 0.23.0，尚未实测。
- 渲染只看文本：任何 provider 的回复里出现了 `paseo-ui` 块都会被画出来。但只有真正应用追加说明的 provider 才会让模型自己知道这种写法：内置的 Claude Code、Codex 可以；`paseo-zcode`、`paseo-dsh` 目前不转发追加的说明，它们的会话要靠用户在提问里给出写法。
- 以「历史」用途打开的会话不追加说明。
- 片段超过 256 KiB 不渲染，保留为普通代码块。
- GPUI 构建没有网页引擎，宿主在那里给 `HtmlFrame` 的是占位符。
- 只支持 HTML 片段，不支持 JSON 组件树；不兼容 ZCode 的 `::visualize`。
- 截图工具只能拍设置页，对话里的界面要在真实会话里看；工具用的 2 倍缩放模拟也拍不到宿主的隔离帧（见 `scripts/ui-shots/README.md`）。

## 环境要求

- Paseo >=0.18.2（守护进程）
- 桌面 App 和手机 App >= 0.23.0
- macOS / Linux / Windows，无额外依赖；插件只依赖 Paseo 宿主提供的库和 `zod`

## 开发与验证

```bash
cd paseo-generative-ui
npm install
npm test
npm run typecheck
```

- 测试都是 Node 纯逻辑，不访问外网：片段解析与键、文档拼装、消息校验、提示词与实现不漂移、注入钩子、两个存储、设置缓存。
- 服务端改动需 `paseo plugin reload generative-ui`。它带 `agent.open.before` 钩子，Paseo 会让每个打开的 agent 在各自的下一回合前重新打开一次，进行中的回合不会被打断。设置页的改动不用 reload。
- 改了界面后，在仓库根目录运行 `node scripts/ui-shots.mjs shoot --tour paseo-generative-ui` 拍设置页。
