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
- **reload 连续性**：桥的端口与路由哈希持久化在 `bridge-state.json`；插件重载后重新绑定同一端口并恢复路由，已开的自定义模型会话继续工作（仅在途请求会失败一次）。

## 前置条件

- Paseo ≥ 0.18.2，且 Claude provider 可用（已安装 Claude Code）；
- 至少一个厂商的 API Key，或一个自建的兼容端点（本地 http 端点仅允许回环地址）。

## 使用

配置页是独立的侧边栏页面「Claude 模型管理」（也可从命令中心打开）：左侧 Provider 列表（含启停开关），右侧编辑区；窗口较窄时自动切换为列表⇄详情导航。

1. 侧边栏 → Claude 模型管理 → 列表右上角的「新建」（还没有 Provider 时是「添加第一个 Provider」）：选预设卡片（DeepSeek / GLM / Kimi / 通义千问 / 自定义）→ 填 API Key → 核对模型 ID 列表 → 保存；
2. 新建会话时，在 Claude 的模型选择器里选择描述为「自定义模型 · 〈Provider〉」的条目；
3. 会话的请求会路由到对应厂商；切换到另一个自定义模型建议新开会话（见已知限制）。

## 行为细节

- **页面状态与确认**：页面首次打开先显示加载态；读取 Provider 列表失败（如 `providers.json` 损坏）时就地显示错误和「重试」，不显示成「还没有 Provider」。列表里每个 Provider 的开关只负责启停，不会顺带在右侧打开它。删除 Provider 需要二次确认：点「删除」后按钮变红并换成「确认删除」，4 秒内再点才删除，超时自动恢复。从列表里移除模型或环境变量只改未保存的草稿（「放弃」可还原），不需要确认。窄窗口里预设选择页自带返回按钮。
- **模型自动发现**：Provider 表单「从端点获取模型列表」用表单里（或已保存）的 Key 请求 `GET <baseUrl>/v1/models`（OpenAI / Anthropic 兼容端点同构），勾选后批量加入；显示名与上下文窗口自动套用预设知识（含 `[1m]` 变体建议），网关自带的 `context_length` / `context_window` 等字段也会采纳；端点不提供列表（404）时手动添加。
- **连通性测试**：模型编辑页「测试连通性」按该 Provider 的端点 / 鉴权 / Key 与当前模型 ID（自动剥掉 `[1m]`）发一条 `max_tokens=16` 的最小请求，一步验证 Key、地址与模型 ID；结果显示延迟与回复，或厂商的原始错误（401 → Key 无效、404 → 模型不存在等）。测试不落库、不进菜单，新模型可先测再保存。
- **别名映射的默认策略**：Opus / Sonnet / FABLE 跟随会话所选模型（未命中时取厂商旗舰，按 `-pro/-max/ultra` 或首个识别），Haiku 与子代理模型取快速模型（按 `-flash/-fast/-mini/-lite/-air` 等后缀，同系优先非 `[1m]` 变体——后台任务用不上 1M 窗口）；每个 Provider 可在插件页面显式指定三者。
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
