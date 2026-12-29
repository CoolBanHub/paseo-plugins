# ZCode for Paseo

在 Paseo 插件列表中的显示名称为 `ZCode（GLM）`。

Registers the local ZCode (GLM) coding agent as a native Paseo provider. ZCode
sessions appear in Paseo alongside Claude Code and Codex: you can start
sessions, send prompts, watch the timeline (reasoning, tool calls, the images
they return, replies), interrupt turns, rewind to a sent message to withdraw
and re-edit it, switch models, modes and thinking levels, and answer
permission prompts without leaving Paseo.

## Coding plan quota

The plugin also registers a usage source showing your Zhipu coding plan
allowances in Paseo's usage view (`paseo usage` or the usage screen), one
account per API key:

- API-key coding plans configured as personal providers (for example a
  `zhipu-coding-plan-api-key` provider): 5-hour and weekly windows with reset
  times, the monthly bundled MCP tool quota, and exact credit counts
  (used / remaining / limit) with reset times.

It queries BigModel's official quota endpoint with the API key stored by the
ZCode desktop app, so the numbers match what the desktop shows. OAuth account
logins are intentionally not read (see Accounts below).

### Choosing which plans show up

Paseo's usage bars are pinned per window (5h / week) and one pin covers every
account of a source, so multiple plans on one machine each add a bar with no
in-app way to show only some of them. The plugin's `ZCode 用量显示` settings
screen (Paseo Settings → Plugins → ZCode) lists every API-key coding plan it
discovers with a per-account switch; switched-off accounts are not reported,
so their bars disappear on the next usage query (`paseo usage --refresh`
forces one). The choice is stored as hidden account keys under
`~/.paseo/plugin-data/zcode/usage-accounts.json`; accounts discovered later
start visible, and no reload is needed after switching. The screen is drawn
with the host's own settings card: one row per account, its name over a line
saying whether it shows in the usage view, and a switch. A switch moves when
it is pressed and is saved right after it; switches pressed one after the
other are all saved. A change that could not be saved is said on the page
(`保存失败：…`) and the switch goes back to what is stored; a list that
cannot be read says why and offers 「重试」.

### 额度用完自动切换账号（默认关闭）

同一个人的几个 Coding Plan 账号（同一个模型、不同的 API Key）可以互相顶替。
打开开关后，某个账号的 5 小时或每周额度用完时，会话自动换到另一个账号并接着
执行，不需要手动切模型。

- **开关**：Paseo 设置 → Plugins → `ZCode 账号切换` → 「额度用完自动切换账号」。
  默认关闭；状态保存在 `~/.paseo/plugin-data/zcode/failover.json`，每次判断时
  读取，改完立即生效，不需要 reload。开关一点就生效，保存方式同「用量显示」。
- **页面**：开关下面一行列出可以互相切换的账号；不足两个时，页面说明至少要在
  ZCode 桌面版配置两个同套餐的账号。
- **哪些账号可以互相切换**：在 ZCode 桌面版以 API Key 方式配置的个人 Provider
  （`zhipu-coding-plan-api-key`），且上游相同——填了 Base URL 的按其来源分组，
  没填的按同模板里其它账号最常填的来源；指向本机网关等其它上游的自成一组。
  至少要两个账号才会切换。请求仍由 ZCode 官方进程发出，不经过任何中转。
- **怎么选账号**：切换时用各个 Key 查一次官方额度接口
  （`/api/monitor/usage/quota/limit`），在能提供同模型、同思考等级的账号里，先用
  **周额度最快重置**的那个，不看谁剩得多——快重置的账号剩下的额度很快清零，
  先花它；重置得晚的（比如还有整周）留着以后用，这样总额度最不容易浪费。已用尽
  或冷却中的账号跳过。额度接口没给周重置时间（或时间已过）的账号排在后面，按
  剩余额度（取 5 小时与每周窗口中较紧的一个）从多到少。多个会话同时换号时，往
  快重置的几个账号上分散。平时不产生任何额外请求；读到的额度 2 分钟内复用。
- **怎么接着跑**：换号后插件代你发一条「请接着完成刚才没有做完的部分」，
  时间线上只显示一行提示，例如
  `lgxglm 额度已用完（13:50 重置），已切换到 ldlglm/GLM-5.4 继续`。在 Paseo
  里仍是原来那一轮，不显示失败，也不显示这条续跑消息（重新打开会话时它显示为
  一行通知）。如果失败发生在本轮开始之前，则改为在新账号上重发你原来的消息。
- **其它会话**：按账号整体处理。用完的那个账号上的其它会话也会一并换走，提示
  「后续请求改用 …」；之后在这个账号上新建的会话或发出的消息，会在请求之前先
  换走，提示「本会话改用 …」。不是这个账号的会话不受影响。
- **冷却**：用完的账号记为不可用，直到错误信息里给出的重置时间；错误里没有
  就取额度接口返回的重置时间；都没有则 15 分钟后再试。冷却只记在 provider
  进程内存里，reload 或重启后清空（之后遇到失败会重新记录）。
