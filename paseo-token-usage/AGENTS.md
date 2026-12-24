# paseo-token-usage 注意事项

- 服务端改动需 `paseo plugin reload token-usage`。reload 只重启插件进程，不断 Claude / Codex 会话：开着的会话里的计数进程还在跑，插件回来后从那些会话的下一回合起继续记行。通过设置页改开关无需 reload。
- 内置的 Claude、Codex 是 Paseo 自己的 provider，不要改它们，也不要绕开启动包装去另起一份 provider 进程。用量只能从 Paseo 交给插件的两处协议里来：`agent.open.before` 的 `wrap` 和时间线的 `append`。
- 包装的门槛一个都不能少，见 `server/token-usage.ts` 的 `sessionWrap`：Paseo 的 provider 快照写着 `launchWrap: true`、这台机器上自检通过、会话是交互用途、不是后台助手、没有别的插件已经包装它、对应开关开着。不满足时不包装，会话照常打开。
- 计数进程（`server/tap/`）必须透明：stdout 逐字节一致、stderr 原样、退出码相同、信号同样结束、stdin 到得了 provider。它读不了用量、连不上 socket 时什么都不说，照常传数据；任何情况下都不能因为它让会话失败。改了它就跑 `tests/tap.test.mts`，它对着真实的 tap 和 `launch.sh` 端到端跑。
- `launch.sh` 和 `tap.cjs` 是守护进程直接执行的文件，不在打包产物里转译：保持 CommonJS（`.cjs`）和 POSIX sh，类型靠 JSDoc（`allowJs` + `checkJs` 已开）。`ELECTRON_RUN_AS_NODE` 的取舍（`launch.sh` 头部的注释）别动：Paseo 启动 provider 时会去掉它，而 tap 要靠它运行。
- 客户端 bundle 不得 import `server/`；client/server 共享的类型、zod schema 和 RPC 契约放 `shared/`。服务端里的相对导入带 `.ts` 扩展名（Node 直接跑这些文件），客户端和入口文件的不带，和仓库里其他插件一致。
- 时间线行的 `kind`（`token-usage`）和 `version` 是和已写进行数据对应的契约：改行的数据形状就升 `version`，别改 `kind`。
- 测试不访问外网，也不启动真的 Claude / Codex：用 `tests/fixtures/` 里的替身（`fake-claude.cjs` 按 fixtures 的流输出，`fake-codex.cjs` 应答 app-server 的请求），socket 用临时目录里的。
- 界面的按钮、提示条从 `client/kit/` 取，不写死颜色和字号，也不用文字字符当图标（`node scripts/check-ui-rules.mjs` 会拦）。`client/kit/` 是仓库根 `ui-kit/` 的原样拷贝，不要直接改：改组件改 `ui-kit/`，再运行 `node scripts/sync-ui-kit.mjs --write`。
