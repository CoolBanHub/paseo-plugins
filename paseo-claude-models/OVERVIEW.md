# 自定义模型（claude-models）

把自有 API Key 的模型——DeepSeek、GLM、Kimi、通义千问，或任意 Anthropic / OpenAI 兼容端点（vLLM、Ollama、OpenRouter 等）——加入 Paseo 内置 Claude provider 的模型选择器。在 Paseo 里随意选模型开 Claude Code 会话，请求经插件内置的本机代理桥按所选模型路由到对应厂商。

## 工作原理

- **配置与密钥**：全部存在 `$PASEO_HOME/plugin-data/claude-models/`——`providers.json`（0600）与 `keys/<id>.secret`（0600）。API Key 不进 Paseo 配置、不回传渲染端（界面只显示末四位提示）。
- **模型注入**：通过 `paseo.config.patch` 写入 Claude provider 的 `additionalModels`。菜单 ID 带 `cm:` 前缀和 Provider 作用域（如 `cm:glm/glm-4.6`，网关模型如 `cm:gw/openai/gpt-4o`），description 带「自定义模型 · 」标记用于幂等同步；用户自己在设置里加的条目永远保留。
- **请求路由**：`agent.create.before` 标记选中的模型，`agent.open.before` 钩子把会话 env 的 `ANTHROPIC_BASE_URL` 指向插件内置的 127.0.0.1 代理桥，并注入每会话随机的 capability 作为 `ANTHROPIC_AUTH_TOKEN`（桥只存其 SHA-256）。桥按每个请求 body 里的 `model` 字段找到所属 Provider（`cm:` 后第一段是 Provider 作用域；无作用域的历史 ID 与裸模型 ID 解析到第一个列出它的 Provider，其所属 Provider 被禁用 / 删除后自动落到下一个），带用户自己的 Key 直连厂商。
- **协议**：Anthropic 兼容端点（DeepSeek/GLM/Kimi/百炼等）原样直通；OpenAI Chat 兼容端点经 Anthropic↔Chat 协议转换（转换器与 SSE 工具移植自 cc-switch / paseo-team-work 的同源实现，MIT 许可）。
- **会话环境**：同时设置 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`（强/快模型按 `-pro/-max` 与 `-air/-flash/-mini` 等后缀识别，可在设置里显式指定）、按真实上下文窗口设置 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`，并清空继承的 `ANTHROPIC_*` / `AWS_*` / `DEEPSEEK_*` / `Z_AI_*` 等凭据，避免串线。
- **1M 长上下文**：模型 ID 末尾加 `[1m]`（如 `glm-5.3[1m]`）即 Claude Code 的 1M 窗口开关——菜单里是独立条目，转发时桥自动剥掉该标识，厂商看到的仍是原始 ID；配合该条目的上下文窗口（如 1000000）设置自动压缩阈值。
- **会话环境变量**：每个 Provider 可配置注入会话的额外变量（如智谱的 `Z_AI_API_KEY` / `Z_AI_BASE_URL`，供官方 Claude Code 插件使用），值中 `${API_KEY}` 占位符在会话打开时替换为已保存的 Key——Key 明文永远不进 providers.json。`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` 由插件接管，不可配置。
- **压过用户级 settings**：Claude Code 里 settings 文件（`~/.claude/settings.json`、项目内的 `.claude/settings*.json`）的 `env` 优先于进程环境变量，而 Paseo 启动 Claude Code 时会加载它们——全局设了 `ANTHROPIC_BASE_URL`（比如用切换工具把账号指到另一个网关）会把自定义模型会话整个带走，新开会话报 `model_not_found`。所以 `agent.create.before` 还把 agent 的 `providerOptions.extraArgs.settings` 指向插件数据目录里的一个设置文件（`session-settings/<id>.json`，0600；文件名记在 agent 的 `metadata.claudeModels`），每次开会话时把桥地址、会话令牌和其余会话环境写进去：`--settings` 这一级高于上述 settings 文件。用户自己配的 `--settings` 作为底稿保留，只覆盖 `env` 里会话自己设置的那些键。
- **reload 连续性**：桥的端口与路由哈希持久化在 `bridge-state.json`；插件重载后重新绑定同一端口并恢复路由，已开的自定义模型会话继续工作（仅在途请求会失败一次）。

## 前置条件

- Paseo ≥ 0.18.2，且 Claude provider 可用（已安装 Claude Code）；
- 至少一个厂商的 API Key，或一个自建的兼容端点（本地 http 端点仅允许回环地址）。

## 使用

配置页是独立的侧边栏页面「Claude 模型管理」（也可从命令中心打开），围绕「哪些模型出现在 Claude 的模型选择器里」来组织：页面上每个模型一行，行末的开关决定它在不在选择器里，点了就生效；需要填写的内容（一个来源的地址和 Key、添加来源、从端点挑模型）都在对话框里完成。

