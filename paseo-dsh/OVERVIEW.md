# dsh (DeepSeek) for Paseo

Registers the local DeepSeek coding agent (`dsh`, from
`@deepseek-ai/dsh` or the DeepSeek Harness desktop app) as a native Paseo
provider. dsh sessions appear in
Paseo alongside Claude Code, Codex and ZCode: you can start sessions in
any project directory, send prompts, rewind to an earlier message to
withdraw or edit it, watch the timeline (reasoning, tool calls, the images
they return, replies),
answer permission prompts, and switch models, reasoning effort, dsh Agent
presets, dsh permission presets and dsh Agent Teams independently, see
which skills a session injects and switch them, and choose which installed
dsh new sessions start from.

## How it works

The plugin uses Paseo's built-in ACP adapter (`runAcpProvider`) with a
custom connector that spawns:

```
<node> <dsh> --profile acp
```

or, when the DeepSeek Harness desktop app is installed, the `dsh` command
the app ships, which runs the dsh the app carries:

```
<DeepSeek Harness.app>/Contents/Resources/runtime/cli/bin/dsh --profile acp
```

`dsh --profile acp` serves the standard Agent Client Protocol (ACP v1)
over stdio, which is dsh's supported automation surface (the same one
used by out-of-process subagents and test harnesses). The already-running
`dsh web` instance or DeepSeek Harness app is not controlled by this
plugin; they share the same `~/.dsh` home, so the DeepSeek account you
logged in with there authorizes ACP sessions too, and persisted sessions
are visible to all of them.

### Why a custom connector

Paseo's adapter reattaches persisted sessions with ACP `session/load`,
while dsh only implements `session/resume` (and rejects `session/load`).
The connector translates in flight:

- `initialize` responses gain `agentCapabilities.loadSession = true` so
  Paseo enables session persistence and listing;
- outgoing `session/load` requests are rewritten to `session/resume`.

Because `session/resume` does not replay history, the plugin reads the bounded
dsh JSONL session log when Paseo reopens a persisted session with
`history: replay`. Visible user, assistant, reasoning, tool and PTC sub-call
rows are emitted before the restored session becomes ready; injected runtime
context remains hidden. A `history: skip` open reconnects without rebuilding
the old timeline. Replay is limited to the latest 4,000 timeline rows and the
newest 50,000 log events; oversized logs keep their newest window instead of
disabling replay. dsh appends one Zstandard frame per durable flush, so the
reader walks the frames by their headers and decodes each one from its own
byte range: `zstdDecompressSync` carries on past the end of a frame on Node
26, and on Node 22 past one that ends on a 16 KiB boundary. A frame left
incomplete by an interrupted flush is skipped whole. `replace` surface
operations (rewind markers, compaction checkpoints) hide the events they
shadow, so a rewound or compacted session replays exactly its visible
transcript. The underlying dsh session keeps its full context either way.

### dsh discovery

`DSH_BIN` names the dsh bin script outright (absolute path). Otherwise the
plugin looks in four sources and takes the first dsh one has:

- **desktop**: the DeepSeek Harness desktop app — the bundle
  `DSH_DESKTOP_APP` names, else `~/Applications/DeepSeek Harness.app`, then
  `/Applications/DeepSeek Harness.app`;
- **global**: a global `@deepseek-ai/dsh` install, which is what `dsh` runs
  as in the user's shell: under the prefix named by `npm_config_prefix`, then
  under each nvm-managed node from the newest down
  (`~/.nvm/versions/node/<version>`), then under `/opt/homebrew` and
  `/usr/local`. The Paseo daemon is started by the app, so its `PATH`
  usually lacks nvm's bin dir and a `PATH` lookup never sees a global
  install;
- **path**: `dsh` on the daemon's `PATH`;
- **npx**: the newest `@deepseek-ai/dsh` copy in the npx cache
  (`~/.npm/_npx/…`), which exists once you have run
  `npx @deepseek-ai/dsh web`.

The order is the user's, in `<PASEO_HOME>/plugin-data/dsh/cli.json`:

```json
{ "order": ["desktop", "global", "path", "npx"] }
```

The sources named are looked in in that order and every other follows in the
default order above, so `{"order": ["global"]}` puts a global install ahead
of the desktop app and changes nothing else. A name the file does not know
is skipped, the first mention of a source is the one that counts, and a file
that is missing or malformed leaves the default. The file is read each time
a dsh process starts, so an edit applies to the next session opened, and it
is part of the catalog cache key, so the catalog is discovered again under
the new order. Every `starting dsh acp` log line names the source its dsh
came from, `DSH_BIN` for the one that variable names.