- **所有账号都用完**：本轮失败，并提示每个账号的重置时间，例如
  `所有 Coding Plan 账号的额度都已用完：binglm（13:50 重置）、lgxglm（明天 10:56 重置）`。
- **你的手动选择优先**：冷却开始之后你手动选的模型不会被提前换走，会照常在该
  账号上请求，失败时才按上面的流程切换。切走之后不会自动切回，想用回原账号
  在模型选择器里重新选即可。
- **什么情况不切换**：并发限制、引擎过载等 ZCode 自己会重试的错误
  （1302/1305/1312/3002/1234）；扫码登录的账号、非智谱模型；子代理（Agent
  工具派生的子会话）不单独切换，它们在旧账号上失败会按原有方式报给主会话。
- **切换途中停止**：点停止（或发送新消息替换当前轮）时若正在换号，本轮以
  「额度已用完（…重置），已停止，未自动继续」结束；ZCode 已经排队的续跑会被
  立即停掉，不会背着人继续执行。

API Key 只用于向智谱查询额度，不会发给 Paseo 客户端：设置界面里的账号列表
只有 Provider 名称。

尚未验证（开发期间未向智谱发送任何请求，以下留待真实客户端验收）：Paseo
的模型选择器是否跟随插件上报的当前模型；ZCode 对进行中的一轮是否立即应用
`session/setModel`（两种情况都已处理）；智谱各类额度错误文案的识别基于
错误码与关键词，样本之外的措辞若不带错误码可能识别不到，此时照常报错。按周
重置时间排序只有单元与 mock app-server 测试覆盖；真实额度接口的周窗口带不带
`nextResetTime`，只在一台机器的四个账号上看到过（都带），不带时退回按剩余额度
排序。

### 自动模型：`自动/GLM-5.4`（不用自己选账号）

上一节里可以互相切换的账号，在模型选择器里各有一份模型条目
（`binglm/GLM-5.4`、`lgxglm/GLM-5.4` …）。同一个模型只要有至少两个账号提供，
列表最前面就多一条「自动/GLM-5.4」：模型不变，用哪个账号由插件来选。

- **什么时候选号**：新会话打开时选一次，规则同上一节（查一次额度接口、2 分钟内
  复用，先用周额度最快重置的账号；几个账号打平就留在 ZCode 默认的那个上），时间线上
  提示 `已自动选择 lgxglm/GLM-5.4`。之后一直用这个账号：只有它额度用完进入冷却
  （发消息之前，或这一轮失败时）才换，流程和提示与上一节相同，模型选择器始终
  显示「自动/GLM-5.4」。
- **重新打开的会话**：留在它上次运行的账号上（只要那个账号没在冷却），不查额度、
  不提示；那个账号在冷却里，才重新选一次并提示。
- **手动选「自动」**：在模型选择器里选「自动/GLM-5.4」会当场重新选号并提示；已经在
  自动模型上时再选一次也是重新选号。只改思考等级不换账号。
- **默认模型**：ZCode 新建会话时默认用的模型，如果这些账号也提供，插件就把它报成
  对应的自动模型，新建会话不用选任何东西。Paseo 里已经记着具体账号的会话和智能体
  不变，要用自动模型得手动选一次。ZCode 默认用的如果是池外账号（比如内置的
  BigModel 套餐）的同名模型，也不动：那是在别处计费的。
- **思考等级和上下文窗口**：与该模型在第一个账号上的条目相同。
- **和开关的关系**：「自动」条目不看「额度用完自动切换账号」开关，什么时候都在。
  开关关着时，选自动模型照样会选号（打开会话、手动选「自动」时），但之后不自动
  换号：额度用完照常报错，重新打开会话或再选一次「自动」才会换。
- **账号不够两个时**：某个自动模型背后的账号只剩一个，选它就等于选那个账号自己的
  模型，选择器如实显示具体账号；一个都不剩，则和别的不可用模型一样报错。
- **哪些模型有「自动」条目**：同一个上游里至少两个账号都提供的模型。只有一个账号
  提供的没有；两个不同上游各只有一个账号提供的也没有——不同上游的账号不能互相
  顶替。几个上游都提供同一个模型时，由账号最多的那一组支撑。

尚未验证（开发期间只跑了 mock app-server 的测试，未做真实客户端验收）：Paseo 的
模型选择器是否显示并一直保持「自动/GLM-5.4」；Paseo 新建会话时是否传入具体
账号的模型（传了就不会走自动，需要手动选一次「自动」）；条目的说明文字在 Paseo
里显示在哪。

## Skills 注入开关（默认开启）

ZCode 会把可用 skills 的清单（名称、描述、路径）放进模型上下文，模型再用
`Skill` 工具按需加载。哪些 skills 被注入，可以在 Paseo 里看到，也可以选。

