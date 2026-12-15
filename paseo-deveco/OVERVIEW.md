# DevEco Code provider (deveco)

通过 DevEco Code CLI 的 ACP 接口（`deveco acp`）把面向 HarmonyOS 开发的编码智能体 DevEco Code 接入 Paseo。会话与 DevEco Code 自身共享存储：在 Paseo 里发起的会话会出现在 `deveco session list` 中，已有本地会话也可以在 Paseo 中导入并继续。

## 工作原理

插件注册名为 `deveco` 的 provider，每次会话启动 `deveco acp`（一个会话一个子进程），由 Paseo 的 ACP 适配器负责 JSON-RPC 通信、会话生命周期、权限请求、时间线和用量。

插件只做 DevEco Code 特有的适配：

- **CLI 定位**：按 `DEVECO_BIN`、`DEVECO_BIN_PATH`、`PATH`、最新的 nvm Node 前缀、常见 npm/Homebrew 位置的顺序查找 `deveco`。npm 安装的 `deveco` 是 Node 包装脚本，插件会优先使用同包内的原生平台二进制，避免依赖 daemon 的 `node`；找不到平台二进制时再通过 `DEVECO_NODE_PATH`、`PATH`、nvm 或 Homebrew 的 Node 运行包装脚本。
- **模型目录**：从 ACP `session/new` 返回的 `configOptions` 读取模型、推理强度档位和模式。DevEco Code 只为当前模型列出档位（例如 GLM-5.3 没有 Medium，DeepSeek-V4.1-Flash 有 low/medium/high/max），因此开启按模型探测推理档位。目录缓存键包含 CLI 二进制、用户配置文件、登录状态和本插件源码，CLI 升级或配置变化后刷新目录会重新探测；没有项目 `deveco.jsonc` 的工作区共用全局目录，避免 Paseo 给每个工作区各启动一次 `deveco acp`。
- **显示名称**：模型名去掉 `DevEco Code/` 前缀；`build` / `goal` / `plan` 显示为「构建 / 目标 / 计划」并带中文说明，未知模式原样保留。
- **工具行**：DevEco Code 的 `write` 工具以 ACP `edit` 上报，但参数是 `content` 而不是 old/new 字符串，插件改成 Paseo 的 Write 行；Shell 工具从 `rawOutput.metadata.exit` 读取退出码。Read / Edit / Search / Fetch 等其余工具沿用 Paseo 的 ACP 标准映射。
- **会话启动与缓存**：Paseo 没有 DevEco Code 的文件回退入口，而大仓库里 DevEco 首次建立工作区快照会让首轮多等一分钟左右。插件在启动会话时通过 `DEVECO_CONFIG_CONTENT` 合并 `{"snapshot":false}`（用户自己设置了该变量时不覆盖），并默认关闭 DevEco 的自动更新与内部版本检查；同时缓存最近一次成功的模型目录（内存 + `plugin-data/deveco/catalog-cache.json`，10 分钟有效），模型刷新不再额外启动一个 `deveco acp` 进程。缓存键仍包含 CLI、用户配置、登录状态、项目配置和插件源码，变化后会重新探测。provider 连接本身延迟到第一次真正需要 ACP 时才建立，目录缓存命中时完全不启动进程，避免 DevEco 自身初始化偶发超过 Paseo 30 秒连接时限导致 provider 连接失败；首次冷启动探测则使用 Paseo 的 120 秒目录刷新时限。
- **Token 用量与速度**：每轮结束时在时间线追加一条 `Token 用量：输入 … · 缓存读 … · 输出 … · 速度 … tok/s` 通知，与 dsh / ZCode 的展示一致。速度按本轮首个内容块到最后一个内容块计算（工具调用会切分窗口，多段窗口耗时相加）；单块突发回复没有可观测量时退回整轮时间跨度；超过 1000 tok/s 的异常值不显示速度。
- **安装与诊断**：provider 设置里通过 `deveco --version` 显示已安装版本，并向 npm registry 查询 `@deveco/deveco-code` 最新版本；状态诊断报告解析到的命令、`DEVECO_HOME` 和华为账号登录文件是否存在。

## 环境要求

- Paseo >= 0.21.4。
- 已安装 DevEco Code CLI：`npm install -g @deveco/deveco-code`（命令 `deveco`），或设置 `DEVECO_BIN` 指向 `deveco` 可执行文件 / npm 包装脚本。npm 安装需要 Node.js 22 及以上；插件本身运行在 Paseo daemon 中，不要求 daemon 额外安装 Node。
- 使用内置免费模型前需要先用华为账号登录并完成协议确认：`deveco auth login`、`deveco providers consent`（首次直接运行 `deveco` 也会引导）。只使用第三方 Provider 时可以按 `deveco.jsonc` 配置，无需华为账号登录。
- 编译构建、模拟器和真机调试等 HarmonyOS 能力需要 DevEco Studio 6.1 及以上，并设置 `DEVECO_HOME` 指向安装目录；不安装时插件与普通对话仍可使用。
- DevEco Code 目前只发布 macOS（Apple Silicon / Intel）和 Windows x64 版本，Linux 没有官方 CLI。本插件在 macOS 上完成验收，Windows 路径解析已按平台处理但未实测。

## 能力

