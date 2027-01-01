# paseo-generative-ui 注意事项

- 服务端改动需 `paseo plugin reload generative-ui`。它带 `agent.open.before` 钩子，Paseo 会让每个打开的 agent 在各自的下一回合前重新打开一次，进行中的回合不会被打断。通过设置页改开关无需 reload。
- 协议只在一处定义：`shared/protocol.ts`（代码块语言名、消息名、各项上限、CSS 变量名、基础类名、系统提示词）。改任何一项都要同步改用到它的桥脚本（`client/shell.ts`）和提示词，`tests/prompt.test.mts`、`tests/shell.test.mts` 会拦下两边不一致。
- 模型写的片段在宿主的 `HtmlFrame` 里运行，不要换成自己拼的 `iframe` 或 WebView：隔离、CSP、自适应高度、手机端适配都由宿主负责。宿主在文档最前面放 CSP 和引导脚本，`client/shell.ts` 的文档从 `<html>` 开始，不要再写 doctype。
- 界面发来的一切都不可信。所有入站消息只能经 `client/bridge.ts` 的 `parseInbound` 进入组件，新的消息类型在那里加分支和上限；不要在组件里直接读 `event.data`。追问在发送前必须经过确认对话框（设置项 `confirmFollowUp`），`model` 状态只能作为标明来源的数据附在消息里。写进文档的任何 JSON 都要过 `scriptJson`（转义 `<`）。
- `client/shell.ts` 的样式表不写颜色、不写死字号：颜色全部是桥从宿主主题设进去的 CSS 变量，浅色调和悬停色用 `color-mix()` 从变量混出来，字号跟随宿主的「正文字号」。`node scripts/check-ui-rules.mjs` 会拦下 `client/` 里的颜色字面量、`rgb(`/`rgba(` 字面量和 `fontSize:` 数字，字符串里的 CSS 也算。
- 被测试直接加载的客户端模块（`client/widget.ts`、`client/shell.ts`、`client/bridge.ts`、`client/clientSettings.ts`）保持不依赖 React，相对导入带 `.ts` 扩展名（Node 直接跑这些文件）；`client/kit/palette.ts` 没有 React，可以直接引用。
- 客户端 bundle 不得 import `server/`；client/server 共享的类型、常量和 RPC 契约放 `shared/`。入口文件和 React 组件里的相对导入不带扩展名，和仓库里其他插件一致。
- 控件状态存在 `~/.paseo/plugin-data/generative-ui/widget-states.json`，键是「agent 加片段」的哈希（`client/widget.ts` 的 `widgetKey`），形状由 `shared/state.ts` 的 `widgetKeySchema` 钉住。改键的算法或状态的形状时，旧状态会读不回来，这是有意的；不要为此加迁移。
- 测试不访问外网、不启动 Paseo、不用 DOM：文件存储用临时目录，RPC 读取用替身函数。
- 界面的按钮、提示条、对话框从 `client/kit/` 取，不写死颜色和字号，也不用文字字符当图标。`client/kit/` 是仓库根 `ui-kit/` 的原样拷贝，不要直接改：改组件改 `ui-kit/`，再运行 `node scripts/sync-ui-kit.mjs --write`。
- 截图工具拍不到对话里的代码块渲染器，导览（`scripts/ui-shots/tours/paseo-generative-ui.mjs`）只拍设置页；界面本身的验收要在真实会话里做。