- **总开关「注入 Skills」**：ZCode 会话输入框的 Features 面板里的选项，按会话
  保存，任何窗口宽度下都不平铺在输入框的控件行上。和 dsh 插件的
  「智能体团队」一样是二选一的下拉（**Skills 开** / **Skills 关**），
  面板那一行直接写出当前的选择——Paseo 把布尔型的 provider 设置画成
  一个两种状态同色的图标，只有悬停提示才看得出开还是关。选项值是字符串
  `"true"` / `"false"`；仍按布尔值写入的客户端照样生效。关闭后
  ZCode 打开会话时不带 `Skill` 工具，每条消息也带上 `toolDenylist: ["Skill"]`；
  ZCode 只在这一轮的工具里有 `Skill` 时才生成清单，所以从下一条消息起不再
  注入。已经进入对话历史的清单不会被删掉。
  Paseo 没有让插件要求「始终折叠」的开关：它从最宽的一档控件行布局开始，
  取第一档估算宽度放得下的，只有最宽的一档放不下才把设置收进 Features 面板。
  所以选项标签发给 Paseo 时用零宽空格补到 586 个码点，Paseo 按每码点 7px
  估算时超过 4096px，而输入框最宽 820px，控件行永远放不下。零宽空格在
  面板和菜单里按真实文字排版，不占宽度，显示不变。连带变化：ZCode 会话的
  控件行整排进入 Paseo 的紧凑档，没有下拉箭头，思考档位只剩图标。这个办法
  依赖 Paseo 0.21.4 的内部估算方式，将来的 Paseo 如果改成按真实文字测宽，
  设置会回到放得下就平铺。
- **重新开启**：会话是在开启状态下打开的，关掉再打开从下一条消息起恢复；
  会话是在关闭状态下打开的，开启时提示「重新打开会话后才生效」，因为 ZCode
  保留的是打开会话时的工具列表。
- **「Skills」按钮**：ZCode 会话输入框的 Features 面板里（在设置下面），
  点开是当前会话的 skills 列表。
  可以搜索，按来源分组（当前项目、用户目录、`~/.zcode/skills`、
  `~/.agents/skills`、ZCode 插件），每个 skill 一个开关，也可以对当前筛选
  结果全部开启或停用。会话关闭了总开关时，列表上方说明这份清单目前不注入。
- **列表怎么用**：搜索框右边是「刷新」按钮，点了重新读取 ZCode 的目录（刷新期间
  按钮显示进度并禁用重复点击）；搜索框下面是计数（共几个、开启几个、停用几个）和「全部开启」
  「全部停用」，再往下按来源分组；每个 skill 左边是名称、位置和描述，右边是
  开关（读屏念出来的是 skill 的名字）。开关一点就先显示、随后保存，连着按几个
  都会保存。没能保存时在列表上方提示「保存失败：…」，开关拨回已经保存的状态；
  列表读不出来时提示原因并提供「重试」，这时不显示搜索框、计数和按钮；当前
  ZCode 不支持 skills 目录时说明需要升级。会话目录在 skill 文件删除后还会
  短暂保留旧条目，列表只显示 SKILL.md 仍在磁盘上的 skill，已删除的立即消失。
  对话框里列表的宽度跟着对话框走。
- **设置页「ZCode Skills」**：Paseo 设置 → Plugins → `ZCode Skills`。这里
  列的是用户级和插件级的 skills，不含某个项目自己的；两处列表改的是同一份
  配置。
- **逐个开关写到哪**：ZCode 自己的用户配置 `~/.zcode/cli/config.json` 顶层的
  `skill` 字段，形如 `{"<SKILL.md 绝对路径>": {"enable": false}}`。所以 ZCode
  桌面版和 CLI 同样生效，所有 ZCode 会话都会跟进：新开的会话立即生效，运行
  中的会话一秒左右跟进，界面在这之前提示「正在把改动套用到当前会话」。
- **由项目配置决定的 skill**：项目的 `zcode.json` 或 `.zcode/config.json` 里
  也设置了这个 skill 时，项目配置优先，列表里这一行只读并标注「由项目配置
  决定」。
- **同一个 skill 从多处加载**：ZCode 扫描多个目录，一个目录里的 skill 是另一个
  目录的软链时（比如 `~/.zcode/skills` 里放一批指向 `~/.agents/skills` 同名目录的
  软链），ZCode 会把它列两遍，也给模型两份。
  列表把指向同一份文件的路径合成一行，以文件自己的位置为准，其余位置标成
  「另从 … 加载」，并在上方说明有多少个 skill 是这样。开关对所有位置一起
  生效：ZCode 里按任意一条路径停用，整个 skill 都会被拿掉（4.1.2 实测）。
  列表的合并只管显示和开关。要让模型只拿到一份，删掉多出来的那个位置（比如
  那批软链）。删之前留意按软链路径停用的 skill：软链没了，那条停用就不再对应
  任何位置，skill 会重新打开，先把它们改按文件自己的路径停用。
- **改写用户配置时**：只增删 `skill` 字段里的条目，其它内容原样保留，原子
  写入。第一次改写前先把原文件备份到
  `~/.paseo/plugin-data/zcode/zcode-config.backup.json`；文件不是合法 JSON 时
  拒绝写入并提示。旧写法（`skills` 下的路径键）在改写时并入 `skill` 字段。
