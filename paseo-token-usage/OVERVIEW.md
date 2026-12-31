# Claude / Codex Token 用量（token-usage）

给 Paseo 内置的 Claude（Claude Code）和 Codex provider 的会话加上「Token 用量」时间线行，和 ZCode、dsh 会话里的那一行一样：每次模型请求结束，时间线上记一行这一次请求的输入、缓存读、缓存写、输出、推理和生成速度，例如：

```text
Token 用量：输入 1.2k · 缓存读 45k · 缓存写 900 · 输出 100 · 速度 83 tok/s
```

这两个 provider 是 Paseo 自己的，插件改不了它们的代码，也读不到它们进程里的数字。插件做的是在 Paseo 和 provider 的命令之间放一个计数进程（下称 tap）：它把数据流原样传过去，顺手读出每次请求的用量，再由插件写进会话的时间线。

## 工作原理

- **挂载**：`agent.open.before` 钩子给会话返回一个启动包装（wrap），Paseo 按 `[...wrap, command, ...args]` 启动 provider。包装是 `[/bin/sh, launch.sh, <Node>, <tap.cjs>, <socket>, <provider>, <agentId>]`（后四个在 `server/tap/`）：`launch.sh` 用 `exec` 把自己换成 tap，所以 Paseo 发给这个进程的信号到得了 tap，由它转给 provider。tap 用插件进程自己的可执行文件以 Node 模式运行，不依赖 PATH 上有没有 `node`。
- **读取**：tap 把 provider 写到 stdout 的每个字节先原样写出去，再自己读一份；stdin 转发给 provider，stderr 不碰。
  - **Claude Code**：读流式 JSON 里的 `stream_event` 帧和 `assistant` 消息。每次应答的用量在它的 `message_delta` 帧到了的时候读：起头的 `message_start` 报输入和缓存，收尾的 `message_delta` 报输出，同一项两边都有时取大的；第一个内容帧到最后一个内容帧之间是生成窗口。不从 `assistant` 消息里读：Claude Code 2.1 把它写在最后几帧之前，那时输出还是起始值（1）；经协议桥转换的流（走 Chat 协议的模型，例如 GLM）要到收尾才有数，那条消息里全是 0。没有帧、只有 `assistant` 消息时（没开部分消息）才从它里面读。带 `parent_tool_use_id` 的是子智能体的请求，跳过。
  - **Codex**：读 app-server 的 JSON-RPC。先从 stdin 里 `thread/start` / `thread/resume` / `thread/fork` 的应答认出这个会话的线程，之后只认 `thread/tokenUsage/updated` 里属于它的：每个模型请求结束上报一次，带这一次的用量（`last`）和线程的累计（`total`）。总数没动的重复上报不算一次请求。线程恢复（`thread/resume`）时 app-server 会把上一个回合的用量原样再报一次，带的是旧回合的 id：它落在回合进行中也不算一次请求，只有报的是正在跑的那个回合的才算。
- **上报**：tap 每读出一次请求，就往插件的 unix socket（`$PASEO_HOME/plugin-data/token-usage/usage.sock`，路径太长时落到系统临时目录）连一下、写一行 JSON、断开。插件进程校验后把它写成一条时间线行（`type: "plugin"`、`kind: "token-usage"`、`version: 1`），行的 id 由 tap 进程和序号组成，同一条记录不会写成两行。
- **显示**：插件注册的时间线渲染器把这行画成一条提示，文字每次画的时候由计数生成。为零的缓存写、推理不显示；速度 = 输出 token ÷ 生成窗口，窗口不到 100 ms 或算出来超过 1000 tok/s 时不显示（那是 provider 一次吐出一串帧，不是吞吐）。

## 前置条件

- Paseo >= 0.18.2。启动包装是插件协议的一部分，但只有 provider 在这台 Paseo 上的快照写着 `launchWrap: true` 才会被包装：插件在打开会话前先问 Paseo（答案记 30 秒），问不到就不包装；在 Paseo 0.22.3、0.22.4 上验证过。
- macOS 或 Linux：`launch.sh`、unix socket 和信号转发都按 POSIX 来。
- 守护进程要从插件目录里读 `server/tap/`。按本地目录、Git 或 npm 安装都可以：Paseo 会把插件目录记在 `config.json` 的 `plugins.token-usage.path` 里（托管安装记的是守护进程自己留的那份副本），插件从那里找；也可以用环境变量 `TOKEN_USAGE_PLUGIN_ROOT` 指定。
- Claude、Codex provider 在这台 Paseo 上可用。

## 使用

装上并启用后，新的 Claude Code / Codex 会话就有用量行，不用配置。要分开关掉，去 设置 > Plugins > token-usage > 「Token 用量」：「Claude Code」「Codex」各一个开关，点了就存进 `$PASEO_HOME/plugin-data/token-usage/settings.json`（0600），不用 reload。

开关对两头的作用不一样：**关掉立刻生效**，开着的会话也不再记行；**打开只管之后打开的会话**——计数进程是在会话打开时挂上的，已经开着而没有挂的会话要重开才有。

## 什么时候不统计

统计不了的时候设置页会写明原因，会话照常打开、照常使用，只是没有这一行：