The order is changed on the **dsh 来源** settings screen, without editing
the file. It lists the four sources in the order they are looked in, each
with where its dsh is installed and its version, marks the one a new session
is started from, and has a select for the source to look in first: naming
one moves it to the front and leaves the others in their order, and
「恢复默认」 puts the default order back. Both are stored at once and apply
to the next session opened; naming the default first source, or restoring
the default, leaves no file. The screen reads files only; no dsh is run to
find out what each source has. While `DSH_BIN` names a dsh, the screen says
that that one is run whatever the order says.

An install on disk is a bin script. It is spawned through a real node
executable when one can be found:
`DSH_NODE_PATH`, else, for a global install, the `node` beside it in the
same prefix (the two were installed together), else the newest `node` on
the daemon's `PATH`, in nvm, or in Homebrew. This is because the Paseo
daemon itself runs on Electron and dsh's launcher refuses Electron runtime
fingerprints; when none of those exist the daemon's own executable is the
last resort, which dsh's launcher may still reject by its Electron
fingerprint.

The desktop app is spawned through its own launcher instead, and no node
is picked for it. The app keeps the whole dsh package inside its
`app.asar`, an Electron archive, and the launcher runs that binary in Node
mode on the runtime the app carries. The plugin reads what it needs from the
archive — the preset patches of `@deepseek-ai/dsh-web-app` and the manifest
of `@deepseek-ai/dsh-tool-cordis` — from whichever side of an archive its
runtime reads: Electron, which the daemon's plugin hosts run on, patches
`fs` to read a path into one and will not let the archive be opened as the
file it is, and Node does the reverse. Before the reader took the first
side that answers, the daemon passed the desktop app over as not carrying
dsh and ran a global install instead. A preset patch is handed to dsh at
its path inside the archive: its `!!js` rows resolve packages from the
patch's own location, so a copy elsewhere would not do. The `dsh` command
the app offers to install (`/usr/local/bin/dsh`) is a link to that
launcher, so wherever one turns up, through `DSH_BIN` or on the `PATH`,
it stands for the app. An app without the package in its archive, or
without the launcher, is passed over.

A launch failure is confined to the connection that caused it. A session
whose working directory has disappeared (a review worktree removed after its
run, for example) fails with `dsh working directory no longer exists:
<path>` and a `dsh acp not started` log line; any other failed spawn
(runtime removed, descriptors exhausted) fails the same connection alone and
is logged as `dsh acp error`. Before, the spawn error went unheard and took
the plugin process down with every running dsh session.

The dsh process inherits the plugin process's environment with Paseo's
launch env for the session on top: the `PASEO_AGENT_ID`, `PASEO_AGENT_CWD`
and `PASEO_WORKSPACE_ID` Paseo gives every agent, plus what `paseo run
--env` and other plugins' `agent.open.before` hooks add. The plugin's own
`DSH_*` variables are assigned last, so a launch env value cannot replace
them. Before, the launch env was dropped, and a dsh agent could not read
its own Paseo agent ID.

## Requirements

- The DeepSeek Harness desktop app, or dsh installed globally
  (`npm i -g @deepseek-ai/dsh`), or the npx cache (run
  `npx @deepseek-ai/dsh web` once), or `DSH_BIN` pointing at a bin script;
  see dsh discovery above for which one is taken, and the **dsh 来源**
  settings screen for changing it.