- 旧版 app-server 不认识 `toolDenylist` 时，会话照常打开（带上 MCP 服务器、
  不带开关）并记一行日志，不影响使用。

尚未验证（留待真实客户端验收）：真实桌面客户端里控件行和 Features 面板的样子
（隔离实例里用假的 app-server 核对过：草稿输入框和已有会话的控件行从 414px 到
4486px 都保持折叠，面板里写出当前选择，在面板里切换开关、打开 Skills 列表都
正常）；合并后的行已确认在
客户端里合成一行，行上的标注和上方的说明未逐一核对（列表、逐个开关和保存
本身已在真实客户端里用过）；关闭开关后
模型是否确实不再加载 skill
（live 脚本只确认了参数被接受，没有向模型发请求）；子代理（Agent 工具派生的
子会话）是否跟随总开关——按 ZCode 4.1.2 的代码，打开会话时的开关会传给
子代理，运行中关闭只作用于主会话的回合。

界面的这一版（组件库列表、宿主设置卡片、保存失败的就地提示）是在隔离实例里
用一个假的 ZCode app-server 验收的。真实客户端里的样子，以及会话的几种状态
（总开关关闭、正在套用改动、改动迟迟不生效）下列表上方的提示，还没有在真实
会话里核对。

## Accounts

Coding-plan accounts are used through API keys only. The plugin never reads
the desktop app's OAuth login for model requests: its access token expires,
and exchanging it for a short-lived project token used to fail running Paseo
sessions until the desktop app refreshed the login. Connect each plan with an
API key in ZCode's coding-plan account settings and its models become
selectable. An account that only has an OAuth login is left out of model
selection (with a log line naming the provider) and out of the usage display.

The plugin still requires the CLI to be signed in (`zcode login`), but that
login is not used as a model credential.

## How it works

The plugin spawns `zcode app-server --stdio` from the installed ZCode desktop
app and speaks the ZCode Protocol (newline-delimited JSON over stdio). Because
the app-server shares the same session store as the ZCode desktop app
(`~/.zcode`), sessions created from Paseo also show up in ZCode, and existing
local ZCode sessions are listed in Paseo's session picker.

## Requirements

- macOS (Apple Silicon or Intel) with the ZCode desktop app installed at
  `/Applications/ZCode.app` (or set `ZCODE_CLI_PATH` to a `zcode.cjs`). The
  built-in provider config is looked up under the app's cache directory for
  the running architecture (`darwin-aarch64` or `darwin-x86_64`).
- The ZCode CLI must be signed in (`zcode login`) — the app-server shares the
  desktop app's session store. This login is not used as a model credential:
  coding plans must be connected with an API key (see Accounts).
- Encrypted credential values are decrypted in-process: legacy `enc:v1:`
  values via the deterministic fallback secret, and the desktop app's newer
  `enc:v2:os:` / `enc:v2:env:` values via the macOS keychain entry
  `ZCode Credential Encryption` (indexed by the resolved credentials.json
  path; Linux uses Secret Service) or the `ZCODE_CREDENTIAL_SECRET` /
  `credential-secret` managed secret. The plugin only decrypts; the desktop
  app owns writing credentials and the keychain key.
- Paseo >= 0.18.2.

## Capabilities and limits

- Prompting, interrupting, model / mode / thinking-level switching, permission
  prompts, usage accounting per model request. As each main-turn model request
  commits, a compact `Token 用量` notification reports that request's input /
  cache-read / cache-write / output counts and its generation speed
  (`速度 186 tok/s`). ZCode pushes the per-request usage snapshot on
  `session.updated`, so a multi-step turn shows accounting while it is still
  running and the context meter advances with it; compact, title and subagent
  requests are not counted. The speed is output tokens over that request's
  generated-content time (first → last content frame; the idle tail up to the
  closing event is not decoding), the same decode-only definition ZCode's own
  `tokensPerSecond` uses. Because the app-server forwards only delta frames, a
  tool call, the model commit or the turn completion closes each segment.
  Frames the app-server batched into a burst compress the arrival span to
  milliseconds; such requests fall back to the request's wall span (anchored
  at its start frame, the previous commit or the turn start), which includes
  queueing and thinking and therefore understates rather than inflates. A
  figure beyond 1000 tok/s is a forwarding artifact either way, and the row
  omits the speed rather than report it. Older app-server
  versions that never push per-request usage fall back to one row at turn
  completion. A snapshot with identical numbers and no model streaming since
  the last row is the app-server re-broadcasting the final request's usage as
  the turn settles, and is dropped instead of becoming a duplicate row. Usage
  rows are live-only: Paseo persists them with the agent
  timeline, while replaying notifications on every reopen would duplicate
  them; `session/usage` totals still seed the context meter when a session
  opens.
- Model reasoning streams into the timeline while a request is still
  generating: a snapshot of the thought so far is forwarded at most every
  500 ms (starting with its first non-blank chunk) and keeps one growing
  reasoning row. A long thinking phase is therefore visible as it happens
  instead of leaving only the running indicator until the model calls a tool
  or finishes its request; the final snapshot lands with the tool call,
  assistant message or turn end.
