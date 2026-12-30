# paseo-agent-badges 注意事项

- 这是一个只读的客户端插件：从 Paseo 应用已经持有的 agent 状态里数数，画到侧边栏工作区行上。`index.server.ts` 是空的，只为满足插件清单；不要往里加东西，除非确实要发请求或读文件。
- 客户端改动后 `paseo plugin reload agent-badges`。reload 只重载插件进程，不影响任何会话；应用要到十几秒后才拉到新的界面代码，看完界面再判断改动有没有生效。
- 口径全在 `client/status.ts`，是纯函数：哪些 agent 算进来（`isCounted`）、落在哪个状态（`bucketOf`）、画哪些徽章（`badgesOf`）。改了就跑 `npm test`，并同步 `OVERVIEW.md` 的「哪些 agent 算进来」和「状态怎么分」。
- 「待查看」是用户最在意的那个数，必须用宿主自己的未读标记：`requiresAttention && attentionReason === "finished"`。不要改成「所有空闲的」：那样早看过的会话也算进去，数字在用户眼里就是错的（第一版就是这么错的）。这个标记在关着的会话上也在，所以 `status: "closed"` 的会话要留在成员里。
- 用 `create_agent` 建的子 agent（`parentAgentId` 非空）在工作区里有自己的标签页，算成员；只用 `background` 排除后台助手。
- 图标名必须是宿主 lucide 目录里的拼法，也就是帕斯卡命名（`LoaderCircle`、`CircleCheck`），不是文件名的连字符拼法（`loader-circle`）。写错了宿主不报错，只是画出一个空图标，行尾只剩光秃秃的数字。
- `bucketOf` 对要画的状态必须和 `badgesOf` 的桶对得上；「没什么可说」的 agent 返回 `null`。组件是每个状态各发一条 `useAgents` 查询数长度的。
- 不要改成操作页面 DOM（`MutationObserver`、往侧边栏插子行）。那是 Buddy 定制客户端里 paseo-team-work 的做法：依赖 Paseo 内部的 DOM 结构，随版本坏，只在网页端有效，SDK 也不允许（`client/` 下不能出现 `document`、`window`）。
- 颜色只通过 `WorkspaceRowBadge` 的 `tone` 给，不写死颜色、字号。这个插件没有 `client/kit/`：它没有按钮、对话框、表单，用不上组件库。
- `tests/` 用 `node --experimental-strip-types` 直接跑 `client/status.ts`，所以它不能 import React 或宿主的运行时导出，类型一律 `import type`。
- 没有截图导览：`scripts/ui-shots` 只拍面板、页面和设置页，拍不到侧边栏，也没有能造出「一个工作区下多个 agent、状态各异」的夹具。给工具补上侧边栏范围后再加。