窗口够宽时，左侧「接入来源」列出全部模型和每个 Provider（带各自的模型数），右侧是模型列表，按来源分组；窗口较窄时来源变成列表上方的一排胶囊。「全部模型」里可以按显示名或模型 ID 搜索，标题下写着匹配了几个。

1. 侧边栏 → Claude 模型管理 → 左下角「添加 Provider」（还没有 Provider 时是「添加第一个 Provider」）：选预设（DeepSeek / GLM / Kimi / 通义千问 / 自定义）→ 填 API Key → 核对要带上的模型 →「添加」。预设已填好地址、鉴权和常用模型，其余在「高级设置」里改；
2. 打开要用的模型的开关（来源标题右侧的开关管整个来源）；缺的模型点「添加模型」，从端点的模型列表里勾选，或手动填写一个 ID；
3. 新建会话时，在 Claude 的模型选择器里选择描述为「自定义模型 · 〈Provider〉」的条目；
4. 会话的请求会路由到对应厂商；切换到另一个自定义模型建议新开会话（见已知限制）。

## 行为细节

- **页面上即时生效，对话框自己保存**：开关（单个模型、整个来源）点下去就变了并立即保存，页面上没有「未保存」状态；同一个来源上连续操作时保存依次进行，每一步都算数。保存失败时这一处回到原样，原因用 toast 说明。带表单的操作都在对话框里：「保存」生效，「取消」放弃；有未保存的修改时关闭会先问一句（继续编辑 / 放弃修改），对话框里的失败原因也写在对话框里。
- **模型的开关**：只管这个模型在不在选择器里。关掉的模型留在配置里（`providers.json` 中该模型记 `"enabled": false`，没有这个字段就是开，旧文件不用迁移），已经选了它的会话照常工作；停用整个来源同理，它的模型一起离开选择器、配置都保留。一个模型只有它的来源启用时才在选择器里：来源停用期间，它下面各行的名字变淡、开关不可用（先把来源启用再调整单个模型），「测试」和编辑照常可用。停用或删除来源后，仍开着的相关会话下一条请求会收到明确错误。
- **没有 Key 的来源**：保存、启停、添加模型都要有 Key。Key 文件不在了（或保存时没给）时页面标出「未配 Key」、禁用这些开关，在「编辑连接」里补上 Key 即恢复。
- **二次确认**：删除 Provider 和移除模型都是点一下变红、换成后果文字，4 秒内再点才执行，超时自动恢复。一个来源仅剩的模型不能移除（先添加别的），不想用就关掉它的开关。
- **加载与失败**：页面首次打开先显示加载态；读取 Provider 列表失败（如 `providers.json` 损坏）时就地显示错误和「重试」，不显示成「还没有 Provider」。行内连通性测试的结果显示在该行下方，落在可视区域外时自动滚入视野。
- **模型自动发现**：「添加模型」对话框和添加 Provider 表单里的「从端点获取」用已保存（或表单里）的 Key 请求 `GET <baseUrl>/v1/models`（OpenAI / Anthropic 兼容端点同构）；端点不提供列表（404）、Key 无效或网络不通时在对话框里说明原因并提供「重试」，也可以「手动填写」一个 ID。
- **连通性测试**：列表每一行的「测试」按该 Provider 的端点 / 鉴权 / 已保存的 Key 与该模型 ID（自动剥掉 `[1m]`）发一条 `max_tokens=16` 的最小请求，一步验证 Key、地址与模型 ID；结果显示延迟与回复，或厂商的原始错误（401 → Key 无效、404 → 模型不存在等）。对话框里填到一半的模型也能测（用表单里填的 Key）。测试不落库、不进菜单。
- **别名映射的默认策略**：Opus / Sonnet / FABLE 跟随会话所选模型（未命中时取厂商旗舰，按 `-pro/-max/ultra` 或首个识别），Haiku 与子代理模型取快速模型（按 `-flash/-fast/-mini/-lite/-air` 等后缀，同系优先非 `[1m]` 变体——后台任务用不上 1M 窗口）；每个 Provider 可在插件页面显式指定三者。
- **设置文件与会话令牌**：会话令牌因此落在本机 `session-settings/` 的文件里（目录 0700、文件 0600），不进 Paseo 配置；会话关闭、归档或切回官方模型时，文件改写为不含令牌的内容（路径保持有效，Claude Code 启动时读得到）。
- 预设端点：DeepSeek `https://api.deepseek.com/anthropic`（预置 `deepseek-v4-pro` / `deepseek-flash`，1M 窗口）、GLM `https://open.bigmodel.cn/api/anthropic`（预置 `Z_AI_API_KEY` / `Z_AI_BASE_URL` 会话变量与 `[1m]` 模型变体）、Kimi `https://api.moonshot.ai/anthropic`、通义千问 DashScope Claude Code 代理；预设只是表单初始值，端点 / 鉴权 / 模型列表 / 环境变量全部可改（厂商改模型 ID 很频繁，模型列表以用户填写为准）。
- 同一模型 ID 被多个 Provider 列出时各出自己的菜单条目（作用域即 Provider ID，description 中的 Provider 名区分），按所选 Provider 的 Key 路由；历史无作用域 ID 解析到第一个启用的 Provider，其禁用 / 删除后自动落到下一个。
- `count_tokens`：Anthropic 协议透传，厂商返回 404/405 或 Chat 协议时按本地估算回答。
- 上游错误按 Anthropic 错误形状回给 Claude Code，状态码保留；上下文超限映射为 `invalid_request_error` + "prompt is too long" 以触发自动压缩。
- 桥只接受 `Host: 127.0.0.1:<port>`、无 `Origin`、Bearer capability 匹配的请求；`anthropic-beta` 头按白名单（prompt-caching / interleaved-thinking）过滤后转发。
- **超时策略**：非流式请求与流式响应的首响应头等待均受单次请求超时限制（默认 10 分钟）；流式响应进入数据流后不再限制总时长，改为按数据块之间的空闲超时（默认 10 分钟）清理挂死连接，长输出不会被固定总时长掐断。
- 禁用或删除 Provider 后菜单条目立即移除；仍开着的相关会话，下一条请求会收到明确错误。
- **菜单条目跨重启常驻**：条目存在守护进程配置里，插件重载 / Paseo 重启不再清空（此前每次插件停止都清一次，重启后若未打开插件页面就一直空着）。打开插件页面或任意 Claude 会话活动会触发一次补同步自愈。插件被长期禁用时条目会残留但无副作用——没有插件的会话钩子，选中它会在开新会话时明确报错；彻底卸载插件请先在插件页面删除各 Provider。