- ZCode's generic `AskUserQuestion` flow uses Paseo's native question form.
  The plugin answers `interaction/requestUserInput` as a `question`
  permission and maps Paseo's form answers back to ZCode's
  `{action:"accept", content:{answers}}` shape. Plan approval keeps its
  dedicated plan card.
- The call's timeline row outlives the question form: it shows the questions
  and their options as soon as the model names the call, labelled by the first
  question's header, and the answers once the call settles. Live, these are the
  answers the plugin forwarded; a replay reads them from the line ZCode says it
  gave the model (`"question"="answer"`), which is all the session store keeps
  of them.
- A question stays open until the user answers it in Paseo, however long
  that takes. ZCode's own auto-resolution (on by default there) closes a
  question nobody answered five minutes after it was asked and tells the
  model the user gave no answers; its countdown is not reported over the
  protocol, so in Paseo the question would only look skipped. The plugin
  turns the preference off in its reply to `session/requestRuntimePreferences`;
  an app-server that never asks keeps its own default.
- ZCode's slash-command catalog is published to Paseo. Commands this provider
  can execute are `/compact` (via `session/compact`), `/goal` (via
  `session/goal`), `/fork` (via `session/fork`), `/workflow` and `/dwf` (via
  `session/send` when ZCode advertises dynamic workflows), custom prompt
  commands (via `session/send`), plus provider-local `/tasks`,
  `/stop-task <taskId>` and `/usage`. UI-only commands (`/help`, `/model`,
  `/mode`, `/effort`, `/new`, `/resume`, `/plugins`, `/login`, `/locale`, …)
  are hidden because they only work in ZCode's own client. Command results and
  errors appear as timeline notifications and settle the Paseo prompt.
- Dynamic workflows (ZCode 4.x) can be launched with `/workflow` and managed
  with `/dwf`; both run through ZCode's own command path, so the workflow
  script confirmation and run lifecycle stay inside ZCode. Paseo's provider
  timeline has no workflow row type, so a run appears through its Workflow tool
  card and background activity rather than as a workflow panel; workflow actor
  child sessions are not attached as Paseo subsessions.
- Goal state (`session.target`) renders as a stable Goal row with objective,
  status, token budget and elapsed time; it refreshes after goal commands,
  goal-related state updates and turns while a goal is active. Context usage
  from the snapshot feeds Paseo's context meter.
- Compaction is visible: manual `/compact` and automatic compaction emit
  Paseo's compaction timeline item (`loading` / `completed`), and failures
  produce a warning. ZCode projects every change of a compaction onto a
  `session.updated` event (`started`, `retrying`, `completed`, `failed`,
  `interrupted`, `skipped`), whichever kind it is; the `/compact` request's
  own state updates cover only the manual kind, which is why an automatic
  compaction used to pass without a row. A compaction opens exactly one
  loading row, with its pre-compaction token count, and its end settles that
  row: Paseo closes only the newest loading row, so a second one (the
  request's and the event's, or a retry) would keep spinning. Only a
  main-turn request's text is shown as the assistant's reply: the summary a
  compaction writes is committed the same way, and it used to appear as a
  message of its own. History replay restores one marker per compaction
  (ZCode records each as two parts of one message), plus goal-verification
  notices and fork notices, from the persisted transcript.
- Forked ZCode sessions (`sessionKind: "fork"`) are included in Paseo's
  session-import picker; auxiliary side chats and child sessions stay out.
  `/fork latest` or `/fork <checkpointId>` creates a fork and reports its
  session id for import.
- Background tasks can be listed with `/tasks` and stopped with
  `/stop-task <taskId>`; the task rows themselves remain display-only.
- Work that outlives ZCode's turn keeps the agent showing as running. ZCode
  ends the main turn as soon as the model stops, even while the subagents it
  dispatched or a background shell are still at work, and Paseo's plugin
  protocol has no background-work channel. The provider therefore opens a
  turn of its own for that work (`zcode:background-turn:<n>`) once no ZCode
  turn is active, and closes it when every task and every later ZCode turn
  has ended. Turns ZCode starts by itself meanwhile (a finished subagent
  wakes the model) run inside it instead of letting the status flicker.
  A message sent while it is open follows Paseo's usual
  interrupt-then-replace path: the background turn ends, the tasks are left
  alone, and it reopens once the reply's turn ends. Stop ends the background
  turn and, unless a message follows within two seconds, asks ZCode to
  cancel the running tasks (`session/stop` alone only aborts the active
  turn). ZCode 4.2.0 then starts a turn of its own to report the
  cancellation, and `session/stop` cannot end that turn: it aborts only a
  turn `session/send` started, so a turn ZCode started by itself runs until
  the model stops, and Paseo shows it as running meanwhile. If ZCode keeps
  an absorbed turn running after the stop, the next prompt is
  bound to that turn as its own Paseo turn, so its end is reported instead of
  being swallowed with the closed background turn. After
  a stop or a failed turn, leftover work does not reopen the background turn
  until the next prompt or reopen, so the error is not covered up.