- Node >=22.15.0 available to the Paseo daemon when dsh is an npm install
  (the current dsh session store uses Node's built-in Zstandard support).
  The desktop app carries its own runtime.
- A working LLM route for the `acp` profile. The auto-initialized profile
  defaults to `deepseek-official` with an API key; if your web profile
  uses a custom provider instead (for example a pi-ai route), configure the
  matching provider endpoint and credentials in
  `~/.dsh/profiles/acp/cordis.patch.yml` so Paseo sessions authenticate
  the same way. The Web profile's current model definitions, including
  reasoning-effort options, are overlaid automatically at discovery and
  session startup. Credentials resolve from `~/.dsh/.credentials.yaml`.
- Paseo >= 0.18.2.
- Installed from Git or npm, the daemon needs `npm` on its PATH when the
  plugin is installed or updated: the manifest's `build` step runs
  `npm ci --omit=dev --ignore-scripts` to fetch the runtime dependencies
  (`@agentclientprotocol/sdk`, `yaml`), which a local-directory checkout
  already has in its `node_modules`.

## Project modes

Paseo's native Agent mode selector offers dsh's **标准**, **PTC**,
**极简**, and **创造** modes (labeled compactly so the composer pill shows
the whole mode). Each selection mounts the matching dsh
agent-preset composition, so PTC changes the tool presentation and Minimal
and Creator load their dsh-defined tool and prompt sets. Paseo stores the
selection in the project agent configuration and passes it to the ACP process
when a session starts. Existing sessions retain their composition; create a
new session to use another mode.

The dsh permission preset is exposed as a separate **权限** session
setting. It uses dsh's live permission-preset catalog and service, so changing
it updates that dsh session's sandbox and approval policy without changing its
Agent preset. Option labels follow the dsh desktop app's zh-CN strings,
with 工作区内修改 shortened to 工作区修改
(仅可查看 / 工作区修改 / 完全权限), while the underlying values passed to
dsh stay protocol-level (`read-only` / `workspace-write` /
`danger-full-access`). Like every dsh setting below, it lives in the
composer's **Features** sheet instead of on the composer's control row,
whatever the window width. Paseo offers no switch for that: it walks five
control-row layouts from the widest and takes the first whose estimated width
fits, and folds the settings into the Features sheet only when the widest one
does not. So every option label leaves the plugin padded with zero-width
spaces to a length that Paseo's estimate (7px per code point) puts past
4096px; Paseo caps a composer at 820 CSS px however wide the window is, so
its control row never comes near that. The padding takes no room
where Paseo lays real text out, so the sheet and its menus read the same; a
Paseo that measures text instead of estimating it ignores the padding, and the
settings then return to the row when it has room. Paseo remembers the selection by project path and
applies it to new dsh sessions opened in that project. Paseo persists
discovered settings per agent and only re-discovers when the catalog cache
key changes, so the key hashes the plugin's own server sources and
package.json besides the dsh profiles — every plugin update automatically
invalidates the cached catalog on the next plugin reload. (Plugins run as
esbuild CommonJS bundles where `import.meta` is unavailable, so the source
root is resolved from `plugins.dsh.path` in Paseo's `config.json`, which
Paseo records for local, Git and npm installations alike, on every call, with
`DSH_PLUGIN_ROOT` as an override; an installation that `paseo plugin update`
deletes while it is hashed degrades to the shape fingerprint instead of an
error.)

## Capabilities and limits

- Prompting, interrupting, model and reasoning-effort selection, dsh agent
  presets, and permission prompts. Model choices come
  from dsh's live catalog (provider-grouped, flattened by Paseo).
  Reasoning efforts are listed per model: dsh reports its `thought_level`
  option only for the model selected at the time, and Paseo draws an agent's
  effort list from its catalog entry for the chosen model, so discovery
  selects every model in turn and records the efforts dsh lists for it —
  none for a model without declared `reasoningEfforts`. Until then every
  model carried the default model's list, so qwen4 offered Max (which dsh
  refuses with `unknown reasoning effort`) and lacked Medium.
- Paseo mirrors every `llm-pi-ai` provider's model list and
  `reasoningEfforts` from the Web profile into a temporary ACP overlay, so a
  model added under any provider in dsh Web (not only `bai`) reaches Paseo.
  For a provider the ACP profile already declares, the ACP endpoint and
  credential reference still win; providers only Web knows about carry their
  Web route into the overlay. Inline API keys are never copied, only
  `apiKeyEnv` names. Removing a model, changing its effort list, or adding a
  provider in dsh Web invalidates Paseo's catalog cache; refresh the provider
  catalog to see the update. dsh's "Provider default" effort (empty string) is
  stripped by the connector because Paseo's schema requires non-empty option
  ids, and an effort dsh leaves at that default is reported to Paseo as
  `off`; a model's list in Paseo is therefore dsh's own minus that first
  entry. A missing or malformed Web profile no longer fails the spawn: the
  last successfully written overlay is reused, and only when none exists does
  the session open without the overlay (dsh falls back to its own ACP profile
  models) with a log line explaining the degradation. The overlay and the
  agent-preset patch files are replaced atomically (written beside the
  target, then renamed): connections start in parallel, and a dsh process
  that read a patch while another connection was rewriting it used to see an
  empty file and exit with code 1.
- Permissions: dsh runs sessions under the `workspace-write` permission preset by
  default — sandboxed in-workspace operations run without prompts, and
  escalations (outside-workspace writes, wider sandbox) surface as
  permission prompts in Paseo. dsh's permission requests carry only a
  tool call id, so the connector enriches them with the title and input
  from the observed tool-call updates (Paseo's adapter otherwise fails on
  the missing raw input and dsh reports "no approval channel available").
  The separate 权限 setting maps to dsh's current permission preset
  service, including optional presets such as Auto review when the ACP profile
  has them enabled.
- Session import lists persisted dsh sessions for the project directory.
  Titles and last-activity times come from dsh's per-session projection
  cache, so entries no longer appear as bare session ids.