## 开发与验证

```bash
npm install
npm test          # 含端到端桥测试（真实回环 socket + mock 厂商）
npm run typecheck
```

改动后执行 `paseo plugin reload claude-models`（桥自动恢复端口与路由；建议避开正在流式输出的自定义模型会话）。

## 已知限制

- 只注入 Claude provider 的模型选择器；Codex 菜单不支持（Codex 需要命令行分发脚本与模型目录，见 paseo-team-work 的实现）。
- 会话中途切换到另一个自定义模型：Claude Code 可能因不认识该模型名而拒绝（`/model` 校验）；桥按请求内的 model 字段路由，能切换则生效，稳妥做法是新开会话。
- 会话中途用「切换 Provider」切到自定义模型：这条路不经过创建钩子，agent 没有设置文件，会话只靠进程环境变量——全局 settings 里若有 `ANTHROPIC_BASE_URL` 仍会被带走。新开会话不受影响。
- 卸载前先把自定义模型上的会话切到官方模型或归档：它们的 `--settings` 指向插件数据目录里的文件，目录删掉后这些会话启动不了。
- 每个会话只属于一个路由，但请求按模型实时路由：Provider 配置变更（换 Key、改端点）对下一条请求立即生效。
- 不做多租户 / 服务端聚合：每个 Key 从本机直连厂商，用量与计费看厂商后台。
- `purpose: "history"` 的回放会话不走路由、不需要 Key。
- **会话环境变量中的 `${API_KEY}` 暴露范围**：在 Provider 的「会话环境变量」中使用 `${API_KEY}` 占位符时（GLM 预设默认配置了 `Z_AI_API_KEY=${API_KEY}`），插件会在打开会话时将其替换为明文 API Key 并写入会话进程环境；该明文 Key 对会话内启动的所有子进程（如工具调用、Shell 命令、MCP 服务器等）均可见。若不需要该能力或在不可信代码库中工作，可在 Provider 设置里移除对应环境变量。

## 稳健性（2026-11 加固）

- `bridge-state.json` 损坏（磁盘故障/手改/迁移失败）时自动改名为
  `.corrupt-<时间>` 留现场并按空状态继续运行，不再导致所有自定义模型
  会话打不开。
- 会话能力令牌比对改为恒时比较（`timingSafeEqual`）。
- 网关忽略 `stream:true` 返回超大单个 JSON 时，缓冲上限 32 MiB，超限以
  SSE 错误事件收尾而不是无上限占用内存；上游错误体读取上限 8 KiB。
- `providers.json` 损坏或不可读时不再当作「没有 Provider」：插件页面就地报错并提供
  「重试」，并拒绝保存/删除（原文件保持不动，修好后再操作即可自愈）；选中自定义菜单
  模型的会话打开时明确报错，官方模型的 Claude 会话不受影响。Provider ID
  只允许 `[A-Za-z0-9._-]`（不含 `..`），密钥文件始终落在 `keys/` 目录内。
- 修改 Provider 的 API 地址而未重新输入 Key 时，不沿用已保存的旧 Key（保存、
  模型发现、连通性测试一致），避免把凭证发往新的地址。
- `bridge-state.json` 写入失败时降级为仅内存路由并记录日志，不再阻断新会话。