- Pausing a run maps ZCode's `turn.completed` (`resultType: "cancelled"`) to a
  canceled Paseo turn: no system error is appended and the prompt is not
  rolled back. Only execution error result types close the turn as failed.
- ZCode 4.x reports provider and execution failures as a first-class
  `turn.failed` session event. The plugin settles the Paseo turn from it (and
  still accepts the older computer-use failure event, without double-reporting),
  so an agent stops showing as running once ZCode has already failed the turn.
- ZCode 4.x activates a resumed runtime asynchronously and keeps a resident
  session pool that can reclaim sessions without subscribers. Opening waits for
  `session/lifecycle/ensureReady` and subscribes before the model-catalog probe
  creates and closes its throwaway session; a `Session runtime is not ready`
  reply is retried briefly, including when reading subagent transcripts.
- ZCode 4.x asks the client for the session reply language and, for remote
  credential storage, for a credential cipher. Paseo answers the former with
  the ZCode default (`null`) and declines the latter explicitly, which keeps
  those requests from failing their response schemas.
- Model labels include the provider name. Model and reasoning selections are
  confirmed before the session becomes ready and travel with every prompt;
  changing the mode or reasoning level preserves the selected model.
- Configuration follows official snapshots and `state.updated` notifications.
  The plugin rereads the session before sending or configuring and supplies
  its revision so a concurrent change cannot silently send with stale state.
  A request ZCode refuses because the revision has moved (`-32009`; nothing
  was done) is reread and sent again, up to two more times; any other
  refusal is reported at once. The reread waits for a stop's cancellation of
  background tasks to finish, since every task it cancels moves the revision
  and a message sent right behind a Stop used to be dropped that way.
  Plan mode follows the official `session.updated` event's `planEnabled` flag;
  ZCode snapshots report the underlying permission mode.
- ZCode todo snapshots and background terminal lifecycle events are mirrored
  into Paseo's todo and shell-call timeline items. A `TodoWrite` call's tool
  row lists what that call wrote, with the count of it completed as its
  label; the todo item shows the list as it stands. Paseo's provider timeline
  does not expose the per-process stop control shown in ZCode's own panel.
  A background task (including a shell command ZCode moved to the background
  after its timeout) is forwarded once per lifecycle state: ZCode keeps ended
  tasks listed and every prompt re-reads the session, while Paseo merges two
  tool rows only inside one turn, so replaying the inventory would add a row
  under each new message. While a task runs, its growing output refreshes the
  row only inside the turn that row landed in; elsewhere it would show up as
  a second row. A replayed reopen rebuilds the timeline and restores the rows.
- Subagents spawned by the Agent/Task tool are rendered as nested subsessions
  under their Agent tool call: Paseo shows each child session with the
  subagent's own transcript and outcome. Discovery uses ZCode's
  `session/subagents` listing; running children are followed by polling their
  snapshot (the app-server does not push child-session events), with a short
  backfill re-read after they finish. Child sessions are read-only (Paseo
  cannot prompt them) and only one nesting level is rendered. Subagent-kind
  background tasks no longer show up as empty shell cards when subsessions
  render. Hosts that do not negotiate `session.subsession` keep the previous
  rendering: an Agent tool card with the final summary plus a generic
  background-task card.
- Each ZCode session is rebound to the Paseo session that opens it now, and
  close/open inputs are serialized per ZCode session. A failed open discards
  its state instead of leaving the next open bound to the failed Paseo session;
  otherwise a re-attached child could announce a parent Paseo already closed,
  and Paseo responds by terminating the whole provider connection (every ZCode
  agent on it shows `Provider parent session did not negotiate
  session.subsession`).
- Tool rows recover their arguments from ZCode's scheduled tool events and
  persisted `state.raw` data when no streaming `tool_call` was delivered, so
  Shell/Read rows keep the command or path instead of rendering as bare
  labels. If the arguments never arrived at all, the row falls back to the
  tool name rather than an empty structured card.
- Permission cards include the requested command and reason. ZCode's repeated
  announcements for one outstanding permission are coalesced into one card;
  separate permission request IDs remain separate prompts. The answer goes
  back as the chosen option's own `response`
  (`{decision, reason?, permissionUpdates?}`), the shape ZCode 4.1.2
  validates strictly: its older `{approved}` form makes the app-server fail
  the request, which turned every approval into a denial. Options without a
  `response` belong to an older app-server and are still answered with
  `{approved}`.