- `ask_user_question` is answered through Paseo's native question form.
  The bridge registers a `user-questions/request` answerer and hands the
  question to the connector through its event sidecar; the connector forwards
  the batch as a `kind: "question"` permission request, and the wrapper
  returns the form's answers to dsh. Only a live session's sidecar records are
  mirrored (see the catalog probe note below): a session mistaken for a probe
  never sees its question, and dsh waits for an answer that cannot arrive.
  Options, multi-select and free-text "Other" work; a single-select custom
  answer becomes dsh's `custom` field. `exit_plan_mode` uses the same
  channel, so plan review renders the plan in the timeline and accepts
  approve / keep-planning / feedback.
- Plan mode has no composer toggle — dsh itself enters it only through `/plan`
  and leaves with `/plan off`, so Paseo does not inject one (the 极简
  preset does not even include plan mode). Entering or leaving through dsh's
  own commands renders as a timeline notice. dsh's command registry is
  published as Paseo slash commands (`/plan`, `/compact`, `/goal`,
  `/permission`, …). A slash command is executed by dsh's command service
  through the bridge instead of being sent to the model; the command's text
  result appears as a Paseo notice.
- dsh Agent Teams (使用智能体团队) is a **智能体团队** setting beside
  the 权限 setting in the composer's Features sheet, offered only where the
  installed dsh provides the service
  (the base-backed `acp` profile does). It is a two-choice select
  (**团队开启** / **团队关闭**) rather than a toggle: Paseo draws a toggle
  for a provider setting as an icon whose state only appears in a tooltip,
  while a select spells the current choice out on its sheet row. dsh owns the
  selection: the choice is applied by the bridge plugin through
  `ctx.agentTeams.setEnabled` on the session's root agent and saved as a
  `team/mode` event in the root session's log, so it survives a reopen and
  dsh Web shows it too. A new session starts with Agent Teams off, as in
  dsh; once on, the root and every descendant get the four shared task tools
  (`team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`)
  and dsh's Team prompt beside the subagent tools they always have. Each
  change of the selection renders as a timeline notice, and each task
  revision updates one stable **Team** row (the board's tasks with status,
  owner, blockers and write scopes); a reopened session replays both from the
  log. The board is
  deliberately not Paseo's todo list: that panel shows the latest `todo`
  item only, so a second list would overwrite the model's own `todo_write`.
  `team_task_*`, `send_message`, `list_agents`, `interrupt_agent` and
  `wait_agent` calls render as labelled rows. Turning Agent Teams off keeps
  the tasks and the subagents, as in dsh. Only the root session's agent can
  change the selection; dsh's refusal or a failed save fails the change and
  leaves the toggle where it was. The bridge confirms whether dsh offers
  Agent Teams and what the session saved after every session open, because
  a resumed session can be registered after its response has left the
  connector.
