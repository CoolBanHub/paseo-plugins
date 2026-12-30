# Agent 状态徽章（agent-badges）

在侧边栏每个工作区标题下方的那一行，按状态显示这个工作区里 agent 的数量：

```text
●  bots
    main   ⟳ 1   ✓ 2
```

## 解决什么问题

一个工作区下有多个 agent 时，工作区自己的状态跟着**根 agent** 走：只要有一个在跑，整行就显示「进行中」，哪些 agent 早就跑完了、没人点进去看过，从行上看不出来。原生行右侧的「等待数」只数在等权限的，不管跑完没看的。

## 工作原理

- **挂载**：`client.addWorkspaceRowBadgeItem` 注册一项，Paseo 把它画在插件所在主机的每个工作区行标题下方那一行，排在主机、分支、拉取请求、检查、服务、标签这些自带项之后。
- **取数**：组件收到 `workspaceId` 和 `host`，用 `useAgents` 从 Paseo 应用已经持有的 agent 状态里数——不发请求、不走插件服务端，agent 状态一变徽章就跟着变。
- **画法**：每个非空的状态一个 `WorkspaceRowBadge`（宿主自己的徽章，字号、颜色、间距都跟该行的其他项一致）。返回 `null` 的行不留空隙。

## 哪些 agent 算进来

工作区标签栏里能点开的每一个会话，包括**关着的**（`status: "closed"`）和用 `create_agent` 建的子 agent——它们在那个工作区里都有自己的标签页。

| 不算 | 为什么 |
| --- | --- |
| 后台助手（`background`） | 宿主把它们从标签、列表和提醒里藏起来了 |

## 状态怎么分

每个 agent 只落在一个状态里，按最要紧的那个算：

| 徽章 | 图标 | 颜色 | 算在这里的 agent |
| --- | --- | --- | --- |
| 运行中 | `LoaderCircle` | 进行中的蓝 | `status` 是 `running` 或 `initializing` |
| 待查看 | `CircleCheck` | 成功的绿 | `requiresAttention` 且 `attentionReason` 是 `finished`：一个回合跑完了，你还没点进去看 |
| 待处理 | `Hourglass` | 提醒的黄 | `requiresAttention` 且 `attentionReason` 是 `permission`：在等你批准权限，回合还开着也算 |
| 出错 | `CircleAlert` | 失败的红 | `status` 是 `error`，或 `attentionReason` 是 `error` |

优先级：出错 > 待处理 > 待查看 > 运行中。

「待查看」用的是宿主自己的未读标记：agent 从运行中变空闲时宿主自动打上，你点进去看了就清掉，关着的会话上也留着（重启不丢）。所以**看过的不算**：一个几个会话都看过、没在跑的工作区，一个徽章都不画。

## 什么时候不显示

- 工作区里算进来的 agent **不到两个**：这时工作区自己的状态已经说明了它唯一一个 agent 的情况。
- 某个状态没有 agent：那个徽章不画。

## 前置条件

- Paseo >= 0.18.2（`addWorkspaceRowBadgeItem` 从这一版起有）；在 Paseo 0.22.4 上验证过。更早的应用没有这个方法，插件什么都不画。
- 没有外部程序、账号或网络要求；服务端入口是空的，只为满足插件清单。

## 使用

装上就生效，不用配置，不用 reload。要关掉：侧边栏顶部的 **Show** 菜单里「Agent 状态」那一项，点了就存。

改了插件代码后要 `paseo plugin reload agent-badges`，应用在十几秒后拉到新的界面代码；只重载插件进程，不影响任何会话。

## 开发与验证

```bash
npm install
npm test          # 口径、分桶、显示规则、读屏文字，都是纯函数
npm run typecheck
```

## 已知限制

- 看不到每个 agent 的名字，徽章也不能点。这是工作区行徽章这个挂载点的边界；要在侧边栏里按 agent 列出来，得换一种侧边栏视图（`addSidebarView`），整个侧边栏都要自己画。
- 读屏软件听到的和看到的一致（「待查看 2」），但一个徽章只有一个数字，不说的是哪几个。
- 在等后台任务、但没在等权限的空闲 agent，宿主交给插件的快照里没有这一项，不算待处理。
- 仓库的截图工具只拍面板、页面和设置页，拍不到侧边栏，所以这个插件没有截图导览；界面的验收靠在真实 Paseo 里看。
- iOS / Android 原生端没有实测。代码只用 React Native 原语和宿主的 `WorkspaceRowBadge`。