- 模型与推理强度切换：支持 `deveco/GLM-5.3`、`deveco/DeepSeek-V4.1-Flash-1017` 以及用户在 `deveco.jsonc` 中配置的任意第三方 Provider 模型；`deveco` 配置/模型服务端变更后可在模型选择器刷新。
- 模式切换：Build（构建）、Goal（目标）、Plan（计划）。
- 文本与图片 prompt、附件、历史回放：由 ACP 适配器按 DevEco Code 声明的 `image`、`embeddedContext` 能力处理。
- 会话列表与导入：使用 ACP `session/list`、`session/load`，`session/load` 在响应前完整回放历史消息和工具调用；Paseo 持久化的 session 可直接重新打开。
- 命令与 Skills：DevEco Code 在 `available_commands_update` 中发布的命令和 skills 会出现在输入框斜杠命令里，由 DevEco Code 自己执行或加载。
- 权限与问题：ACP `session/request_permission` 映射为 Paseo 权限卡片；`elicitation/create` 表单映射为 Paseo 的问题表单。
- 用量与上下文：`usage_update` 和 prompt 结束时的 usage 进入 Paseo 的上下文用量/统计；每轮追加一条带 `速度 … tok/s` 的 `Token 用量` 时间线通知。
- 安装信息：provider 设置显示 CLI 版本、是否有新版本及更新说明链接；不提供「自动更新」按钮，更新请在终端执行 `deveco upgrade`。
- 插件以 Paseo daemon 用户身份运行，直接复用已有的 DevEco Code 登录状态和 `deveco.jsonc`，不读取或上传额外的凭据；会话数据保存在 DevEco Code 自己的存储（`~/.local/share/deveco` 等）中。

## 已知限制

- **目录探测会留下空会话**：Paseo 刷新模型目录时会调用 ACP `session/new`，DevEco Code 会立即在自身会话库中创建一条 `New session - …`；该 CLI 的 ACP 未提供 `session/delete` 能力，插件无法清理探测会话。它们只出现在 `deveco session list` 等 DevEco Code 自己的列表里，不影响 Paseo 会话；数量多时可用 `deveco session delete <id>` 手动清理。
- **压缩事件不显示**：DevEco Code 以 `session_info_update` 的 `_meta["opencode/compaction"]` 上报压缩进度，或仅在客户端声明 `session.compaction` 时发送 `compaction_update`；Paseo 的 ACP 适配器目前两者都未接入，压缩会在模型侧发生但时间线不出现压缩行。
- **子代理不是 Paseo 子会话**：DevEco Code 把子代理的会话更新带 `_meta["opencode/child-session"]` 转发到父会话的 `session/update`；插件未把它们登记为 Paseo 的嵌套 subsession，子代理的工具调用和消息会按原样混在父时间线里。
- **不支持会话回退和归档**：Paseo 的对话/文件回退、归档/取消归档需要 provider 显式实现对应能力，当前 ACP 适配器未提供，插件未实现。
- **Paseo 会话级 system prompt 不会下发**：DevEco Code ACP 没有 system prompt 字段。需要使用指令时，请写在项目的 `AGENTS.md` 或 DevEco Code 自己的配置里。
- **MCP 服务器透传未做端到端验收**：Paseo 会按 ACP 把会话配置中的 MCP 服务器传给 `session/new`，DevEco Code 声明支持 stdio / HTTP / SSE；本版只在协议层确认了能力声明，未验证具体 MCP 工具调用。
- **首次启动可能较慢**：DevEco Code 启动时会刷新令牌、检查协议与初始化服务，网络不佳时 `initialize` 可能超过 10 秒；插件把 ACP 启动超时设为 100 秒（Paseo 的目录刷新总时限为 120 秒）。若首次尚未登录，请先在终端完成 `deveco auth login`。插件已为 Paseo 会话关闭快照、自动更新和内部版本检查，并复用模型目录缓存；如果 DevEco CLI 自身仍在初始化阶段等待网络，首轮仍可能比后续回合慢。
- **Token 速度按轮统计**：DevEco Code 的 ACP 只在 prompt 结束时给出该轮 token 汇总，不提供每个模型请求的 usage；因此每轮只有一条 `Token 用量` 行，速度按本轮内容块跨度（或整轮时间跨度）估算。`thoughtTokens` 等 ACP 未转发的字段不显示。
- **Paseo 会话不记录 DevEco 快照**：为了消除首轮建快照的等待，Paseo 启动的 DevEco 会话设置 `snapshot:false`，所以 DevEco 自己的文件快照/文件撤销不会记录这些会话的改动（Paseo 本来也不支持 DevEco 的回退入口）；如果用户自己在环境里设置了 `DEVECO_CONFIG_CONTENT`，插件不会覆盖，用户可按需保留快照。
- **未测试 Windows 真实客户端**：插件在 macOS 上通过真实 Paseo 隔离实例完成了模型目录、会话、真实对话和工具调用验收；Windows 的 `.cmd` 定位与运行未在真机验证。

## 开发

```bash
cd paseo-deveco
npm install
npm test
npm run typecheck
```

回归测试使用临时目录和伪 CLI，不需要真实 DevEco Code 账号或网络。修改插件后需要在 Paseo 中执行 `paseo plugin reload deveco`；reload 会终止当前由该插件启动的 DevEco Code ACP 子进程，进行中的回合会中断，但会话已持久化，重新打开可继续。建议避开活跃会话。