- Skills (the `skill` tool and the catalog dsh publishes into the
  conversation before the model's first step) are shown and selectable: one
  **注入 Skills** setting per session, and a **Skills** list of every skill
  the session's dsh resolves.
  - **注入 Skills** is a setting beside 智能体团队 in the composer's Features
    sheet, per session and
    on by default, offered only where the session's dsh composition has a
    `skill` tool. Like Agent Teams it is a two-choice select
    (**Skills 开** / **Skills 关**), so the current choice stays spelled out
    on its sheet row; the bridge and dsh deal in a boolean, and a write that still
    sends one is accepted. Unlike Agent Teams the setting is Paseo's own: dsh
    has no switch for one session's Skill tool, so the bridge plugin takes
    the tool away with `ctx.tools.restrict`, the service dsh's own preset
    composition uses, and shadows every skill the session's dsh resolves the
    way it shadows a switched-off skill (below). Taking the tool away alone
    stopped being enough in dsh 0.3.0-rc.4: the catalog is published to every
    agent under the Skill tool's registration scope, one whose scope
    restricts the tool included, so only a registry layer with nothing
    invocable leaves it out. dsh's session log records the result: a
    `tool-removal` for `skill`, the next model request going without the
    tool, and a `skill` call from then on failing with `unknown tool
    "skill"`. A catalog already published stays in the model's conversation
    history, as it does when skills change in dsh itself; dsh's replacement
    message says it supersedes every earlier list. A session opened with the
    setting off never gets a catalog. Switching it back on restores the tool
    and dsh publishes the catalog again. Before each model step the bridge
    shadows again, so a skill the agent resolves only since — a project skill
    of a directory it moved to — stays out as well. The Skills list still
    reads each skill's own switch while the session injects none; whether it
    injects at all is the setting. Paseo remembers the setting per
    agent and replays it when the session is reopened, in time for the first
    prompt; the dsh process is started with that saved setting, so the
    setting opens showing it and the replay finds nothing to switch. A
    subagent started in a session that injects no skills starts without the
    tool and without a catalog. dsh's refusal fails the
    change and leaves the setting where it was; each change renders as a
    timeline notice. The setting is not written to dsh's session log, and
    dsh Web loads no bridge: a session continued there has its usual tools.
  - A model can be set to start its sessions with **Skills 关**.
    `skillsOffModels` in `<PASEO_HOME>/plugin-data/dsh/skills.json` names
    them, by model id, by the name of their provider, or by the name Paseo
    gives the model: `qwen4` matches `["qwen4","qwen4"]`. A local model asked
    only for short replies — the workspace titles and branch names Paseo's
    metadata generation asks of it, for one — then takes neither a catalog
    nor the Skill tool along. The file is read each time a dsh process
    starts, so an edit applies to the next session opened, and the plugin's
    own writes to the file keep the list. What Paseo saved for the agent
    still wins: a session saved with **Skills 开** opens on, on a listed
    model too, and the switch works on one as on any other. A session that
    names no model, a catalog probe for one, starts as the unlisted ones do,
    so the **dsh Skills** settings screen is filled as before. A session
    that switches to a listed model while it runs keeps injecting as it
    started; its switch is the composer's.
  - The **Skills** button in a dsh agent's composer (in its Features sheet,
    under the settings) and the **dsh Skills**
    settings screen are one list: the skills the session's dsh resolves,
    grouped by the source dsh reports (project and user `.agents/skills` and
    `.dsh/skills`, custom, dsh's bundled and runtime skills), with a switch
    per skill, a search box, a 「刷新」 button and all-at-once actions. 刷新
    reads the list again: with no session open, it first asks every live dsh
    session for the skills it resolves now, so a skill installed since shows
    without reopening a session, and it drops every remembered skill whose
    instruction file is gone from both the reported list and the
    switched-off list, so an uninstalled skill disappears even with no live
    session (a name only switched off and never reported stays, so it can be
    switched on again); with no live session it re-reads what sessions have
    reported. Each row has the skill's
    name, location and description on the left and its switch on the right,
    named after the skill for assistive technology. A switch moves when it is
    pressed and the switched-off list is saved right after it; switches
    pressed one after the other are all saved, as one save where they
    overlap. A change that could not be saved is said above the list
    (`保存失败：…`) and the list goes back to what is stored; a list that
    cannot be read says why and offers 「重试」, without the search box, the
    count and the buttons. The per-skill switches
    are one list for every dsh session and subagent, kept by this plugin in
    `<PASEO_HOME>/plugin-data/dsh/skills.json`: dsh has no skill selection of
    its own, and dsh Web still offers every skill. A switched-off skill keeps
    its place in dsh's registry and only stops being offered. The bridge
    registers a same-name entry in the agent's own scope layer that is
    neither model- nor user-invocable, and dsh's registry lets the nearest
    layer's entry win, so the next catalog leaves the skill out and a `skill`
    call for it fails with `skill "name" is not available for model
    invocation`. Every dsh process this plugin starts reads the list file and
    follows its changes within a poll, so a change reaches every agent it
    hosts, subagents included, before its next model step, and each session
    shows it as a timeline notice.
    Paseo closes the process of an idle session moments after opening it, so
    the list is mostly asked for while no process is there to ask. The bridge
    publishes each root agent's skills as it creates the agent, before the
    session's open is answered, into a catalog file of its process; the
    connector reads that with the open response and keeps it for the session
    and for its working directory. A session whose process is closed lists
    what its dsh resolved then, against the switched-off list as it is now,
    and says so; a skill switched off meanwhile is saved and applied when
    the process next runs. A session opened in a directory where another
    ran shows that one's, and one nowhere run yet shows what sessions have
    reported. Paseo's catalog probes publish the same way, which is what
    fills the **dsh Skills** settings screen, opened with no session. A
    skill dsh itself
    keeps from the model is listed as such; switching it changes nothing dsh
    does. Skills never keep an agent from starting: what dsh refused or
    failed is logged, and the agent runs with what dsh resolves by itself.
- Retries and compaction surface as they happen: `llm/retry` becomes a
  warning notice (with the failure's stable code mapped to a short Chinese
  explanation), and `compaction/start|summary|end` becomes Paseo's native
  compaction timeline item with manual/auto attribution. The start opens one
  loading row and the end completes it with the pre-compaction token count the
  summary reported: Paseo closes only the newest loading row, so the summary
  no longer opens a second one that would keep spinning.
- Failed turns surface in Paseo: dsh's ACP bridge reports every failed turn
  as a normal `end_turn`, so the connector mirrors `turn/end` reasons and
  renders errors (quota, context window, credentials, rate limit — see
  `dsh-error-present.ts` for the code table) as timeline error rows, with
  max-tokens and blocked endings as warning notices.
- Every assistant step reports its token accounting: the `usage` snapshot on
  `assistant/message` becomes a compact info notice (输入/缓存读/缓存写/输出),
  plus the step's decode speed (`速度 186 tok/s`). The bridge derives the speed
  from the first streamed token and the committed message time, matching dsh's
  own `sessionStats` decode figure; steps without a recorded stream timing
  simply omit it. Context-window pressure continues to arrive through dsh's
  own native `usage_update`.
- Long generations stream: dsh's ACP bridge only projects the settled
  assistant message, so the bridge plugin mirrors `agent/assistant-stream`
  frames and the connector renders one updating 生成中… row per attempt once
  it has run longer than ~1.5 seconds; quick replies never grow an extra
  row, and the settled row is a compact 已生成 N 字 marker because the full
  message follows it.
- Background jobs (`job/registered` / `job/settled`) render as Shell or
  labelled status rows with the originating command and terminal detail.
  Goal changes render as a stable Goal row, working-directory changes as a
  notice, and `present` tool calls list the delivered files. MCP and skill
  tools get readable `server · tool` / `Skill · name` labels instead of raw
  tool ids.
- History replay restores the same todo, background-job, compaction, goal
  and subagent identity rows in addition to the existing conversation and
  PTC rows.
- Subagents dsh spawns are nested sessions. Once the host offers
  `session.subsession` the plugin negotiates it for the connection and every
  root session, and each `subagent-start` the bridge mirrors opens the dsh
  child session under its `sub_agent` tool call, the task description as its
  title. The child is announced under its dsh Session id. Since dsh 0.2.2
  the `subagent` tool answers with `started subagent <name>`, a model-facing
  name such as `agent-1`, so the bridge takes that id from the
  `subagent/catalog` event dsh writes just before the receipt, or from the
  `subagent/start` fact, and files the delegation under it: the
  `subagent/end` hook reports the child by the same id, and only a delegation
  filed under it is found and announced as ended. Earlier releases name a
  child by its Session id, which the receipt then already carries. A receipt
  mirrored before either is known goes out under the name alone; the Session
  id the bridge reports afterwards is matched to that delegation by its tool
  call, its log is read by it from then on, and it settles instead of a
  second child opening. A reopened parent resolves its recorded delegations
  the same way from its log; a replay window that starts after the catalog
  leaves the card linked by the name. Paseo lists it in its subagent track,
  where the child's own transcript opens read-only; the card itself keeps the
  child session id, provider, status and final output. The transcript is
  tailed from the child's durable dsh session log, polled about once a
  second while it works, and that log also decides the child's state: a
  `turn/start` no `turn/end` follows is running, and the latest `turn/end`
  reason settles it as completed, canceled or failed through the card's
  mapping. A bridge `subagent-end` whose `turn/end` never flushes (the
  process was killed) settles the child from the bridge's own reason after a
  grace period. A parent that resumes a continuable child gets a second run
  in the same child session, noticed by a slower poll. A reopened parent
  adopts the children its log records once its own restored rows are out,
  adopting one whose last turn never ended as canceled — it belonged to the
  previous process. Closing the parent closes its children. Delegations a
  rewind shadowed are not adopted, and a child that delegates itself only
  shows a card inside its own transcript (one level nests). A host that
  offers no `session.subsession` keeps the tool cards only.
- File attachments in history replay render as annotated placeholders
  (`[文件 report.pdf · 3.0MB]`); so does the text dsh writes beside an
  image (`[图片 image/png · 2KB]`), while the image itself becomes an image
  row (see below). Commands come from dsh's live
  registry, so a preset without a command service exposes no slash commands;
  commands that start their own turn settle the ACP prompt when the command
  returns. When a timed `ask_user_question` expires, the Paseo form is
  dismissed with a notice instead of waiting forever; dsh does not re-ask.
- Session revert has two entry points. Paseo's own rewind — hover a message
  and pick 回退对话 / 回退文件 / 回退对话和文件 — is served through the
  native `session.revert` path (all three capabilities are advertised); the
  `/rewind [n]` and `/revert-files [n]` slash commands remain as well:
  - **Withdrawing a message** (Paseo's rewind entry point) removes the
    hovered message itself from dsh's context together with everything after
    it, so the text Paseo puts back in the composer can be edited and resent
    without the original lingering in the model's context. The in-dsh bridge
    appends one marker user message under dsh's exclusive maintenance lock;
    its native `surfaceOp replace` shadows that whole span — earlier rewind
    markers inside it included, since dsh requires a replace to name every
    surface node it shadows — and a successful flush confirms durability.
    Paseo then replays the rewound log in place: the timeline is replaced
    and the session stays connected.
  - **Reaching the right message**: the revert token of a replayed user
    message is its dsh message id. A live prompt only receives that id when
    dsh admits it, so the bridge mirrors each submitted prompt's id
    (`prompt-echo`); the provider folds the echo into the row Paseo already
    recorded for the prompt as its provider message id and revert token, and
    never lets it render as a second copy of the prompt. An echo is matched
    to its prompt by text, in submission order. Each connector stream
    registers a revert target for every live dsh session it hosts; the
    provider maps Paseo's session id to the dsh session id that registry is
    keyed by.
  - **Conversation rewind** (`/rewind [n]`: keep the n-th previous user
    message, drop everything after it) appends the same marker with the cut
    placed after the chosen message. The connector then ends the connection
    by closing the dsh process's input (Paseo cannot retract rendered rows);
    reopening replays the rewound transcript.
  - **File revert** restores byte-level before-snapshots the bridge
    checkpointed for `write`/`edit` tool calls (≤256 KiB each, persisted per
    dsh session under `plugin-data/dsh/file-receipts/`). Receipts are undone
    newest-first with the current file digest verified against what the tool
    produced; a mismatch stops the chain instead of clobbering divergent
    files, replaced inodes are kept as `*.dsh-backup-*`, and files the call
    created are moved aside rather than deleted. `/revert-files [n]` undoes
    the last n checkpointed writes; Paseo's 回退文件 and 回退对话和文件 undo
    the writes recorded after the chosen message (the bridge locates it
    first; a receipt without its position is left alone) and report the
    outcome as a timeline row — after the replay, for a combined rewind.
  - Rewind planning is deliberately conservative (mirrors dsh-web's own
    rules): only plain exchanges and fully settled `read`/`write`/`edit`
    calls can be rewound; sessions that used bash, background jobs, goals,
    PTC programs or any stateful projection fail closed with a clear
    message. Files written through bash or other tools are never
    checkpointed, so revert does not guess about them. Paseo shows its
    rewind entry point on every user message, so selecting one dsh cannot
    rewind answers with that message as an error.
- The ACP adapter does not implement `session.archive` or
  `session.unarchive`; those operations remain dsh-client features.
- The plugin is kept on the same `@getpaseo/plugin` protocol version as the
  Paseo daemon. It also normalizes dsh failed tool updates that omit an error
  payload, because Paseo requires a JSON error for failed timeline tool items.
- Paseo's catalog probe and every session open spawn a fresh
  `dsh --profile acp` process; dsh persists each ACP-created session.
  Closing a session ends that process's input, so it drains and exits on
  its own instead of waiting for the SIGTERM that follows five seconds
  later. The connector removes probe sessions after the catalog connection
  closes (and sweeps probes older than a minute after a reload), so they no
  longer accumulate as untitled rows in the dsh web UI sidebar. Sessions
  containing user, assistant or tool events, archived sessions, and
  Workspace members are never removed.
- Real session opens are told apart from discovery's throwaway `session/new`
  by the `_meta._paseo` marker, which `dshSessionOpenTransformer` attaches.
  `@getpaseo/plugin` 0.18.x only forwards the metadata a transformer returns,
  so without that transformer every real session reads as a probe: hidden
  from the session list and cut off from its mirrored sidecar events, which
  is how `ask_user_question` reaches Paseo. The marker is only the first
  guess — a session that is reopened or prompted is adopted as live and
  leaves the probe registry, and the reload sweep unregisters registered
  sessions that carry conversation events.
- Standard (non-PTC) presets render each dsh tool call as a structured
  Paseo row — Shell, Read, Edit, Write, Search or Fetch — with its ACP
  content output, instead of the bare tool name; `todo_write` updates
  Paseo's native todo list, live and on history replay. The connector
  replaces dsh's `kind: "other"` tool updates in flight, so no opaque
  "unknown" row is left behind.
- Images a tool returns (`read_image`, a screenshot tool) are shown in the
  timeline as image rows of this plugin's own (`dsh-image`), one per image,
  after the row of the call that returned them — in standard and PTC
  presets, live and on history replay alike. A row carries only a reference:
  the digest dsh's content-addressed store keeps the image under, the
  absolute path of the file the tool read where it is known, and the image's
  pixel size. The bytes stay off the timeline; the row asks the daemon for
  them over the plugin's `dsh.image.load` RPC and shows them as a data URL.
  The daemon reads the image from dsh's store (`<dsh home>/attachments/v1/
  objects/`) first and falls back to the original file, and serves a file
  only when its bytes are a PNG, JPEG, GIF or WebP of at most 32 MiB — the
  four types dsh keeps — so a reference is no way to read another file off
  the daemon's disk. A relative path is resolved against the session's
  working directory, or taken from the path dsh recorded beside a replayed
  result; one that cannot be resolved is left out. A row whose image is
  gone from both places says so in its place. At most 20 images of one call
  are shown. An image keeps its proportions in a frame never wider than
  720 px nor taller than 540 px, and a small image is shown at its own
  size. While the turn runs the rows are on screen as they arrive; once
  Paseo folds the finished turn into its one-line tool summary they fold
  away with the tool rows, and come back when the summary is expanded. The
  text dsh writes beside an image (`<path>…</path><type>image</type>…`)
  stays on the tool's own row.
- In PTC presets every tool runs inside one `run_code` program, and dsh's
  ACP bridge only reports that aggregate call. The bridge plugin mounted
  into each spawn mirrors dsh's internal per-tool dispatch events into a
  JSONL sidecar; the connector tails it and surfaces every sub-call as its
  own detailed Paseo timeline row (Shell, Read, Edit, Search, Fetch — the
  same rows the ZCode provider shows), including per-call status, output
  and todo list updates. The aggregate `run_code` tool-call updates are
  dropped from the wire so no opaque "Run code" JSON rows remain; a program
  that dispatched no tools still leaves one row labeled with its
  description and carrying its printed output (or error). Only live
  sessions' records are mirrored, and the sidecar is removed when the
  process exits.
- Sidecar plumbing is incremental and bounded. The connector tails each
  sidecar by byte offset (only newly appended bytes are read) and dedups
  re-read records by their monotonic counter, while the bridge compacts a
  sidecar in place once it passes 8 MiB (keeping the newest 4 MiB of
  complete records) — long sessions no longer pay quadratic re-reads or
  unbounded file growth. The startup sweep removes every known leftover
  artifact older than an hour (event sidecars, control files, bridge
  request/response directories, connection receipt logs), not just PTC
  mirrors.

## Development

Run `npm run typecheck` for TypeScript checks. After editing this
directory, run `paseo plugin reload dsh` to load the changes into the
daemon.

`tests/dsh-host-runtime-probe.mts` is not part of `npm test`. It runs the
plugin's own discovery under the binary Paseo starts plugin hosts with,
Electron in Node mode, whose `fs` reads asar archives differently from
Node's: what resolves under Node need not resolve in the daemon. With the
desktop app installed it checks that the app's dsh is the one found, that
the files the plugin reads out of its archive are read, and that dsh
answers the ACP handshake through its launcher; without the app there is
nothing to check. Run it after changing discovery:

```
PASEO_PLUGIN_HOST_BINARY="/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)" \
  node tests/dsh-host-runtime-probe.mts
```

`tests/dsh-skills-live.mts` is not part of `npm test`. It drives one real
dsh session (dsh installed, a working model route for the `acp` profile)
through the provider this plugin registers and spends a few short turns on
it; what the model was given it reads from dsh's own session log, since a
model asked what tools it has answers from its memory of earlier turns. Run
it with `node --experimental-strip-types tests/dsh-skills-live.mts`. It uses
a scratch `PASEO_HOME` and working directory, so the switched-off list it
writes is not the one your Paseo reads, and it removes the dsh sessions it
created. It also closes a session's process and reads the list right after,
and opens one only to close it, the way Paseo does with an idle agent.

`tests/dsh-skills-off-model-live.mts` is the live acceptance for the models
list, run the same way: a session on a listed model (the local `qwen4`,
unless `DSH_LIVE_SKILLS_OFF_MODEL` and `DSH_LIVE_SKILLS_OFF_ENTRY` name
another) opens with Skills off and its log shows no Skill tool and no
catalog, also after the working directory gains a skill; the same model
saved with Skills on gets both; and the switch takes both away and gives
them back while the session runs. It too uses a scratch `PASEO_HOME` and
working directory and removes the dsh sessions it created.

`tests/dsh-subagents-live.mts` is the live acceptance for subagents, run the
same way: one real session starts one subagent, and the script checks that
the child opens under its Session id with its transcript streaming while it
works, settles as completed, is linked from the parent's tool card, and is
adopted as completed after the parent is reopened. It too uses a scratch
`PASEO_HOME` and working directory and removes the dsh sessions it created.
