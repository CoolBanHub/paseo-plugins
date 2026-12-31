# Agent 身份（agent-identity）for Paseo

给每个 agent 加一个 Paseo 原生工具 `agent_whoami`：调用后返回调用者自己在 Paseo 里的身份——`id`（别的 agent 寻址它用的 agentId）、`workspaceId`、`parentAgentId`、`provider`、`cwd`、`title`。agent 在工具列表里看到的名字是 `mcp__paseo__agent_whoami`。

## 为什么需要

Paseo 0.23.2 不给 agent 进程注入 `PASEO_AGENT_ID`（ZCode、dsh 会话的 shell 里都为空），MCP 工具里也没有「我是谁」的查询。agent 要把自己登记到共享花名册、或告诉别的 agent 往哪回复时，只能按标题在 agent 列表里猜自己是谁。

dsh 插件自 `d04f9a1` 起把 Paseo 的启动 env 传进会话子进程，dsh agent 的 shell 里有了 `PASEO_AGENT_ID`；ZCode 的 `session/create` 参数表是 strict 的、没有 env 字段，所有会话又共用一个 app-server 进程，按会话传 env 走不通。这个工具对所有 provider 走同一条路：Paseo 自己按 agent 下发的 MCP server，zcode、dsh 插件都已把它按会话接入。

## 怎么工作

服务端只注册一个 `agent.open.before` 钩子：每次 agent 打开（创建、恢复、刷新、导入）时，把 `agent_whoami` 追加到这次启动的 `tools` 里，其余请求原样返回。工具的 `execute` 从 Paseo 传入的 `agent` 取字段，不读文件、不发请求。客户端入口是空的，只为满足插件清单。

## 能力边界

- 只在 provider 接受 Paseo 下发的工具时生效；provider 不接受时工具静默不出现。
- 工具名不能和别的插件的工具或 Paseo 自己的工具重名，重名会让打开失败。
- 带这个钩子的插件启动、停止或 reload 时，每个打开的 agent 会在下一条提示前重新打开一次；进行中的回合不会被打断。
- 返回的是调用时 Paseo 记录的该 agent 身份，不含 labels、metadata 和环境变量。
- 不改任何环境变量。要让 shell 里也有 `PASEO_AGENT_ID`，由 provider 插件自己合并启动 env（dsh 已做）。

## 环境要求

- Paseo >= 0.18.2（`agent.open.before` 的 `tools` 与 `defineAgentTool` 从这一版起有）；开发 SDK 0.18.2，守护进程 0.23.2。
- 没有外部程序、账号或网络要求；macOS / Linux。

## 验证

- 单元测试覆盖：钩子注册、工具挂载且请求其余字段不变、重复挂载幂等、工具返回调用者身份。
- 尚未在真实客户端验收。验收步骤：安装后各起一个 ZCode 会话和一个 dsh 会话，让它们调用 `mcp__paseo__agent_whoami`，返回的 `id` 应等于 Paseo 里该 agent 的 ID。