- Plan approval requests from `ExitPlanMode` appear as actionable plan cards in
  Paseo with the full plan text rendered in the card body (sent as
  `metadata.planText`, the field Paseo's plan card displays); approving returns
  the answer ZCode expects to leave plan mode and begin implementation.
- Image prompts are supported through ZCode's native image attachments on
  `session/send`; they do not depend on MCP. Paseo passes image MIME type and
  base64 data through the official ZCode app-server protocol.
- Images a tool returns (a `Read` of a picture, an MCP tool's screenshot) are
  shown in the timeline as image rows of this plugin's own (`zcode-image`),
  one per image, after the rows of the calls that returned them — live and on
  history replay alike, in a subagent's transcript too. A row carries only a
  reference: the `zcode-artifact://` URI ZCode keeps the image under, the
  absolute path of the file the tool read where it is known, and the image's
  pixel size. The bytes stay off the timeline; the row asks the daemon for
  them over the plugin's `zcode.image.load` RPC and shows them as a data URL.
  None of this reaches the plugin over the protocol: a tool result carries
  only the text beside an image (`[Attached image/png: Read image]`), and the
  snapshots `session/read` and `session/messages` return leave a tool part's
  attachments out. So both are read from ZCode's own store, the way a rewound
  session's branch record is: the reference from the tool call's part in
  `~/.zcode/cli/db/db.sqlite` (read-only through `node:sqlite`), the bytes
  from `~/.zcode/cli/artifacts/<session>/`, falling back to the original
  file. A file is served only when its bytes are a PNG, JPEG, GIF or WebP of
  at most 32 MiB, so a reference is no way to read another file off the
  daemon's disk; a relative path is not looked up at all. A row whose image
  is gone from both places says so in its place, as does one ZCode still
  keeps in a format or at a size this side does not show. At most 20 images
  of one call are shown, and none for a call that failed or is still running.
  An image keeps its proportions in a frame never wider than 720 px nor
  taller than 540 px, and a small image is shown at its own size. ZCode files the
  parts of a step, with their attachments, once the step's last call has
  settled — a `Read` beside a slow shell command is only filed when that
  command ends — so live the store is read as each call settles and then
  again with growing delays while the call's turn runs; a store that cannot
  be read counts as not written yet. On a replay each image follows its own
  tool row; live, the step's `Token 用量` row (reported as the model request
  commits, before its tools are done) comes before the images. Once Paseo
  folds the finished turn into its one-line tool summary they fold away with
  the tool rows, and come back when the summary is expanded. The text ZCode
  writes beside an image stays on the tool's own row. This depends on ZCode
  4.2.0's store layout; a ZCode update that changes it leaves the images out
  until the plugin follows.
- Archiving and restoring from Paseo update the ZCode desktop task index using
  the installed app's own repository. Archived and deleted ZCode tasks are
  hidden from the import picker. This uses an internal desktop component;
  incompatible ZCode updates report an error rather than claiming success.
  A desktop window may need its task list refreshed after a change from Paseo.
- ZCode's own archive button can fail before reaching the archive operation:
  `window-controller.mutateTask` reports `没有与任务地址匹配的 source`.
  This is a desktop controller/source matching error, including for tasks
  created outside Paseo. The plugin's archive operation does not fix that
  desktop button. Keeping the shared session store is intentional.
- Model-catalog probes use deferred persistence and leave no saved session.
- An explicit catalog request from Paseo (the model screen's refresh /
  discovery) always re-probes ZCode live — model or provider changes made in
  the ZCode app show up on refresh without waiting out the in-memory TTL.
  The 60-second probe cache only shields internal callers (session open and
  configure) from repeated throwaway probes. The same refresh re-reads the
  coding-plan accounts and registers them again when the desktop app
  connected or disconnected one, or wrote a newer built-in provider config.
- Paseo caches the provider catalog (models, mode labels) per agent and only
  re-discovers when the catalog cache key changes, so the key hashes the
  zcode CLI's identity (the model list is queried live from it) plus this
  plugin's own server sources and package.json. Plugin updates and ZCode app
  updates both invalidate the cached catalog on the next plugin reload.
- Coding-plan account providers (BigModel / Z.ai plans connected in the
  ZCode desktop app) are registered into the CLI at runtime and their models
  are selectable. Only API-key connections are used: the plugin reads the
  manual coding-plan API key from `~/.zcode/v2/credentials.json` and sends it
  as `apiKey` on each model request. The desktop app's OAuth login is
  deliberately ignored — its access token expires and the project-token
  exchange used to break running sessions until the desktop refreshed it.
  Connect the plan with an API key in ZCode instead; OAuth-only account
  providers are skipped with a log line. The registration only marks a
  connected account entitled: which models it offers, in what order and
  whether each is enabled come from ZCode's built-in provider config plus the
  provider rules in `~/.zcode/v2/provider_config.json`, the same way the
  desktop app resolves them, so a remotely released model needs no plugin
  change. Plan rate limits apply as usual.
- When Paseo reopens a persisted session with `history: replay`, the provider
  reads up to the latest 1,000 messages from the native ZCode snapshot and
  replays visible user, reasoning, assistant and tool rows, each tool row
  followed by the images its call returned, before marking the session ready
  (a store that cannot be read is replayed without its images). Hidden
  runtime context remains hidden, and only the active
  conversation branch is replayed (see rewinding below). A `history: skip` open
  still reconnects without rebuilding the old timeline.
- The plugin runs unsandboxed as the Paseo daemon user and launches the ZCode
  CLI with your existing credentials. Official-plugin MCP servers that need
  desktop auth headers (for example hexin) are not available inside
  provider sessions.
- MCP servers: each session gets the servers Paseo supplies, the daemon's own
  `paseo` server among them. Its URL names the agent, which is how the daemon
  knows which agent created a subagent and reports back to it; without it every
  call counts as top-level and a subagent never notifies its creator. The
  app-server takes a session's servers as a replacement for the ones its config
  files define, so the plugin reads those the way ZCode does — `zcode.json` and
  `.zcode/config.json` from the repository root down to the working directory,
  then `~/.zcode/cli/config.json`, falling back to the older `.agents/mcp.json`
  beside a file that names none — and hands ZCode both sets, Paseo's entries
  replacing same-named ones. A `paseo` entry in `~/.zcode/cli/config.json`
  therefore keeps serving the standalone desktop app while Paseo's takes its
  place in provider sessions. Only fields the protocol accepts are forwarded, a
  server ZCode could not load is left out with a log line, and the working
  directory ZCode itself would append to a `filesystem` server that lists none
  is appended. An app-server that refuses the list still opens the session
  without Paseo's servers and says so in the log. These rules were read from
  ZCode 4.1.2's app-server: a ZCode update that moves its config files leaves
  the affected servers out of provider sessions until the plugin follows.
- Steering a running turn is not implemented: the legacy `session/send` path
  rejects a second prompt while a turn is active, and Paseo only offers
  steering when the provider declares `prompt.steer`. Session lifecycle
  restart, MCP Apps/CUA/browser surfaces and workspace hook/MCP trust reviews
  likewise remain ZCode-client features; their protocol methods are not
  exposed by this provider.
- Rewinding uses Paseo's own entry point: hover a user message → 回退到此消息
  → 回退对话 / 回退文件 / 回退对话和文件 (`session.revert.conversation` /
  `.files` / `.both`). 回退对话 withdraws the message and everything after it
  and puts its text back in the composer for editing. Each user message
  carries its ZCode message id as the revert token: a replayed one straight
  from the snapshot, a just-sent one through a `user_message` echo that Paseo
  folds into the prompt it already shows. ZCode has no rewind RPC, so the
  provider sends `/rewind conversation|code|both <messageId>` through
  `session/send`; ZCode runs it as a turn of its own that is never reported
  as a Paseo turn, and the revert request settles on that turn's
  `turn.completed` (30 s timeout). ZCode ends a declined rewind as a
  successful turn too (no checkpoint covers the message, or the message is no
  longer on the active branch), so the scopes announced on `rewind.triggered`
  decide whether it took effect; a decline fails the request with a Chinese
  reason and changes nothing. ZCode takes workspace checkpoints only before
  file tools such as Write / Edit, never around shell commands, so 回退文件 is
  unavailable for a message whose changes were made from a shell. A files-only
  rewind keeps the timeline and reports the restored files as a notice. After
  a conversation or combined rewind Paseo closes and replays the session; the
  restored-file half of a combined rewind is reported after that replay,
  which drops rows sent before it.
- ZCode deletes nothing when it rewinds: the messages stay stored and the
  session row records the active branch (`keptMessageIDs`,
  `branchCutAfterMessageID`). The app-server still returns every persisted
  message and does not expose that record over the stdio protocol, so a
  replay selects the active branch the way ZCode itself does. The record is
  read from `~/.zcode/cli/db/db.sqlite` (the session table the archive
  feature already reads), read-only through `node:sqlite`; rewinds made in the
  ZCode client therefore show up in Paseo too. When the record cannot be read,
  the replay keeps every message except the rewinds this connection saw live.

## Development

Run `npm test` for regression coverage and `npm run typecheck` for TypeScript
checks. Reloading the plugin closes every connected ZCode turn. Use
`npm run reload:check` to inspect live ZCode agents, then `npm run reload` to
check again and load server changes. It refuses to reload when any ZCode
agent is running, initializing, awaiting permission, or cannot be inspected.
Background work counts as running, so a subagent fleet still at work also
holds the reload back.
This is a snapshot check: avoid starting tasks during the reload. Changes to
documentation, tests, or development scripts do not require a reload.

`node tests/zcode-skills-live.cjs [工作目录]` checks the Skills switches
against the installed ZCode. It starts its own app-server, opens sessions that
are never sent to and never persisted, and switches a skill off only through a
config in a scratch repository: `~/.zcode/cli/config.json` is read, never
written.

`node tests/zcode-question-live.cjs [等待秒数]` checks against the installed
ZCode that a question is still waiting (330 seconds by default, past ZCode's
five-minute auto-resolution) and that an answer given after that reaches the
model. It starts its own app-server and sends one prompt in a session that is
never persisted.

## 崩溃恢复与错误呈现（2026-11 加固）

- app-server 子进程 spawn 失败（如 node 路径无效）会立即让全部在途请求
  失败，不再挂满超时；进程意外退出时，就绪会话会收到
  `session.runtime_failed`（进行中的 turn 标记 failed），重新打开会话即可
  恢复，不再出现事件流断供后回合永不结束的挂死。
- 请求错误保留结构化错误码，常见类别（401/402/403/404/429 与额度、限流、
  认证失效、上下文超限的消息模式）映射为中文提示；未决权限登记与
  无监听者事件队列均有上界。