| 原因 | 设置页的话 |
| --- | --- |
| 不是 macOS / Linux | Token 用量只在 macOS 和 Linux 上统计 |
| 守护进程配置里找不到插件目录（`config.json` 里没有 `plugins.token-usage.path`，或目录已不在） | 找不到插件目录：Paseo 配置里没有 token-usage 的安装目录 |
| 插件目录里没有 `server/tap/` | 插件目录里缺少计数程序（server/tap/） |
| 插件启动时的自检没过（见下） | 计数进程在这台机器上跑不起来：… |
| unix socket 没监听起来 | 用量统计没有启动：… |
| 这台 Paseo 不让包装这个 provider | 当前 Paseo 不支持在 Claude / Codex 启动时挂载计数进程，升级后才会统计 |

最后一行要等第一次有会话去问过才出现。另有几种情况不统计也不写说明：对应 provider 的开关关着；会话是历史回放或是后台助手；别的插件已经给这个会话挂了启动包装（一个会话只能挂一个，先到的说了算，本插件让路）。

前三行之外的原因（插件目录、计数程序、socket）处理好之后，点提示条上的「重新检测」：插件把启动时的检查重跑一遍，不用 reload。

托管安装（Git / npm）用 `paseo plugin update` 更新时不用 reload：Paseo 先用新目录启动插件、再改 `config.json` 里的目录、最后删掉旧目录，插件启动时读到的可能还是旧目录，所以自检结束后会重读一次，给会话挂启动包装前也会确认目录还在；目录没了就重新自检，那一个会话不挂计数进程照常打开，之后的会话用新目录。

## 行为细节

- **自检**：插件启动时用它将要交给 Paseo 的那条启动链原样跑一条命令，核对输出、退出码，以及 `ELECTRON_RUN_AS_NODE` 有没有按下面的规则带进去、拿出来。哪一样不对就不挂载，会话不受影响。
- **`ELECTRON_RUN_AS_NODE`**：Paseo 启动 provider 时会把它从环境里去掉，而 tap 要靠它才能以 Node 模式运行。`launch.sh` 只在环境里没有它时才设上，并告诉 tap 启动 provider 前拿掉——它会把别的 Electron 程序也变成裸 Node。环境里本来就有它时（Paseo 自带的 Claude CLI 要靠它运行）原样保留。
- **透明**：stdout 逐字节一致、stderr 原样、退出码相同、信号同样结束，都有测试对着真实的 tap 跑（`tests/tap.test.mts`）。socket 连不上、读到的行解析不了，tap 都不吭声，照常传数据；只有 provider 命令启动不了时它往 stderr 写一行 `token-usage: 无法启动 …`，并按 shell 的惯例以 127 / 126 退出。
- **背压**：Paseo 那头读得慢时 tap 跟着停下，不让几个 MB 的工具结果在内存里堆着。
- **不喧哗**：一个插件进程每分钟最多写 300 行时间线；写失败只进守护进程日志，同一句话一分钟内只记一次。计数进程报了、却没写成行的也进守护进程日志，写明是哪个会话、为什么（插件重载后还没有会话跑过钩子，拿不到写入接口；这个 Paseo 的接口里没有写时间线的办法；这一分钟的行数满了），一分钟最多记一次。开关关着而不记的不说，那是使用者定的。
- **reload**：`paseo plugin reload token-usage` 只重启插件进程，不断 Claude / Codex 会话。开着的会话里的 tap 还在跑，插件回来后从那些会话的下一回合起继续记行；监听停着的那一小会儿里的记录丢掉。
- **计数代码在 tap 里**：tap 是会话打开时启动的进程，读的是它启动那一刻的 `server/tap/`。改了计数代码之后，新打开的会话就用上了；已经开着的会话要等它的会话进程重开（`paseo agent reload <id>`）才会挂上新的 tap。

## 开发与验证

```bash
npm install
npm test          # 解析器、格式、接收端、钩子门控、自检；tests/tap.test.mts 对真实的 tap 和 launch.sh 端到端跑
npm run typecheck
```

服务端改动后执行 `paseo plugin reload token-usage`；设置页和测试的改动不需要。

## 已知限制

- 只统计会话自己发出的请求。Claude Code 的子智能体、Codex 的子线程各有自己的用量，这里不计，和 ZCode 的那一行一致。
- 不另外发请求、不算钱：只有 provider 自己报出来的 token 数，没有单价。
- 速度是按帧到达的时间估的。provider 把一次响应攒着一次吐出来时窗口很短，这样的请求没有速度。
- Codex 的「输入」是不含缓存命中的部分（它的 `inputTokens` 含缓存，这里减掉了）；「推理」单独列出，已经算在「输出」里。Claude Code 不分开报推理 token，所以没有这一项。
- 用量行是插件写进时间线的，不是 provider 历史的一部分。实测 Paseo 重新载入智能体、重启之后它们都还在；恢复会话时会重新挂一个计数进程，接着往下记。
- 在 Paseo 0.22.3 和 0.22.4 的守护进程上验证过挂载；更早的版本能加载插件，能不能包装以守护进程的快照为准。
- 两边的输出对照过真的程序：Claude Code 2.1.334 和 codex-cli 0.180.0，模型请求指向本机的假端点，没有向模型发过真的请求。别的版本改了输出格式的话，以它们的为准。
