const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const protocol = require("../server/zcode-protocol.ts");
const accounts = require("../server/zcode-account.ts");
const branch = require("../server/zcode-branch.ts");
const taskIndex = require("../server/zcode-task-index.ts");
const images = require("../server/zcode-images.ts");
const { createZcodeProvider, prepareZcodePrompt, rewindOutcome, subagentSyncTiming, toolImageTiming, zcodeHistoryTimelineItems } = require("../server/zcode-provider.ts");
const { ZcodeSkillsRegistry } = require("../server/zcode-skills.ts");
const { composerPillLabel } = require("../server/composer-labels.ts");
const { PROVIDER_PROTOCOL_VERSION } = require("@getpaseo/plugin/server/provider");

const ACCOUNT = "account:bigmodel-individual-coding-plan";
const BINGLM = "zai-api::GLM-5.3";
const FLASH = "zai-api::GLM-5.3-Flash";
const accountModel = `${ACCOUNT}::GLM-5.3`;
/** What an account registration says about a connected plan — and nothing about its models. */
const ENTITLED = { access: { type: "zhipu-account", entitled: true } };
const INDIVIDUAL_PLAN = { providerId: ACCOUNT, apiKey: "manual-key" };
const TEAM_PLAN = { providerId: "account:bigmodel-team-coding-plan", apiKey: "team-key" };

/** Drains the promise chains started by fired mock timers. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
const defaultSelection = { providerId: ACCOUNT, modelId: "GLM-5.3", options: { reasoningLevel: "max" } };
const available = [
  [ACCOUNT, "GLM-5.3", "个人套餐", ["low", "high", "max"]],
  ["zai-api", "GLM-5.3", "binglm", ["low", "high", "max"]],
  ["zai-api", "GLM-5.3-Flash", "binglm", ["low", "high", "max"]],
  ["anthropic", "claude", "Anthropic", ["low", "high", "xhigh", "max"]],
  ["plain", "simple", "Plain", []],
].map(([providerId, modelId, providerLabel, levels]) => ({
  ref: { providerId, modelId }, label: modelId, providerLabel, contextWindow: 1_000_000,
  reasoning: { levels: levels.map((value) => ({ value })), defaultLevel: levels.at(-1) },
}));

async function fixture(t, options = {}) {
  // The provider derives its plugin-data directory from PASEO_HOME at connect
  // time; pin it to a scratch home so usage persistence never touches the
  // developer's real ~/.paseo.
  const previousHome = process.env.PASEO_HOME;
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-provider-test-"));
  process.env.PASEO_HOME = paseoHome;
  t.after(() => {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
  });
  t.mock.method(console, "log", () => {});
  t.mock.method(protocol, "resolveZcodeCliPath", () => "/mock/zcode.cjs");
  // Accounts connected in the desktop app; tests change them to simulate a login.
  let accountList = structuredClone(options.accountProviders ?? []);
  t.mock.method(accounts, "readAccountProviders", () => structuredClone(accountList));
  // The built-in provider config file handed to the app-server, and the
  // registry-ready log line a cold app-server reports its revision in.
  const builtinFile = path.join(paseoHome, "zcode-builtin.json");
  if (options.builtinRevision !== undefined) {
    fs.writeFileSync(builtinFile, JSON.stringify({ revision: options.builtinRevision, config: {} }));
    t.mock.method(protocol, "resolveBuiltinProviderConfig", () => builtinFile);
    t.mock.method(accounts, "readBuiltinRevision", () => (
      options.appServerRunning ? undefined : accounts.builtinRevisionFor(builtinFile)
    ));
    if (options.appServerRunning) t.mock.getter(protocol.ZcodeProtocolClient.prototype, "childPid", () => 4242);
  }
  const exitListeners = [];
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "onProcessExit", (listener) => {
    exitListeners.push(listener);
    return () => {};
  });
  t.mock.getter(taskIndex.ZcodeTaskIndex.prototype, "available", () => true);
  // The active-branch record lives in the developer's real ZCode store; tests
  // never read it and say what it holds instead.
  t.mock.method(branch, "readZcodeRevert", async () => options.sessionRevert);
  // The images of tool calls live in the same store and in the artifact
  // directory beside it; tests never read either and say what they hold. A
  // function stands in for a store that changes between reads.
  const toolPartReads = [];
  const historyImageReads = [];
  const sizedRows = [];
  t.mock.method(images, "readZcodeToolParts", async (sessionId, read) => {
    toolPartReads.push({ sessionId, updatedSince: read?.updatedSince, createdSince: read?.createdSince });
    return typeof options.toolParts === "function" ? options.toolParts(toolPartReads.length, read) : options.toolParts;
  });
  t.mock.method(images, "readZcodeHistoryImages", async (sessionId, messages) => {
    historyImageReads.push({ sessionId, messages: structuredClone(messages) });
    return typeof options.historyImages === "function" ? options.historyImages(historyImageReads.length) : options.historyImages;
  });
  t.mock.method(images, "withZcodeImageSizes", async (items) => {
    sizedRows.push(items);
    return options.sizeImages ? options.sizeImages(items) : items;
  });
  const archived = new Set();
  const archiveCalls = [];
  let archiveError;
  t.mock.method(taskIndex.ZcodeTaskIndex.prototype, "hiddenSessionIds", async () => new Set(archived));
  t.mock.method(taskIndex.ZcodeTaskIndex.prototype, "setArchived", async (sessionId, value) => {
    archiveCalls.push({ sessionId, archived: value });
    if (archiveError) throw new Error(archiveError);
    if (value) archived.add(sessionId);
    else archived.delete(sessionId);
    return { sessionId, archived: value };
  });
  let stateListener;
  let eventListener;
  let serverRequestListener;
  const serverReplies = [];
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "onStateUpdate", (listener) => { stateListener = listener; return () => {}; });
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "onSessionEvent", (listener) => { eventListener = listener; return () => {}; });
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "onServerRequest", (listener) => { serverRequestListener = listener; return () => {}; });
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "replyServerRequest", (id, result) => { serverReplies.push({ id, result }); });
  const requests = [];
  const states = new Map();
  let nextSession = 0;
  let rejectModel;
  let beforeSet;
  let beforeSubagents;
  let beforeClose;
  let beforeSend;
  let beforeCancel;
  let rejectSend = false;
  // Whether requests naming a revision the session has left behind are refused, as ZCode refuses them.
  let strictRevision = false;
  // One-shot protocol failure keyed by method, for runtime-activation races.
  const nextFailure = new Map();
  // Swappable model list: tests simulate ZCode-side provider changes.
  let currentAvailable = options.available ?? available;
  const snapshot = (sessionId) => {
    const state = states.get(sessionId);
    return {
      session: {
        sessionId,
        mode: state.runtimeMode ?? state.mode,
        model: state.model,
        status: state.sessionStatus ?? "idle",
        ...(state.sessionKind ? { sessionKind: state.sessionKind } : {}),
        ...(state.target !== undefined ? { target: structuredClone(state.target) } : {}),
      },
      settings: {
        mode: { current: state.mode },
        model: { available: currentAvailable, current: state.model },
        thoughtLevel: { current: state.model?.options?.reasoningLevel },
      },
      runtime: {
        stateRevision: state.revision,
        eventSeq: state.eventSeq,
        ...(state.activeTurnKind ? { activeTurnKind: state.activeTurnKind } : {}),
      },
      projection: {
        contextWindow: 500_000,
        mode: state.runtimeMode ?? state.mode,
        ...(state.contextUsed !== undefined ? { contextUsed: state.contextUsed } : {}),
        ...(state.target !== undefined ? { target: structuredClone(state.target) } : {}),
        ...(state.backgroundJobs ? { backgroundJobs: structuredClone(state.backgroundJobs) } : {}),
      },
      ...(state.slashCommands ? { slashCommands: structuredClone(state.slashCommands) } : {}),
      ...(state.todos ? { todos: structuredClone(state.todos) } : {}),
    };
  };
  t.mock.method(protocol.ZcodeProtocolClient.prototype, "request", async (method, params) => {
    requests.push({ method, params: structuredClone(params) });
    const failure = nextFailure.get(method);
    if (failure) {
      nextFailure.delete(method);
      return { error: { code: -32002, message: failure } };
    }
    if (method === "session/send" && beforeSend) await beforeSend(params);
    if (strictRevision && params.expectedRevision !== undefined && params.expectedRevision !== states.get(params.sessionId)?.revision) {
      return { error: { code: -32009, message: "Session state revision mismatch", data: { actualRevision: states.get(params.sessionId)?.revision, expectedRevision: params.expectedRevision } } };
    }
    if (method === "session/create" || method === "session/resume") {
      // An app-server too old for `toolDenylist`, the way it answers an unknown parameter.
      if (options.refuseDenylist && params.toolDenylist) {
        return { error: { code: -32602, message: "Invalid params: toolDenylist" } };
      }
      const id = params.sessionId ?? `sess_mock_${++nextSession}`;
      // Pre-seeded fields (subagent listings, child transcripts) survive resume.
      states.set(id, {
        ...states.get(id),
        mode: options.initialMode ?? "build",
        runtimeMode: "build",
        revision: 0,
        eventSeq: 0,
        subscribed: false,
        model: structuredClone(method === "session/resume"
          ? options.resumeSelection ?? defaultSelection
          : options.creationSelection ?? defaultSelection),
        ...(options.initialTodos ? { todos: structuredClone(options.initialTodos) } : {}),
        ...(options.initialBackgroundJobs ? { backgroundJobs: structuredClone(options.initialBackgroundJobs) } : {}),
        ...(options.slashCommands ? { slashCommands: structuredClone(options.slashCommands) } : {}),
        ...(options.initialTarget !== undefined ? { target: structuredClone(options.initialTarget) } : {}),
        ...(options.initialContextUsed !== undefined ? { contextUsed: options.initialContextUsed } : {}),
        goalActions: [],
        forkTargets: [],
        cancelledTasks: [],
        compactionRequests: 0,
      });
      return { result: snapshot(id) };
    }
    if (method === "session/read") return { result: {
      ...snapshot(params.sessionId),
      messages: structuredClone(states.get(params.sessionId)?.messages ?? options.historyMessages ?? []),
    } };
    if (method === "session/subagents") {
      if (beforeSubagents) await beforeSubagents();
      const listing = states.get(params.sessionId)?.subagents;
      return { result: structuredClone(listing ?? { childSessionIds: [], running: [], ended: { total: 0, items: [] } }) };
    }
    if (method === "session/list") return { result: { sessions: [...states.keys()].map((id) => snapshot(id).session) } };
    if (method === "skills/referenceCatalog") return { result: { authority: "user", skills: structuredClone(options.skillsCatalog ?? []) } };
    if (method === "session/setModel") {
      if (beforeSet) await beforeSet();
      if (rejectModel === params.model.modelId) return { error: { code: -1, message: "model switch rejected" } };
      const entry = currentAvailable.find((model) => model.ref.providerId === params.model.providerId && model.ref.modelId === params.model.modelId);
      assert.ok(entry, "setModel must select an exact provider/model pair");
      if (entry.reasoning.levels.length) {
        assert.ok(entry.reasoning.levels.some((level) => level.value === params.model.options?.reasoningLevel), "reasoning level must be supplied and supported");
      }
      states.get(params.sessionId).model = structuredClone(params.model);
      states.get(params.sessionId).revision++;
      return { result: snapshot(params.sessionId) };
    }
    if (method === "session/setMode") {
      const state = states.get(params.sessionId);
      if (!options.ignoreModeChange) {
        const baseMode = params.mode === "plan" ? options.planBaseMode ?? "build" : params.mode;
        state.mode = baseMode;
        state.runtimeMode = baseMode;
        state.planEnabled = params.mode === "plan";
        state.eventSeq++;
        const payload = { mode: state.mode, planEnabled: state.planEnabled };
        const seq = state.eventSeq;
        const notifyMode = () => eventListener({
          type: "session.updated", sessionId: params.sessionId, seq,
          payload,
        });
        if (state.subscribed) {
          if (options.deferModeEvent) setImmediate(notifyMode);
          else notifyMode();
        }
      }
      state.revision++;
      return { result: snapshot(params.sessionId) };
    }
    if (method === "session/subscribe") states.get(params.sessionId).subscribed = true;
    if (method === "session/close") {
      if (beforeClose) await beforeClose();
      return { result: {} };
    }
    if (method === "session/send" && rejectSend) return { error: { code: -1, message: "send rejected" } };
    if (method === "session/compact") {
      const state = states.get(params.sessionId);
      state.compactionRequests++;
      state.activeTurnKind = "compact";
      state.revision++;
      return { result: { snapshot: snapshot(params.sessionId), compact: { state: "accepted" } } };
    }
    if (method === "session/goal") {
      const state = states.get(params.sessionId);
      state.goalActions.push({ action: params.action, objective: params.objective });
      if (params.action === "clear") state.target = null;
      else if (params.action === "pause" && state.target) state.target = { ...state.target, status: "paused" };
      else if (params.action === "resume" && state.target) state.target = { ...state.target, status: "active" };
      else if (params.action !== "show") {
        state.target = {
          targetID: "goal-1",
          objective: params.objective ?? state.target?.objective ?? "Goal",
          status: "active",
          tokensUsed: 0,
          tokenBudget: null,
          timeUsedSeconds: 0,
        };
      }
      state.revision++;
      return {
        result: {
          response: params.action === "show" ? "Goal active" : "Goal " + params.action,
          snapshot: snapshot(params.sessionId),
          startedTurn: false,
        },
      };
    }
    if (method === "session/fork") {
      const state = states.get(params.sessionId);
      state.forkTargets.push(structuredClone(params.target));
      if (!states.has("forked-session")) {
        states.set("forked-session", {
          sessionKind: "fork",
          mode: "build",
          runtimeMode: "build",
          model: structuredClone(defaultSelection),
          revision: 0,
          eventSeq: 0,
        });
      }
      return {
        result: {
          forkedSessionId: "forked-session",
          parentSessionId: params.sessionId,
          targetMessageId: "message-1",
          response: "",
          // Real ZCode returns the forked session's snapshot here.
          snapshot: snapshot("forked-session"),
        },
      };
    }
    if (method === "session/cancelBackgroundTask") {
      if (beforeCancel) await beforeCancel();
      const state = states.get(params.sessionId);
      // ZCode records each cancellation as a change to the session.
      state.revision++;
      state.cancelledTasks.push(params.taskId);
      const job = state.backgroundJobs?.find((entry) => entry.taskId === params.taskId);
      if (job) job.status = "cancelled";
      return { result: {} };
    }
    if (method === "session/usage") {
      return { result: {
        sessionId: params.sessionId,
        totalTokens: 1234,
        inputTokens: 1000,
        outputTokens: 234,
        reasoningTokens: 10,
        cacheReadTokens: 50,
        cacheCreationTokens: 0,
        modelRequestCount: 3,
        modelErrorCount: 0,
      } };
    }
    return { result: {} };
  });
  // The registry the Skills list reads; the provider registers each session with it.
  const skills = options.skills ?? new ZcodeSkillsRegistry({ home: paseoHome, temporaryRequest: null });
  const connection = await createZcodeProvider({ ...options.providerOptions, skills }).connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: ["prompt.message", "prompt.command", "prompt.image", "session.configure", "session.persistence", "session.archive", "session.unarchive", ...(options.revert === false ? [] : ["session.revert.conversation", "session.revert.files", "session.revert.both"]), ...(options.subsessions === false ? [] : ["session.subsession"])] });
  t.after(() => connection.close());
  const events = [];
  connection.onEvent((event) => events.push(structuredClone(event)));
  const open = (config = {}, persistence, history = "skip", sessionId = "paseo-session") => connection.send({
    type: "session.open", requestId: "open", sessionId, persistence,
    history,
    config: { cwd: "/mock/workspace", env: {}, mcpServers: {}, settings: {}, persist: true, ...config },
  });
  const close = (sessionId = "paseo-session") => connection.send({ type: "session.close", requestId: "close", sessionId });
  const configure = (changes) => connection.send({ type: "session.configure", requestId: "configure", sessionId: "paseo-session", changes });
  const prompt = (delivery = "auto", content = [{ type: "text", text: "hello" }]) => connection.send({
    type: "session.prompt", sessionId: "paseo-session",
    prompt: { clientMessageId: "message", delivery, input: { type: "message", content } },
  });
  const command = (name, args = "", clientMessageId = "command-message") => connection.send({
    type: "session.prompt", sessionId: "paseo-session",
    prompt: { clientMessageId, delivery: "auto", input: { type: "command", name, arguments: args } },
  });
  const revert = (scope, token, sessionId = "paseo-session", requestId = "revert") => connection.send({
    type: "session.revert", requestId, sessionId, token, scope,
  });
  return {
    events, open, close, configure, prompt, command, revert, connection, archiveCalls, skills,
    toolPartReads, historyImageReads, sizedRows,
    session: (sessionId, patch) => {
      let state = states.get(sessionId);
      if (!state) { state = {}; states.set(sessionId, state); }
      Object.assign(state, structuredClone(patch));
    },
    setSubagents: (sessionId, listing) => {
      let state = states.get(sessionId);
      if (!state) { state = {}; states.set(sessionId, state); }
      state.subagents = structuredClone(listing);
    },
    archive: (sessionId, value = true) => connection.send({ type: value ? "session.archive" : "session.unarchive", requestId: "archive", persistence: { version: 1, data: { zcodeSessionId: sessionId } } }),
    rejectArchive: (message) => { archiveError = message; },
    externalState: (patch, revision, notify = true) => {
      const id = fSessionId();
      const state = states.get(id);
      if (patch.model?.current) state.model = structuredClone(patch.model.current);
      if (patch.mode?.current) {
        state.mode = patch.mode.current === "plan" ? "build" : patch.mode.current;
        state.planEnabled = patch.mode.current === "plan";
        state.eventSeq++;
        if (notify) eventListener({
          type: "session.updated", sessionId: id, seq: state.eventSeq,
          payload: { mode: state.mode, planEnabled: state.planEnabled },
        });
      }
      state.revision = revision;
      if (notify) stateListener({ sessionId: id, scope: "session", revision, patch });
    },
    notify: (patch, revision, reason) => stateListener({ sessionId: fSessionId(), scope: "session", revision, patch, ...(reason ? { reason } : {}) }),
    sessionEvent: (event) => eventListener({ seq: 1, timestamp: Date.now(), payload: {}, ...event }),
    serverRequest: (id, params, method = "interaction/requestPermission") => serverRequestListener({ id, method, params }),
    serverReplies,
    setTodos: (todos) => { states.get(fSessionId()).todos = structuredClone(todos); },
    calls: (method) => requests.filter((request) => request.method === method).map((request) => request.params),
    methodOrder: () => requests.map((request) => request.method),
    failNext: (method, message = "Session runtime is not ready") => nextFailure.set(method, message),
    config: () => events.filter((event) => event.type === "session.config").at(-1)?.config,
    rejectModel: (id) => { rejectModel = id; },
    beforeSet: (fn) => { beforeSet = fn; },
    beforeSubagents: (fn) => { beforeSubagents = fn; },
    beforeClose: (fn) => { beforeClose = fn; },
    beforeSend: (fn) => { beforeSend = fn; },
    beforeCancel: (fn) => { beforeCancel = fn; },
    /** From now on a request naming a stale revision is refused and nothing is done. */
    enforceRevision: () => { strictRevision = true; },
    rejectSend: () => { rejectSend = true; },
    commandList: () => events.filter((event) => event.type === "session.commands").at(-1)?.commands,
    goalItems: () => events.filter((event) => event.type === "timeline.item" && event.item.type === "tool_call" && event.item.id.endsWith(":goal")),
    compactionItems: () => events.filter((event) => event.type === "timeline.item" && event.item.type === "compaction"),
    notifications: () => events.filter((event) => event.type === "timeline.item" && event.item.type === "notification"),
    state: (id = fSessionId()) => states.get(id),
    listSessions: () => connection.send({ type: "sessions", requestId: "sessions" }),
    setAvailable: (list) => { currentAvailable = list; },
    refreshCatalog: (requestId = "catalog") => connection.send({ type: "catalog", requestId }),
    setAccountProviders: (list) => { accountList = structuredClone(list); },
    writeBuiltinRevision: (revision) => { fs.writeFileSync(builtinFile, JSON.stringify({ revision, config: {} })); },
    /** The revision the CLI derives from the built-in file as it is now. */
    builtinRevision: () => accounts.builtinRevisionFor(builtinFile),
    appServerExit: () => { for (const listener of [...exitListeners]) listener({ code: 1, signal: null }); },
  };
  function fSessionId() {
    return events.find((event) => event.type === "session.persistence")?.persistence.data.zcodeSessionId;
  }
}

test("opening applies the selected provider and reasoning before reporting config", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, thinkingOption: "low", mode: "plan" });
  assert.deepEqual(f.calls("session/setModel").at(-1).model, { providerId: "zai-api", modelId: "GLM-5.3", options: { reasoningLevel: "low" } });
  assert.equal(f.config().model, BINGLM);
  assert.equal(f.config().thinkingOption, "low");
  assert.equal(f.config().mode, "plan");
  assert.ok(f.events.filter((event) => event.type === "session.config").every((event) => event.config.model === BINGLM));
  assert.equal(f.config().models.find((model) => model.id === BINGLM).label, "binglm/GLM-5.3");
  assert.notEqual(f.config().models.find((model) => model.id === accountModel).label, "binglm/GLM-5.3");
});

test("opening supplies the model default when reasoning is unspecified", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  assert.equal(f.calls("session/setModel").at(-1).model.options.reasoningLevel, "max");
});

/** ZCode reads its user config below the home directory; a test supplies its own. */
function zcodeUserConfig(t, mcp) {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-provider-home-"));
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, ".zcode", "cli"), { recursive: true });
  fs.writeFileSync(path.join(home, ".zcode", "cli", "config.json"), JSON.stringify({ mcp }));
}

/** The daemon's `paseo` server for one agent: its identity rides in the URL. */
const PASEO_SERVER = { type: "http", url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=paseo-session" };
const ZCODE_USER_MCP = {
  servers: {
    linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer linear-secret" } },
    // The standalone entry ZCode's desktop app uses: no agent behind it.
    paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents" },
  },
};
const SESSION_MCP_SERVERS = [
  {
    name: "linear", scope: "user", type: "http", url: "https://mcp.linear.app/mcp",
    headers: [{ name: "Authorization", value: "Bearer linear-secret" }],
  },
  { name: "paseo", type: "http", url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=paseo-session", headers: [] },
];
/** The session opens of the Paseo agent, without the catalog's throwaway probes. */
const agentOpens = (f) => f.calls("session/create").filter((params) => params.workspace?.workspacePath === "/mock/workspace");

test("opening hands ZCode Paseo's MCP servers in place of its own same-named ones", async (t) => {
  zcodeUserConfig(t, ZCODE_USER_MCP);
  const f = await fixture(t);
  await f.open({ mcpServers: { paseo: PASEO_SERVER } });
  assert.deepEqual(agentOpens(f).map((params) => params.mcpServers), [SESSION_MCP_SERVERS]);
  // The catalog's throwaway probes are left to ZCode's own config.
  const probes = f.calls("session/create").filter((params) => params.workspace?.workspacePath !== "/mock/workspace");
  assert.ok(probes.length > 0);
  assert.ok(probes.every((params) => params.mcpServers === undefined));
});

test("resuming hands ZCode the same MCP servers", async (t) => {
  zcodeUserConfig(t, ZCODE_USER_MCP);
  const f = await fixture(t);
  await f.open({ mcpServers: { paseo: PASEO_SERVER } }, { version: 1, data: { zcodeSessionId: "sess_existing" } });
  assert.deepEqual(f.calls("session/resume"), [{ sessionId: "sess_existing", mcpServers: SESSION_MCP_SERVERS }]);
});

test("without an MCP server of Paseo's ZCode loads its own config alone", async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_existing" } }, "skip", "second-session");
  assert.ok(f.calls("session/create").every((params) => !("mcpServers" in params)));
  assert.deepEqual(f.calls("session/resume"), [{ sessionId: "sess_existing" }]);
});

test("an app-server that refuses the MCP servers still gets its session, without them", async (t) => {
  zcodeUserConfig(t, ZCODE_USER_MCP);
  const f = await fixture(t);
  f.failNext("session/create", "Invalid params: mcpServers");
  await f.open({ mcpServers: { paseo: PASEO_SERVER } });
  const opens = agentOpens(f);
  assert.equal(opens.length, 2);
  assert.deepEqual(opens[0].mcpServers, SESSION_MCP_SERVERS);
  assert.equal(opens[1].mcpServers, undefined);
  assert.ok(f.events.some((event) => event.type === "session.opened"));
});

const SKILL_CATALOG_ENTRY = { path: "/Users/mock/.zcode/skills/one/SKILL.md", name: "one", description: "Does one thing.", scope: "user" };
/** What the Paseo agent's session opens deny, in order; undefined when they deny nothing. */
const agentDenylists = (f) => agentOpens(f).map((params) => params.toolDenylist);

test("a session injects skills by default, behind a composer setting", async (t) => {
  const f = await fixture(t, { skillsCatalog: [SKILL_CATALOG_ENTRY] });
  await f.open();
  await f.prompt();
  assert.ok(agentOpens(f).every((params) => !("toolDenylist" in params)));
  assert.ok(f.calls("session/send").every((params) => !("toolDenylist" in params)));
  assert.equal(f.config().providerOptions.zcodeSkills, "true");
  // A select, so the Features sheet spells the current choice out: Paseo
  // draws a toggle for a provider setting as an icon whose state only shows in a tooltip.
  assert.deepEqual(
    f.config().controls.map(({ type, key, label, defaultValue, choices }) => [type, key, label, defaultValue, choices.map((choice) => choice.label)]),
    [["select", "zcodeSkills", "注入 Skills", "true", [composerPillLabel("Skills 开"), composerPillLabel("Skills 关")]]],
  );
});

test("with Skills switched off the session opens, and sends, without the Skill tool", async (t) => {
  const f = await fixture(t);
  await f.open({ providerOptions: { zcodeSkills: "false" } });
  assert.deepEqual(agentDenylists(f), [["Skill"]]);
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
  await f.prompt();
  assert.deepEqual(f.calls("session/send").at(-1).toolDenylist, ["Skill"]);
  // A command passed through to ZCode, and a revert, are sends too.
  await f.command("review", "src/app.ts");
  assert.equal(f.calls("session/send").at(-1).content, "/review src/app.ts");
  assert.deepEqual(f.calls("session/send").at(-1).toolDenylist, ["Skill"]);
  const sessionId = zcodeSessionOf(f);
  const pending = f.revert("conversation", "msg_u2");
  await runRewind(f, sessionId, [{
    scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u2", branchCutAfterMessageID: "msg_a3",
    removedMessageIds: ["msg_u2", "msg_a2", "msg_u3", "msg_a3"], reason: "target_in_active_chain",
  }], "Rewound conversation to before message msg_u2.");
  await pending;
  assert.deepEqual(f.calls("session/send").at(-1).toolDenylist, ["Skill"]);
  // The catalog's throwaway session has no switch of its own.
  assert.ok(f.calls("session/create").filter((params) => params.workspace?.workspacePath !== "/mock/workspace")
    .every((params) => !("toolDenylist" in params)));
});

test("the setting is read from a session's settings as well, as a boolean or a select's string, and a resumed session is opened the same way", async (t) => {
  const f = await fixture(t);
  // What a client that cached the setting as a boolean still sends.
  await f.open({ settings: { zcodeSkills: false } }, { version: 1, data: { zcodeSessionId: "sess_existing" } });
  assert.deepEqual(f.calls("session/resume").at(-1).toolDenylist, ["Skill"]);
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
  await f.close();
  await f.open({ settings: { zcodeSkills: "false" } }, { version: 1, data: { zcodeSessionId: "sess_existing" } });
  assert.deepEqual(f.calls("session/resume").at(-1).toolDenylist, ["Skill"]);
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
});

test("switching Skills off and on again applies from the next message", async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.configure({ providerOptions: { zcodeSkills: "false" } });
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
  await f.prompt();
  assert.deepEqual(f.calls("session/send").at(-1).toolDenylist, ["Skill"]);
  await f.configure({ providerOptions: { zcodeSkills: "true" } });
  assert.equal(f.config().providerOptions.zcodeSkills, "true");
  await f.prompt();
  assert.equal(f.calls("session/send").at(-1).toolDenylist, undefined);
  // A write that still names the state as a boolean switches it the same way.
  await f.configure({ providerOptions: { zcodeSkills: false } });
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
  await f.prompt();
  assert.deepEqual(f.calls("session/send").at(-1).toolDenylist, ["Skill"]);
  // A session opened with its skills on needs no notice either way.
  assert.equal(f.notifications().length, 0);
  // null returns the setting to the provider's default.
  await f.configure({ providerOptions: { zcodeSkills: null } });
  assert.equal(f.config().providerOptions.zcodeSkills, "true");
});

test("a session opened without the Skill tool says that switching Skills on takes a reopen", async (t) => {
  const f = await fixture(t);
  await f.open({ providerOptions: { zcodeSkills: "false" } });
  await f.configure({ providerOptions: { zcodeSkills: "true" } });
  assert.equal(f.config().providerOptions.zcodeSkills, "true");
  assert.equal(f.notifications().length, 1);
  assert.match(f.notifications()[0].item.message, /重新打开会话后才生效/);
  // Switched off again: nothing to reopen.
  await f.configure({ providerOptions: { zcodeSkills: "false" } });
  assert.equal(f.notifications().length, 1);
});

test("the Skills setting takes true or false, and nothing else", async (t) => {
  const f = await fixture(t);
  await f.open();
  for (const value of ["no", "TRUE", 1, ""]) {
    await f.configure({ providerOptions: { zcodeSkills: value } });
    assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "configure"), String(value));
  }
  assert.equal(f.config().providerOptions.zcodeSkills, "true");
});

test("an app-server that refuses the toolDenylist opens the session with its MCP servers, injecting skills", async (t) => {
  zcodeUserConfig(t, ZCODE_USER_MCP);
  const f = await fixture(t, { refuseDenylist: true });
  await f.open({ providerOptions: { zcodeSkills: "false" }, mcpServers: { paseo: PASEO_SERVER } });
  const opens = agentOpens(f);
  assert.deepEqual(opens.map((params) => [params.toolDenylist, params.mcpServers?.length]), [
    [["Skill"], SESSION_MCP_SERVERS.length],
    [undefined, SESSION_MCP_SERVERS.length],
  ]);
  assert.ok(f.events.some((event) => event.type === "session.opened"));
  assert.equal(f.config().providerOptions.zcodeSkills, "false");
});

test("the Skills list reads the session's own catalog, and its connection goes when the session does", async (t) => {
  const one = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zcode-skill-")), "one", "SKILL.md");
  fs.mkdirSync(path.dirname(one), { recursive: true });
  fs.writeFileSync(one, "# one\n");
  t.after(() => fs.rmSync(path.dirname(path.dirname(one)), { recursive: true, force: true }));
  const f = await fixture(t, { skillsCatalog: [{ ...SKILL_CATALOG_ENTRY, path: one }] });
  await f.open({ providerOptions: { zcodeSkills: "false" } });
  const listed = await f.skills.list({ sessionId: "paseo-session" });
  assert.deepEqual(listed.skills.map(({ name, enabled }) => [name, enabled]), [["one", true]]);
  assert.equal(listed.injected, false);
  assert.equal(listed.pending, false);
  assert.deepEqual(f.calls("skills/referenceCatalog").at(-1).workspace, { workspacePath: "/mock/workspace", workspaceKey: "/mock/workspace" });
  await f.close();
  await assert.rejects(f.skills.list({ sessionId: "paseo-session" }), /会话尚未打开/);
});

test("pending permission reannouncements share one detailed Paseo card", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const params = {
    sessionId,
    requestId: "permission-logical-1",
    toolCallId: "tool-call-1",
    toolName: "Bash",
    reason: "Run a shell command",
    input: { command: "git status --short" },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow" } },
      { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny" } },
    ],
  };

  f.serverRequest("server-permission-1", params);
  f.serverRequest("server-permission-2", params);

  const cards = f.events.filter((event) => event.type === "session.permission");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].request.description, "Run a shell command");
  assert.deepEqual(cards[0].request.detail, { type: "shell", command: "git status --short" });
  assert.equal(cards[0].request.actions[0].label, "Allow once");
  assert.deepEqual(f.serverReplies, []);

  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-permission-1",
    response: { behavior: "allow", selectedActionId: "allow_once" },
  });
  assert.deepEqual(f.serverReplies, [{ id: "server-permission-1", result: { decision: "allow" } }]);

  f.serverRequest("server-permission-3", { ...params, requestId: "permission-logical-2", toolCallId: "tool-call-2" });
  assert.equal(f.events.filter((event) => event.type === "session.permission").length, 2);
});

test("a permission answer echoes the chosen option's response for ZCode 4.1.2", async (t) => {
  // ZCode 4.1.2 validates the reply as `{decision, reason?, permissionUpdates?}`
  // and fails the request on the former `{approved}` answer, which turned an
  // approval into a denial on the app-server side.
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const options = [
    { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow", reason: "Approved once" } },
    {
      optionId: "allow_project", kind: "allow_always", name: "Always allow in this project",
      response: { decision: "allow", permissionUpdates: [{ behavior: "allow", rules: [{ toolName: "Write" }], type: "addRules" }], reason: "Approved for this project" },
    },
    { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny", reason: "The user doesn't want to proceed" } },
  ];
  const ask = (id) => f.serverRequest(id, { sessionId, requestId: id, toolCallId: `call-${id}`, toolName: "Write", input: { file_path: "/tmp/a" }, options });
  const answer = (permissionId, response) => f.connection.send({ type: "session.permission", sessionId: "paseo-session", permissionId, response });

  ask("perm-project");
  const card = f.events.find((event) => event.type === "session.permission").request;
  assert.deepEqual(card.actions.map((action) => [action.id, action.behavior]), [
    ["allow_once", "allow"],
    ["allow_project", "allow"],
    ["deny", "deny"],
  ]);
  await answer("perm-project", { behavior: "allow", selectedActionId: "allow_project" });
  assert.deepEqual(f.serverReplies.at(-1), { id: "perm-project", result: options[1].response });

  // Without a chosen action the first option of the answered behavior applies.
  ask("perm-once");
  await answer("perm-once", { behavior: "allow" });
  assert.deepEqual(f.serverReplies.at(-1), { id: "perm-once", result: options[0].response });

  ask("perm-deny");
  await answer("perm-deny", { behavior: "deny" });
  assert.deepEqual(f.serverReplies.at(-1), { id: "perm-deny", result: options[2].response });

  assert.ok(!f.serverReplies.some((reply) => "approved" in reply.result));
});

test("older app-server permission options are still answered with approved", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const options = [{ id: "approve", label: "Allow" }, { id: "reject", label: "Deny" }];
  const ask = (id) => f.serverRequest(id, { sessionId, requestId: id, toolName: "Bash", options });
  const answer = (permissionId, response) => f.connection.send({ type: "session.permission", sessionId: "paseo-session", permissionId, response });

  ask("old-allow");
  await answer("old-allow", { behavior: "allow" });
  assert.deepEqual(f.serverReplies.at(-1), { id: "old-allow", result: { approved: true } });

  ask("old-deny");
  await answer("old-deny", { behavior: "deny" });
  assert.deepEqual(f.serverReplies.at(-1), { id: "old-deny", result: { approved: false } });
});

test("plan approval user-input requests become an actionable Paseo plan card", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, mode: "yolo" });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const plan = "# MCP integration plan\n\nAdd an MCP tools package and tests.";

  f.serverRequest("server-plan-approval-1", {
    sessionId,
    requestId: "plan-approval-1",
    toolCallId: "exit-plan-mode-1",
    toolName: "ExitPlanMode",
    prompt: "Review this implementation plan.",
    schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
    input: { plan },
    questions: [{
      header: "Plan",
      question: "Review this implementation plan.",
      options: [{ label: "Approve", value: "approve", description: "Exit plan mode and start implementation." }],
    }],
  }, "interaction/requestUserInput");

  const card = f.events.find((event) => event.type === "session.permission");
  assert.equal(card.sessionId, "paseo-session");
  assert.equal(card.request.kind, "plan");
  assert.equal(card.request.name, "ExitPlanMode");
  assert.deepEqual(card.request.detail, { type: "plan", text: plan });
  // Paseo's plan card renders the body from metadata.planText.
  assert.deepEqual(card.request.metadata, { planText: plan });
  assert.deepEqual(card.request.actions, [
    { id: "approve", label: "批准并开始实施", behavior: "allow", intent: "implement_resume" },
    { id: "decline", label: "拒绝计划", behavior: "deny", intent: "dismiss" },
  ]);
  assert.deepEqual(f.serverReplies, []);

  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-plan-approval-1",
    response: { behavior: "allow", selectedActionId: "approve" },
  });
  assert.deepEqual(f.serverReplies, [{
    id: "server-plan-approval-1",
    result: { action: "accept", content: { answer: "approve" } },
  }]);
});

test("declining a plan approval resolves the ZCode user-input request as declined", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, mode: "yolo" });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.serverRequest("server-plan-approval-2", {
    sessionId,
    requestId: "plan-approval-2",
    toolName: "ExitPlanMode",
    schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
    input: { plan: "Implementation plan" },
    questions: [{ header: "Plan", question: "Review plan.", options: [{ label: "Approve", value: "approve" }] }],
  }, "interaction/requestUserInput");

  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-plan-approval-2",
    response: { behavior: "deny", selectedActionId: "decline" },
  });
  assert.deepEqual(f.serverReplies, [{ id: "server-plan-approval-2", result: { action: "decline" } }]);
});

test("ZCode todo snapshots and TodoWrite updates reach the Paseo timeline", async (t) => {
  const initialTodos = [
    { content: "Inspect provider events", status: "in_progress", priority: "high" },
    { content: "Add regression coverage", status: "pending", priority: "medium" },
  ];
  const f = await fixture(t, { initialTodos });
  await f.open({ model: BINGLM });
  const todoItems = () => f.events.filter((event) => event.type === "timeline.item" && event.item.type === "todo");
  assert.deepEqual(todoItems().at(-1).item.items.map((item) => [item.text, item.status]), [
    ["Inspect provider events", "in_progress"],
    ["Add regression coverage", "pending"],
  ]);

  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-todos",
    payload: { kind: "tool_call", toolCallId: "todo-write-1", toolName: "TodoWrite", input: { todos: [] } },
  });
  f.setTodos([{ content: "Regression coverage", status: "completed", priority: "high" }]);
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-todos",
    payload: { kind: "result", toolCallId: "todo-write-1", result: { success: true, content: "Updated" } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(todoItems().at(-1).item.items.map((item) => [item.text, item.status, item.completed]), [
    ["Regression coverage", "completed", true],
  ]);
});

test("a TodoWrite row lists what the call wrote, running and settled", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const todos = [
    { content: "摸清应用自带 CLI 的入口与运行时", status: "completed", priority: "high" },
    { content: "按仓库规范创建 worktree 与任务分支", status: "in_progress", priority: "high" },
    { content: "同步文档", status: "pending", priority: "medium" },
  ];
  const detail = {
    type: "plain_text", label: "已完成 1/3",
    text: "- [x] 摸清应用自带 CLI 的入口与运行时\n- [>] 按仓库规范创建 worktree 与任务分支\n- [ ] 同步文档",
  };
  const row = (id) => f.events.filter((event) => event.type === "timeline.item" && event.item.id === id).at(-1)?.item;

  // The model names the call with the whole list, so the row is readable before the call settles.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-todo",
    payload: { kind: "tool_call", toolCallId: "call-todo", toolName: "TodoWrite", input: { todos } },
  });
  assert.deepEqual(row("call-todo"), {
    type: "tool_call", id: "call-todo", callId: "call-todo", name: "TodoWrite", status: "running", error: null, detail,
  });

  // The line ZCode reports back to the model is not the list; the row keeps the list.
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-todo",
    payload: { kind: "result", toolCallId: "call-todo", result: { success: true, content: "Todos updated" } },
  });
  assert.deepEqual(row("call-todo"), {
    type: "tool_call", id: "call-todo", callId: "call-todo", name: "TodoWrite", status: "completed", error: null, detail,
  });

  // A failed call stays a row with its error, beside the list it meant to write.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-todo",
    payload: { kind: "tool_call", toolCallId: "call-todo-2", toolName: "TodoWrite", input: { todos } },
  });
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-todo",
    payload: { kind: "result", toolCallId: "call-todo-2", result: { success: false, content: "todo list is read-only" } },
  });
  assert.deepEqual(row("call-todo-2"), {
    type: "tool_call", id: "call-todo-2", callId: "call-todo-2", name: "TodoWrite", status: "failed", error: "todo list is read-only", detail,
  });
});

test("a replayed TodoWrite row lists what the call wrote", () => {
  const todos = [{ content: "清理临时文件", status: "completed", priority: "high" }];
  const detail = { type: "plain_text", label: "已完成 1/1", text: "- [x] 清理临时文件" };
  const rows = zcodeHistoryTimelineItems([{
    info: { role: "assistant", messageId: "msg_a1", semantics: { transcriptVisibility: "visible" } },
    parts: [
      // What the session store keeps of a call: its input and the line it gave the model.
      { type: "tool", tool: "TodoWrite", callId: "call-todo", state: { status: "completed", input: { todos }, output: "Todos updated" } },
      // Clearing the list is a call too, and says so rather than showing no details.
      { type: "tool", tool: "TodoWrite", callId: "call-clear", state: { status: "completed", input: { todos: [] }, output: "Todos updated" } },
      { type: "tool", tool: "TodoWrite", callId: "call-failed", state: { status: "error", input: { todos }, error: "boom" } },
      // A call the store keeps without its input has nothing to list but its name.
      { type: "tool", tool: "TodoWrite", callId: "call-opaque" },
    ],
  }], "sess_x");
  assert.deepEqual(rows.map((row) => [row.id, row.status, row.error, row.detail]), [
    ["call-todo", "completed", null, detail],
    ["call-clear", "completed", null, { type: "plain_text", label: "TodoWrite", text: "（空列表）" }],
    ["call-failed", "failed", "boom", detail],
    ["call-opaque", "completed", null, { type: "plain_text", label: "TodoWrite" }],
  ]);
});

test("ZCode background terminal lifecycle is mirrored as a shell tool call", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const task = {
    taskId: "background-1",
    toolCallId: "background-tool-1",
    toolName: "Bash",
    taskKind: "bash",
    command: "npm run test:e2e",
  };
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, status: "running" } });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, status: "completed", outputTail: "passed" } });

  const jobs = f.events.filter((event) => event.type === "timeline.item" && event.item.id === "zcode:background:background-1");
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].item.status, "running");
  assert.equal(jobs[0].item.detail.command, "npm run test:e2e");
  assert.equal(jobs[1].item.status, "completed");
  assert.equal(jobs[1].item.detail.output, "passed");
});

/** Every background task row forwarded for one task, in order. */
const backgroundRows = (f, taskId) => f.events.filter((event) => event.type === "timeline.item"
  && event.item.id === `zcode:background:${taskId}`);

test("an ended background task is reported once, not again under every new message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  // A shell command ZCode moved to the background, since stopped.
  const task = {
    taskId: "exec-1", toolCallId: "call-1", toolName: "Bash", taskKind: "bash", command: "mkdir -p /tmp/review",
  };
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, status: "running" } });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, status: "cancelled" } });
  // ZCode keeps the ended task listed and re-broadcasts the inventory, and
  // every prompt re-reads the session first.
  const ended = { ...task, status: "cancelled" };
  f.session(sessionId, { backgroundJobs: [ended] });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { backgroundJobs: [ended] } });
  await f.prompt();
  await f.prompt();
  await f.configure({ mode: "yolo" });
  assert.deepEqual(backgroundRows(f, "exec-1").map((row) => row.item.status), ["running", "canceled"]);
});

test("a running background task's growing output never lands as a second row", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const task = {
    taskId: "exec-1", toolCallId: "call-1", toolName: "Bash", taskKind: "bash", command: "npm run dev", status: "running",
  };
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-1" });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, outputTail: "ready" } });
  // Inside the turn the row landed in, live output updates it in place.
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, outputTail: "ready\nGET /" } });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, outputTail: "ready\nGET /" } });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-1", payload: { resultType: "success" } });
  // Later output would land as a new row: between turns, at the next prompt
  // and inside the next turn.
  f.session(sessionId, { backgroundJobs: [{ ...task, outputTail: "ready\nGET /\nGET /about" }] });
  await f.prompt();
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, outputTail: "ready\nGET /\nGET /about" } });
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-2" });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { ...task, outputTail: "ready\nGET /\nGET /about\nGET /contact" } });
  // The end of the task is news wherever the turn is.
  f.sessionEvent({
    type: "session.updated", sessionId,
    payload: { ...task, status: "completed", outputTail: "ready\nGET /\nGET /about\nGET /contact\nexit" },
  });
  assert.deepEqual(backgroundRows(f, "exec-1").map((row) => [row.item.status, row.item.detail.output]), [
    ["running", "ready"],
    ["running", "ready\nGET /"],
    ["completed", "ready\nGET /\nGET /about\nGET /contact\nexit"],
  ]);
});

test("a replayed reopen restores the background task rows", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ended = {
    taskId: "exec-1", toolCallId: "call-1", toolName: "Bash", taskKind: "bash",
    command: "npm run build", status: "completed", outputTail: "done",
  };
  const f = await fixture(t, { initialBackgroundJobs: [ended] });
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  assert.equal(backgroundRows(f, "exec-1").length, 1);
  const persistence = { version: 1, data: { zcodeSessionId: sessionId } };
  // A reopen that keeps Paseo's timeline does not get the row twice.
  await f.open({ model: BINGLM }, persistence, "skip", "paseo-session-2");
  assert.equal(backgroundRows(f, "exec-1").length, 1);
  // A replay rebuilds the timeline, so the row goes with it.
  await f.open({ model: BINGLM }, persistence, "replay", "paseo-session-3");
  assert.equal(backgroundRows(f, "exec-1").length, 2);
  assert.equal(backgroundRows(f, "exec-1").at(-1).sessionId, "paseo-session-3");
});

test("opening accepts Guarded from official settings even when session projection remains Build", async (t) => {
  const f = await fixture(t, { initialMode: "guarded" });
  await f.open({ model: accountModel, thinkingOption: "max", mode: "guarded" });
  assert.equal(f.config().mode, "guarded");
  assert.ok(f.events.some((event) => event.type === "session.ready"));
  assert.ok(!f.events.some((event) => event.type === "request.failed"));
  assert.equal(f.calls("session/setMode").length, 0);
  await f.prompt();
  assert.equal(f.calls("session/send").length, 1);
  assert.equal(f.calls("session/send")[0].modelSelection.providerId, ACCOUNT);
  assert.equal(f.config().model, accountModel);
});

test("resuming can switch models within the same provider", async (t) => {
  const f = await fixture(t, { resumeSelection: { providerId: "zai-api", modelId: "GLM-5.3", options: { reasoningLevel: "low" } } });
  await f.open({ model: FLASH }, { version: 1, data: { zcodeSessionId: "sess_resumed" } });
  assert.equal(f.calls("session/setModel").at(-1).model.modelId, "GLM-5.3-Flash");
  assert.equal(f.config().model, FLASH);
  assert.equal(f.config().thinkingOption, "low");
});

test("resuming without an override preserves the saved model and reasoning", async (t) => {
  const f = await fixture(t, { resumeSelection: { providerId: "zai-api", modelId: "GLM-5.3", options: { reasoningLevel: "high" } } });
  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_resumed" } });
  await f.prompt();
  assert.equal(f.config().model, BINGLM);
  assert.equal(f.calls("session/send").at(-1).modelSelection.options.reasoningLevel, "high");
});

test("resuming a plan session accepts the underlying permission mode from the setMode snapshot", async (t) => {
  const f = await fixture(t, { initialMode: "yolo", planBaseMode: "yolo", deferModeEvent: true });
  await f.open({ mode: "plan" }, { version: 1, data: { zcodeSessionId: "sess_plan" } });
  assert.equal(f.calls("session/setMode").at(-1).mode, "plan");
  assert.equal(f.config().mode, "plan");
  assert.ok(f.events.some((event) => event.type === "session.ready"));
  assert.ok(!f.events.some((event) => event.type === "request.failed"));
  await flush();
  assert.equal(f.config().mode, "plan");
  await f.prompt();
  assert.equal(f.calls("session/send").length, 1);
  assert.equal(f.config().mode, "plan");
  await f.configure({ mode: "yolo" });
  assert.equal(f.config().mode, "yolo");
  assert.ok(!f.events.some((event) => event.type === "request.failed"));
});

test("resuming replays visible ZCode history before session.ready when requested", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "user", messageId: "user-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "user-part-1", text: "Question" }],
      },
      {
        info: { role: "user", messageId: "hidden-1", semantics: { transcriptVisibility: "hidden" } },
        parts: [{ type: "text", partId: "hidden-part-1", text: "Injected instructions" }],
      },
      {
        info: { role: "user", messageId: "unknown-visibility-1" },
        parts: [{ type: "text", partId: "unknown-visibility-part-1", text: "Unclassified runtime content" }],
      },
      {
        info: { role: "assistant", messageId: "assistant-1", semantics: { transcriptVisibility: "visible" } },
        parts: [
          { type: "reasoning", partId: "reasoning-1", text: "Thinking" },
          { type: "text", partId: "assistant-part-1", text: "Answer" },
          {
            type: "tool", partId: "tool-part-1", callId: "tool-1", tool: "Bash",
            state: { status: "completed", input: { command: "pwd" }, output: "/workspace" },
          },
        ],
      },
    ],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "replay");
  // Usage notices are live-only; the session totals still update the context
  // meter asynchronously after the history rows.
  await flush();

  const history = f.events.filter((event) => event.type === "timeline.item");
  assert.deepEqual(history.map((event) => event.item.type), [
    "user_message", "reasoning", "assistant_message", "tool_call",
  ]);
  assert.deepEqual(history.map((event) => event.item.id), [
    "user-1", "reasoning-1", "assistant-1:text:0", "tool-1",
  ]);
  assert.equal(history[0].item.text, "Question");
  assert.equal(history[2].item.text, "Answer");
  assert.equal(history[3].item.status, "completed");
  assert.deepEqual(history[3].item.detail, { type: "shell", command: "pwd", output: "/workspace" });
  assert.ok(!history.some((event) => event.item.text === "Injected instructions"));
  assert.ok(!history.some((event) => event.item.text === "Unclassified runtime content"));
  assert.ok(f.events.findIndex((event) => event.type === "timeline.item") < f.events.findIndex((event) => event.type === "session.ready"));
  assert.equal(f.calls("session/read").filter((call) => call.messageLimit === 1000).length, 1);
  assert.equal(f.notifications().length, 0, "history replay must not duplicate usage notices");
  assert.ok(f.events.some((event) => event.type === "session.usage"));
});

test("tool.updated scheduled supplies arguments that streaming never delivered", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const items = () => f.events.filter((event) => event.type === "timeline.item" && event.item.id === "scheduled-shell");

  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-scheduled",
    payload: { kind: "scheduled", toolCallId: "scheduled-shell", toolName: "Bash", input: { command: "echo hi" } },
  });
  let item = items().at(-1).item;
  assert.equal(item.status, "running");
  assert.deepEqual(item.detail, { type: "shell", command: "echo hi" });

  // The started event repeats the name but carries no arguments; the row
  // must keep the scheduled input and not emit an empty replacement.
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-scheduled",
    payload: { kind: "started", toolCallId: "scheduled-shell", toolName: "Bash" },
  });
  assert.equal(items().length, 1);

  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-scheduled",
    payload: { kind: "result", toolCallId: "scheduled-shell", result: { success: true, content: "hi" } },
  });
  item = items().at(-1).item;
  assert.equal(item.status, "completed");
  assert.deepEqual(item.detail, { type: "shell", command: "echo hi", output: "hi" });
});

test("a started tool row is enriched when its scheduled arguments arrive later", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const items = () => f.events.filter((event) => event.type === "timeline.item" && event.item.id === "late-read");

  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-late",
    payload: { kind: "started", toolCallId: "late-read", toolName: "Read" },
  });
  assert.deepEqual(items().at(-1).item.detail, { type: "plain_text", label: "Read" });

  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-late",
    payload: { kind: "scheduled", toolCallId: "late-read", toolName: "Read", input: { file_path: "/workspace/README.md" } },
  });
  assert.deepEqual(items().at(-1).item.detail, { type: "read", filePath: "/workspace/README.md" });

  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-late",
    payload: { kind: "result", toolCallId: "late-read", result: { success: true, content: "# README" } },
  });
  assert.deepEqual(items().at(-1).item.detail, {
    type: "read", filePath: "/workspace/README.md", content: "# README",
  });
});

test("replayed tool parts recover arguments persisted only in state.raw", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "assistant", messageId: "assistant-raw", semantics: { transcriptVisibility: "visible" } },
        parts: [
          {
            type: "tool", partId: "tool-raw", callId: "tool-raw", tool: "Bash",
            state: {
              status: "completed",
              raw: JSON.stringify({ tool: "Bash", input: { command: "pwd" } }),
              output: "/workspace",
            },
          },
        ],
      },
    ],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_raw" } }, "replay");
  const item = f.events.find((event) => event.type === "timeline.item" && event.item.id === "tool-raw").item;
  assert.deepEqual(item.detail, { type: "shell", command: "pwd", output: "/workspace" });
});

test("a replayed tool without any recoverable input falls back to a named row", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "assistant", messageId: "assistant-noinput", semantics: { transcriptVisibility: "visible" } },
        parts: [
          {
            type: "tool", partId: "tool-noinput", callId: "tool-noinput", tool: "Read",
            state: { status: "completed", output: "file contents" },
          },
        ],
      },
    ],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_noinput" } }, "replay");
  const item = f.events.find((event) => event.type === "timeline.item" && event.item.id === "tool-noinput").item;
  assert.deepEqual(item.detail, { type: "plain_text", label: "Read" });
});

test("resuming with history skip does not fetch or replay the old ZCode transcript", async (t) => {
  const f = await fixture(t, {
    historyMessages: [{ info: { role: "user", messageId: "user-1" }, parts: [{ type: "text", text: "Old prompt" }] }],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "skip");

  assert.equal(f.calls("session/read").filter((call) => call.messageLimit === 1000).length, 0);
  assert.equal(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message").length, 0);
});

test("changing only mode preserves the selected provider and reasoning", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, thinkingOption: "low" });
  await f.configure({ mode: "guarded" });
  await f.prompt();
  assert.equal(f.config().model, BINGLM);
  assert.equal(f.config().mode, "guarded");
  assert.equal(f.config().thinkingOption, "low");
  assert.equal(f.calls("session/send").at(-1).modelSelection.providerId, "zai-api");
});

test("changing only reasoning preserves the selected model and mode", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, mode: "plan" });
  await f.configure({ thinkingOption: "high" });
  await f.prompt();
  assert.equal(f.config().model, BINGLM);
  assert.equal(f.config().mode, "plan");
  assert.equal(f.config().thinkingOption, "high");
  assert.equal(f.calls("session/send").at(-1).modelSelection.options.reasoningLevel, "high");
});

test("switching between same-name account and API models changes the actual send selection", async (t) => {
  const f = await fixture(t);
  await f.open({ model: accountModel, thinkingOption: "low" });
  await f.configure({ model: BINGLM });
  await f.prompt();
  assert.equal(f.calls("session/send").at(-1).modelSelection.providerId, "zai-api");
  await f.configure({ model: accountModel, thinkingOption: "high" });
  await f.prompt("steer");
  assert.equal(f.calls("session/setModel").at(-1).model.providerId, ACCOUNT);
  assert.deepEqual(f.calls("session/send").at(-1).modelSelection, { providerId: ACCOUNT, modelId: "GLM-5.3", options: { reasoningLevel: "high" } });
});

test("an incompatible previous reasoning level falls back to the new model default", async (t) => {
  const f = await fixture(t);
  await f.open({ model: "anthropic::claude", thinkingOption: "xhigh" });
  await f.configure({ model: BINGLM });
  assert.equal(f.config().thinkingOption, "max");
});

test("models with no reasoning options can be selected and sent", async (t) => {
  const f = await fixture(t);
  await f.open({ model: "plain::simple" });
  await f.prompt();
  assert.deepEqual(f.calls("session/send").at(-1).modelSelection, { providerId: "plain", modelId: "simple" });
});

test("failed switching reports failure and retains the previous confirmed selection", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, thinkingOption: "low" });
  f.rejectModel("GLM-5.3-Flash");
  await f.configure({ model: FLASH });
  assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "configure"));
  assert.equal(f.config().model, BINGLM);
  await f.prompt();
  assert.equal(f.calls("session/send").at(-1).modelSelection.modelId, "GLM-5.3");
});

test("failed initialization never reports ready or sends on the default provider", async (t) => {
  const f = await fixture(t);
  f.rejectModel("GLM-5.3");
  await f.open({ model: BINGLM });
  await f.prompt();
  assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "open"));
  assert.ok(!f.events.some((event) => event.type === "session.ready" || event.type === "session.opened"));
  assert.equal(f.calls("session/send").length, 0);
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
});

test("unknown model IDs and unsupported explicit reasoning fail without fallback", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const count = f.calls("session/setModel").length;
  await f.configure({ model: "GLM-5.3" });
  await f.configure({ model: BINGLM, thinkingOption: "medium" });
  assert.equal(f.calls("session/setModel").length, count);
  assert.equal(f.events.filter((event) => event.type === "request.failed").length, 2);
  assert.equal(f.config().model, BINGLM);
});

test("prompt waits for an in-flight model change", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  f.beforeSet(() => { started(); return held; });
  const change = f.configure({ model: FLASH, thinkingOption: "low" });
  await entered;
  const prompt = f.prompt();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls("session/send").length, 0);
  release();
  await Promise.all([change, prompt]);
  assert.deepEqual(f.calls("session/send").at(-1).modelSelection, { providerId: "zai-api", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "low" } });
});

test("send errors reach the client prompt result", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  f.rejectSend();
  await f.prompt();
  const result = f.events.find((event) => event.type === "session.prompt_result");
  assert.equal(result.result.type, "failed");
  assert.match(result.result.error.message, /send rejected/);
});

test("Paseo image prompts are sent as ZCode native image attachments", async (t) => {
  const f = await fixture(t);
  assert.ok(f.connection.capabilities.includes("prompt.image"));
  await f.open({ model: BINGLM });
  const imageData = Buffer.from("tiny png fixture").toString("base64");
  await f.prompt("auto", [
    { type: "text", text: "Describe " },
    { type: "image", mimeType: "image/png", data: imageData },
    { type: "text", text: " briefly." },
  ]);
  const send = f.calls("session/send").at(-1);
  assert.equal(send.content, "Describe  briefly.");
  assert.deepEqual(send.attachments, [{
    kind: "image",
    filename: "image-1.png",
    mimeType: "image/png",
    sizeBytes: Buffer.byteLength("tiny png fixture"),
    dataBase64: imageData,
  }]);
});

test("image-only prompts preserve image attachments without requiring text", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt("auto", [{ type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" }]);
  assert.equal(f.calls("session/send").at(-1).content, "");
  assert.equal(f.calls("session/send").at(-1).attachments[0].kind, "image");
});

test("image data URLs override a generic MIME type and malformed images fail clearly", () => {
  assert.deepEqual(prepareZcodePrompt([
    { type: "image", mimeType: "image/*", data: "data:image/webp;base64,aGVsbG8=" },
  ]).attachments, [{
    kind: "image", filename: "image-1.webp", mimeType: "image/webp",
    sizeBytes: 5, dataBase64: "aGVsbG8=",
  }]);
  assert.throws(() => prepareZcodePrompt([{ type: "image", mimeType: "image/png", data: "not base64!" }]), /not valid base64/);
  assert.throws(() => prepareZcodePrompt([{ type: "image", mimeType: "text/plain", data: "aGVsbG8=" }]), /MIME type/);
});

test("an early provider failure emits one timeline error without fabricating a failed turn", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "zcode.turn_failed", sessionId, turnId: "turn_early_failure" });
  assert.equal(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "error").length, 1);
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.state === "failed"));
});

test("a provider failure after turn start closes that turn as failed", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_started" });
  f.sessionEvent({ type: "zcode.turn_failed", sessionId, turnId: "turn_started" });
  assert.ok(f.events.some((event) => event.type === "session.turn" && event.turnId === "turn_started" && event.state === "failed"));
});

test("ZCode 4.0 turn.failed settles a started turn with the provider reason", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_failed_40" });
  f.sessionEvent({
    type: "turn.failed", sessionId, turnId: "turn_failed_40",
    payload: { error: { type: "provider", message: "ProviderBusinessError: [1305] overloaded" }, turnPhase: "model" },
  });
  const turnEnd = f.events.find((event) => event.type === "session.turn" && event.turnId === "turn_failed_40" && event.state !== "started");
  assert.equal(turnEnd.state, "failed");
  assert.match(turnEnd.error.message, /1305/);
  assert.equal(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "error").length, 1);
});

test("turn.failed before turn start fails the pending prompt without inventing a turn", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({
    type: "turn.failed", sessionId, turnId: "turn_failed_early",
    payload: { error: { type: "provider", message: "quota exhausted" }, turnPhase: "model" },
  });
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.state === "failed"));
  assert.equal(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "error").length, 1);

  // The legacy operation event for the same turn must not duplicate the error.
  f.sessionEvent({ type: "zcode.turn_failed", sessionId, turnId: "turn_failed_early" });
  assert.equal(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "error").length, 1);
});

test("pausing (turn.completed resultType cancelled) reports a canceled turn, not a failure", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_paused" });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn_paused",
    payload: { response: "", resultType: "cancelled", tokenCount: 0, toolCallCount: 0 },
  });
  const turnEnd = f.events.find((event) => event.type === "session.turn" && event.turnId === "turn_paused" && event.state !== "started");
  assert.equal(turnEnd.state, "canceled");
  assert.equal(turnEnd.error, undefined);
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.state === "failed"));
  assert.ok(!f.events.some((event) => event.type === "timeline.item" && event.item.type === "error"));
  assert.ok(!f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
});

test("execution error result types still close the turn as failed", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_errored" });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn_errored",
    payload: { response: "", resultType: "error_max_turns", tokenCount: 0, toolCallCount: 0 },
  });
  const turnEnd = f.events.find((event) => event.type === "session.turn" && event.turnId === "turn_errored" && event.state !== "started");
  assert.equal(turnEnd.state, "failed");
  assert.equal(turnEnd.error.message, "error_max_turns");
});

test("resetting reasoning preserves the model and uses its advertised default", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM, thinkingOption: "low" });
  await f.configure({ thinkingOption: null });
  assert.equal(f.config().model, BINGLM);
  assert.equal(f.config().thinkingOption, "max");
});

test("official state notifications update the UI and reject older revisions", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  f.externalState({ model: { current: { providerId: "zai-api", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "low" } } }, mode: { current: "plan" } }, 8);
  assert.equal(f.config().model, FLASH);
  assert.equal(f.config().thinkingOption, "low");
  assert.equal(f.config().mode, "plan");
  f.notify({ model: { current: defaultSelection }, mode: { current: "build" } }, 7);
  assert.equal(f.config().model, FLASH);
  assert.equal(f.config().mode, "plan");
  await f.prompt();
  assert.equal(f.calls("session/send").at(-1).expectedRevision, 8);
  assert.equal(f.calls("session/send").at(-1).modelSelection.modelId, "GLM-5.3-Flash");
});

test("sending reads authoritative state even if a notification was missed", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  f.externalState({ model: { current: { providerId: "zai-api", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } } } }, 4, false);
  await f.prompt();
  assert.equal(f.config().model, FLASH);
  assert.equal(f.calls("session/send").at(-1).modelSelection.modelId, "GLM-5.3-Flash");
  assert.equal(f.calls("session/send").at(-1).expectedRevision, 4);
});

test("a request refused because the session moved on is read again and sent once more", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.enforceRevision();
  // The session changes in the moment between the plugin's read and ZCode
  // taking its request. ZCode refuses it with nothing done.
  const revision = f.state(sessionId).revision + 1;
  let moved = false;
  f.beforeSend(() => {
    if (moved) return;
    moved = true;
    f.session(sessionId, { revision });
  });
  await f.prompt();
  assert.deepEqual(f.calls("session/send").map((params) => params.expectedRevision), [revision - 1, revision]);
  assert.ok(!f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
});

test("a request the session keeps moving away from is given up after two more tries", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.enforceRevision();
  // The session changes ahead of every attempt.
  f.beforeSend(() => f.session(sessionId, { revision: f.state(sessionId).revision + 1 }));
  await f.prompt();
  assert.equal(f.calls("session/send").length, 3);
  const result = f.events.filter((event) => event.type === "session.prompt_result").at(-1);
  assert.equal(result.result.type, "failed");
  assert.match(result.result.error.message, /Session state revision mismatch/);
});

test("a send refused for any other reason is not sent again", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  f.failNext("session/send", "Prompt admission rejected: a turn is already starting");
  await f.prompt();
  assert.equal(f.calls("session/send").length, 1);
  const result = f.events.find((event) => event.type === "session.prompt_result");
  assert.equal(result.result.type, "failed");
  assert.match(result.result.error.message, /Prompt admission rejected/);
});

test("catalog probes use deferred persistence", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  assert.equal(f.calls("session/create")[1].persistence, "deferred");
});

test("opening waits for the runtime and subscribes before probing the catalog", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const order = f.methodOrder();
  const ensureReady = order.indexOf("session/lifecycle/ensureReady");
  const subscribe = order.indexOf("session/subscribe");
  const catalogProbe = order.lastIndexOf("session/create");
  assert.ok(ensureReady >= 0, "ZCode 4.0 runtimes are awaited before use");
  assert.ok(ensureReady < subscribe, "the runtime must be ready before subscribing");
  assert.ok(subscribe < catalogProbe, "the resumed session must be subscribed before the throwaway catalog probe");
});

test("opening retries a subscribe while ZCode 4.0 is still activating the runtime", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  f.failNext("session/subscribe");
  const opening = f.open({ model: BINGLM });
  await flush();
  t.mock.timers.tick(200);
  await opening;
  assert.equal(f.calls("session/subscribe").length, 2);
  assert.ok(f.events.some((event) => event.type === "session.ready"));
});

test("older app-servers without the lifecycle API still open sessions", async (t) => {
  const f = await fixture(t);
  f.failNext("session/lifecycle/ensureReady", "Unknown method: session/lifecycle/ensureReady");
  await f.open({ model: BINGLM });
  assert.ok(f.events.some((event) => event.type === "session.ready"));
  assert.equal(f.calls("session/subscribe").length, 1);
});

test("explicit catalog requests bypass the TTL and re-probe ZCode live", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const probes = () => f.calls("session/create").filter((params) => params.persistence === "deferred").length;
  assert.equal(probes(), 1);
  // The ZCode app now reports a provider the first probe never saw.
  f.setAvailable([...available, {
    ref: { providerId: "new-provider", modelId: "glm-5.3" },
    label: "glm-5.3", providerLabel: "bai", contextWindow: 128_000,
  }]);
  await f.refreshCatalog("catalog-2");
  const catalog = f.events.find((event) => event.type === "catalog" && event.requestId === "catalog-2").catalog;
  assert.ok(catalog.models.some((model) => model.id === "new-provider::glm-5.3"), "refresh must return the live model list");
  assert.equal(probes(), 2);
  // The forced probe repopulates the shared cache: another open within the
  // TTL must not probe again and must see the new model.
  await f.open({ model: BINGLM }, undefined, "skip", "paseo-session-2");
  assert.equal(probes(), 2);
  assert.ok(f.config().models.some((model) => model.id === "new-provider::glm-5.3"));
});

test("account registration marks the account entitled and leaves its models to the CLI", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  const [registration] = f.calls("provider/updateAccountConfig");
  assert.equal(registration.basedOnZCodeBuiltinRevision, f.builtinRevision());
  assert.deepEqual(registration.providers[ACCOUNT], ENTITLED);
  assert.deepEqual(registration.states[ACCOUNT], { availability: "available", entitled: true, current: true });
});

test("runtime header requests answer with the account's API key", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  f.serverRequest("headers-1", { providerId: ACCOUNT }, "interaction/requestProviderRuntimeHeaders");
  assert.deepEqual(f.serverReplies, [{
    id: "headers-1",
    result: { headersApplied: true, requestAuth: { apiKey: "manual-key" } },
  }]);

  f.serverRequest("headers-2", { providerId: "account:unknown" }, "interaction/requestProviderRuntimeHeaders");
  assert.deepEqual(f.serverReplies.at(-1), { id: "headers-2", result: { headersApplied: false } });
});

test("a refresh re-registers accounts when ZCode's built-in provider config moves", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  const [first] = f.calls("provider/updateAccountConfig");
  // The file-derived revision matched the registry-ready line, so later
  // refreshes may trust it.
  assert.equal(first.basedOnZCodeBuiltinRevision, f.builtinRevision());

  // The desktop app wrote a release adding models. The CLI keeps its last
  // registry snapshot for as long as the registration names the old revision.
  f.writeBuiltinRevision(48);
  await f.refreshCatalog("refresh-moved");
  const registrations = f.calls("provider/updateAccountConfig");
  assert.equal(registrations.length, 2);
  assert.equal(registrations[1].basedOnZCodeBuiltinRevision, f.builtinRevision());
  assert.notEqual(registrations[1].revision, first.revision);
  assert.ok(f.events.some((event) => event.type === "catalog" && event.requestId === "refresh-moved"));

  // Nothing moved since: the registration stands and the CLI only re-reads
  // the user's provider config.
  await f.refreshCatalog("refresh-same");
  assert.equal(f.calls("provider/updateAccountConfig").length, 2);
  assert.deepEqual(f.calls("provider/refreshRegistry"), [{ reason: "paseo-catalog-refresh" }]);
});

test("a refresh follows accounts connected or disconnected in the desktop app", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  f.setAccountProviders([INDIVIDUAL_PLAN, TEAM_PLAN]);
  await f.refreshCatalog();
  assert.deepEqual(
    Object.keys(f.calls("provider/updateAccountConfig").at(-1).providers).sort(),
    [ACCOUNT, TEAM_PLAN.providerId].sort(),
  );
  f.setAccountProviders([TEAM_PLAN]);
  await f.refreshCatalog();
  const registration = f.calls("provider/updateAccountConfig").at(-1);
  assert.deepEqual(Object.keys(registration.providers), [TEAM_PLAN.providerId]);
  assert.deepEqual(registration.providers[TEAM_PLAN.providerId], ENTITLED);
});

test("a refresh registers an account connected after the plugin loaded", async (t) => {
  const f = await fixture(t, { builtinRevision: 47 });
  await f.open({ model: BINGLM });
  assert.equal(f.calls("provider/updateAccountConfig").length, 0);
  f.setAccountProviders([INDIVIDUAL_PLAN]);
  await f.refreshCatalog();
  assert.deepEqual(f.calls("provider/updateAccountConfig").at(-1)?.providers[ACCOUNT], ENTITLED);
});

test("an account connected later registers without a fresh registry log line", async (t) => {
  // The app-server has been running since before the account existed, so its
  // provider_registry.ready line predates this registration.
  const f = await fixture(t, { builtinRevision: 47, appServerRunning: true });
  await f.open({ model: BINGLM });
  f.setAccountProviders([INDIVIDUAL_PLAN]);
  await f.refreshCatalog();
  assert.equal(f.calls("provider/updateAccountConfig").at(-1)?.basedOnZCodeBuiltinRevision, f.builtinRevision());
});

test("accounts are registered again after the app-server is replaced", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  assert.equal(f.calls("provider/updateAccountConfig").length, 1);
  f.appServerExit();
  await f.refreshCatalog();
  const registrations = f.calls("provider/updateAccountConfig");
  assert.equal(registrations.length, 2);
  assert.equal(registrations[1].basedOnZCodeBuiltinRevision, f.builtinRevision());
});

test("a refresh that reads no accounts keeps the working registration", async (t) => {
  const f = await fixture(t, { accountProviders: [INDIVIDUAL_PLAN], builtinRevision: 47 });
  await f.open({ model: accountModel });
  // Credentials mid-rewrite or a keychain hiccup must not retract accounts,
  // not even when the built-in provider config moved in the meantime.
  f.setAccountProviders([]);
  f.writeBuiltinRevision(48);
  await f.refreshCatalog();
  assert.equal(f.calls("provider/updateAccountConfig").length, 1);
  // Once the accounts read again, the registration catches up in one step.
  f.setAccountProviders([INDIVIDUAL_PLAN]);
  await f.refreshCatalog();
  const registrations = f.calls("provider/updateAccountConfig");
  assert.equal(registrations.length, 2);
  assert.equal(registrations[1].basedOnZCodeBuiltinRevision, f.builtinRevision());
});

test("archive and unarchive use the desktop task index even for a closed session", async (t) => {
  const f = await fixture(t);
  assert.ok(f.connection.capabilities.includes("session.archive"));
  await f.archive("sess_closed");
  await f.archive("sess_closed", false);
  assert.deepEqual(f.archiveCalls, [{ sessionId: "sess_closed", archived: true }, { sessionId: "sess_closed", archived: false }]);
  assert.equal(f.events.filter((event) => event.type === "request.completed" && event.requestId === "archive").length, 2);
});

test("failed desktop archiving never reports success", async (t) => {
  const f = await fixture(t);
  f.rejectArchive("task is missing");
  await f.archive("sess_missing");
  assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "archive"));
  assert.ok(!f.events.some((event) => event.type === "request.completed" && event.requestId === "archive"));
});

test("archived desktop sessions are excluded from the import picker", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const id = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  await f.archive(id);
  await f.connection.send({ type: "sessions", requestId: "list" });
  const list = f.events.filter((event) => event.type === "sessions").at(-1);
  assert.ok(!list.sessions.some((session) => session.persistence.data.zcodeSessionId === id));
});

test("a mode change that the runtime does not apply reports failure and retains official state", async (t) => {
  const f = await fixture(t, { ignoreModeChange: true });
  await f.open({ model: BINGLM });
  await f.configure({ mode: "guarded" });
  assert.equal(f.config().mode, "build");
  const failure = f.events.find((event) => event.type === "request.failed" && event.requestId === "configure");
  assert.match(failure.error.message, /did not apply mode/);
});

test("running ZCode subagents attach as nested Paseo subsessions and poll until done", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.setSubagents(sessionId, {
    revision: 1,
    childSessionIds: ["sess_subagent_a"],
    running: [{
      childSessionId: "sess_subagent_a", agentId: "agent_a", toolCallId: "agent-call-1",
      subagentType: "Explore", title: "探索结构", status: "running",
    }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_subagent_a", {
    sessionStatus: "running",
    messages: [
      { info: { role: "user", messageId: "cu-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cu-1", text: "调研任务" }] },
    ],
  });

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent",
    payload: { kind: "tool_call", toolCallId: "agent-call-1", toolName: "Agent", input: { description: "探索结构", subagent_type: "Explore" } },
  });
  t.mock.timers.tick(subagentSyncTiming.spawnMs); await flush();

  const opened = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_a");
  assert.ok(opened, "child subsession must be opened");
  assert.equal(opened.parentSessionId, "paseo-session");
  assert.equal(opened.toolCallId, "agent-call-1");
  assert.equal(opened.restoration, "parent");
  assert.equal(opened.title, "探索结构");
  const card = f.events.filter((event) => event.type === "timeline.item" && event.item.id === "agent-call-1").at(-1).item;
  assert.equal(card.status, "running");
  assert.equal(card.detail.type, "sub_agent");
  assert.equal(card.detail.childSessionId, "sess_subagent_a");
  assert.equal(card.detail.subAgentType, "Explore");
  assert.equal(card.detail.description, "探索结构");
  const childItems = () => f.events.filter((event) => event.type === "timeline.item" && event.sessionId === "sess_subagent_a");
  assert.deepEqual(childItems().map((event) => event.item.id), ["cu-1"]);

  // Polling streams new child rows as they appear in the transcript.
  f.session("sess_subagent_a", { messages: [
    { info: { role: "user", messageId: "cu-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cu-1", text: "调研任务" }] },
    { info: { role: "assistant", messageId: "ca-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "ca-1", text: "调研结论" }] },
  ] });
  t.mock.timers.tick(subagentSyncTiming.subagentPollMs); await flush();
  assert.deepEqual(childItems().map((event) => event.item.id), ["cu-1", "ca-1:text:0"]);

  // When the child leaves the active status set the turn is settled and polling stops;
  // one final backfill re-read catches rows persisted after the status flipped.
  f.session("sess_subagent_a", { sessionStatus: "idle" });
  t.mock.timers.tick(subagentSyncTiming.subagentPollMs); await flush();
  const childTurn = f.events.find((event) => event.type === "session.turn" && event.sessionId === "sess_subagent_a");
  assert.equal(childTurn.state, "completed");
  const readsAfterDone = f.calls("session/read").filter((call) => call.sessionId === "sess_subagent_a").length;
  t.mock.timers.tick(subagentSyncTiming.backfillMs); await flush();
  assert.equal(f.calls("session/read").filter((call) => call.sessionId === "sess_subagent_a").length, readsAfterDone + 1);
  t.mock.timers.tick(subagentSyncTiming.backfillMs * 4); await flush();
  assert.equal(f.calls("session/read").filter((call) => call.sessionId === "sess_subagent_a").length, readsAfterDone + 1);
});

test("a subagent transcript read is retried while its runtime starts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_ready"],
    running: [{ childSessionId: "sess_subagent_ready", toolCallId: "agent-call-ready", subagentType: "Explore", status: "running" }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_subagent_ready", {
    sessionStatus: "running",
    messages: [
      { info: { role: "user", messageId: "cu-ready", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cu-ready", text: "调研任务" }] },
    ],
  });
  f.failNext("session/read");
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent-ready",
    payload: { kind: "tool_call", toolCallId: "agent-call-ready", toolName: "Agent", input: {} },
  });
  t.mock.timers.tick(subagentSyncTiming.spawnMs); await flush();
  t.mock.timers.tick(200); await flush();
  const opened = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_ready");
  assert.ok(opened, "the retried read must still attach the child");
  assert.ok(f.events.some((event) => event.type === "timeline.item" && event.sessionId === "sess_subagent_ready" && event.item.id === "cu-ready"));
});

test("a finished Agent tool call replays the ended subagent with its outcome", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent-2",
    payload: { kind: "tool_call", toolCallId: "agent-call-2", toolName: "Agent", input: { description: "读文档", subagent_type: "Explore" } },
  });
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_b"],
    running: [],
    ended: {
      total: 1,
      items: [{ childSessionId: "sess_subagent_b", toolCallId: "agent-call-2", subagentType: "Explore", title: "读文档", status: "success", summary: "调研完成" }],
    },
  });
  f.session("sess_subagent_b", { messages: [
    { info: { role: "assistant", messageId: "cb-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cb-1", text: "调研结论" }] },
  ] });
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-agent-2",
    payload: { kind: "result", toolCallId: "agent-call-2", result: { success: true, content: "调研完成汇报" } },
  });
  t.mock.timers.tick(0); await flush();

  assert.ok(!f.calls("session/subscribe").some((call) => call.sessionId === "sess_subagent_b"), "ended children are not followed live");
  const opened = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_b");
  assert.equal(opened.parentSessionId, "paseo-session");
  assert.equal(opened.toolCallId, "agent-call-2");
  const childItems = f.events.filter((event) => event.type === "timeline.item" && event.sessionId === "sess_subagent_b");
  assert.deepEqual(childItems.map((event) => event.item.id), ["cb-1:text:0"]);
  const childTurn = f.events.find((event) => event.type === "session.turn" && event.sessionId === "sess_subagent_b");
  assert.equal(childTurn.state, "completed");
  const card = f.events.filter((event) => event.type === "timeline.item" && event.item.id === "agent-call-2").at(-1).item;
  assert.equal(card.status, "completed");
  assert.equal(card.detail.childSessionId, "sess_subagent_b");
  assert.equal(card.detail.log, "调研完成汇报");
});

test("subagent subsessions close with their parent session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_e"],
    running: [{ childSessionId: "sess_subagent_e", toolCallId: "agent-call-5", subagentType: "Explore" }],
    ended: { total: 0, items: [] },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent-5",
    payload: { kind: "tool_call", toolCallId: "agent-call-5", toolName: "Agent", input: {} },
  });
  t.mock.timers.tick(subagentSyncTiming.spawnMs); await flush();
  assert.ok(f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_e"));

  await f.connection.send({ type: "session.close", requestId: "close", sessionId: "paseo-session" });
  assert.ok(f.events.some((event) => event.type === "session.closed" && event.sessionId === "sess_subagent_e"));
  assert.ok(f.events.some((event) => event.type === "session.closed" && event.sessionId === "paseo-session"));
});

test("subagent subsessions wait for the parent open handshake", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const parentSessionId = "sess_resume_parent";
  f.setSubagents(parentSessionId, {
    revision: 1,
    childSessionIds: ["sess_subagent_deferred"],
    running: [{
      childSessionId: "sess_subagent_deferred", toolCallId: "agent-call-deferred",
      subagentType: "Explore", title: "延迟挂载", status: "running",
    }],
    ended: { total: 0, items: [] },
  });
  f.session(parentSessionId, { sessionStatus: "running" });
  f.session("sess_subagent_deferred", { sessionStatus: "running", messages: [] });

  let releaseSetModel;
  f.beforeSet(() => new Promise((resolve) => { releaseSetModel = resolve; }));
  const opening = f.open({}, { version: 1, data: { zcodeSessionId: parentSessionId } }, "replay");
  await flush();
  assert.ok(releaseSetModel, "the open handshake reaches model selection");

  // The app-server replays subagent background jobs while the handshake is
  // still waiting on model selection, i.e. before session.opened is emitted.
  f.sessionEvent({
    type: "session.updated", sessionId: parentSessionId,
    payload: { backgroundJobs: [{ taskId: "task-deferred", taskKind: "subagent", status: "running" }] },
  });
  t.mock.timers.tick(0); await flush();
  assert.ok(
    !f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_deferred"),
    "a subsession must not open before the parent session.opened",
  );

  releaseSetModel();
  await opening; await flush();
  t.mock.timers.tick(0); await flush();
  const parentIndex = f.events.findIndex((event) => event.type === "session.opened" && event.sessionId === "paseo-session");
  const childIndex = f.events.findIndex((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_deferred");
  assert.ok(parentIndex >= 0, "the parent session must open");
  assert.ok(childIndex > parentIndex, "the child opens only after the parent");
});

test("in-flight subagent adoption stops when the parent session closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_late"],
    running: [{ childSessionId: "sess_subagent_late", toolCallId: "agent-call-late", subagentType: "Explore" }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_subagent_late", { sessionStatus: "running", messages: [] });
  let releaseListing;
  f.beforeSubagents(() => new Promise((resolve) => { releaseListing = resolve; }));
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-late",
    payload: { kind: "tool_call", toolCallId: "agent-call-late", toolName: "Agent", input: {} },
  });
  t.mock.timers.tick(subagentSyncTiming.spawnMs); await flush();
  assert.ok(releaseListing, "the reconciliation pass is waiting on the listing");

  await f.connection.send({ type: "session.close", requestId: "close", sessionId: "paseo-session" });
  releaseListing(); await flush();
  t.mock.timers.tick(subagentSyncTiming.spawnFollowUpMs); await flush();
  assert.ok(!f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_late"));
});

test("a failed open does not leave the next open bound to the failed Paseo session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const parentSessionId = "sess_retry_parent";
  f.setSubagents(parentSessionId, {
    revision: 1,
    childSessionIds: ["sess_retry_child"],
    running: [{
      childSessionId: "sess_retry_child", toolCallId: "agent-call-retry",
      subagentType: "Explore", title: "重试后挂载", status: "running",
    }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_retry_child", { sessionStatus: "running", messages: [] });
  f.rejectModel("GLM-5.3");

  await f.open({ model: BINGLM }, { version: 1, data: { zcodeSessionId: parentSessionId } }, "replay");
  assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "open"));
  assert.ok(!f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_retry_child"));
  await f.open({ model: FLASH }, { version: 1, data: { zcodeSessionId: parentSessionId } }, "replay", "paseo-retry");
  t.mock.timers.tick(0); await flush();

  const opened = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_retry_child");
  assert.ok(opened, "the subagent must attach after the successful retry");
  assert.equal(opened.parentSessionId, "paseo-retry", "subsessions must use the retried Paseo session id");
  assert.ok(
    !f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_retry_child"
      && event.parentSessionId === "paseo-session"),
    "the failed open's Paseo session id must never appear as a parent",
  );
});

test("reopening while the previous Paseo session is closing binds new subsessions to the new parent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const parentSessionId = "sess_switch_parent";
  const persistence = { version: 1, data: { zcodeSessionId: parentSessionId } };
  f.setSubagents(parentSessionId, {
    revision: 1,
    childSessionIds: ["sess_switch_child_1"],
    running: [{
      childSessionId: "sess_switch_child_1", toolCallId: "agent-call-switch-1",
      subagentType: "Explore", status: "running",
    }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_switch_child_1", { sessionStatus: "running", messages: [] });

  await f.open({}, persistence, "replay");
  t.mock.timers.tick(0); await flush();
  const firstOpen = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_switch_child_1");
  assert.equal(firstOpen.parentSessionId, "paseo-session");

  let releaseClose;
  f.beforeClose(() => new Promise((resolve) => { releaseClose = resolve; }));
  const closing = f.close("paseo-session");
  await flush();
  assert.ok(releaseClose, "the close must be in flight");

  // A second child appears while the old parent is still closing; it can only
  // be adopted by the reopened parent.
  f.setSubagents(parentSessionId, {
    revision: 2,
    childSessionIds: ["sess_switch_child_1", "sess_switch_child_2"],
    running: [
      { childSessionId: "sess_switch_child_1", toolCallId: "agent-call-switch-1", subagentType: "Explore", status: "running" },
      { childSessionId: "sess_switch_child_2", toolCallId: "agent-call-switch-2", subagentType: "Explore", status: "running" },
    ],
    ended: { total: 0, items: [] },
  });
  f.session("sess_switch_child_2", { sessionStatus: "running", messages: [] });
  const reopening = f.open({}, persistence, "replay", "paseo-second");
  await flush();

  releaseClose();
  await closing;
  await reopening;
  t.mock.timers.tick(0); await flush();

  const secondChild = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_switch_child_2");
  assert.ok(secondChild, "the new subagent must attach after the reopen");
  assert.equal(secondChild.parentSessionId, "paseo-second", "it must belong to the reopened Paseo session");
  assert.ok(
    !f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_switch_child_2"
      && event.parentSessionId === "paseo-session"),
    "a child must never attach to the Paseo session that is being closed",
  );
  assert.ok(f.events.some((event) => event.type === "session.closed" && event.sessionId === "paseo-session"));
});

test("opening the same ZCode session again rebinds existing subsessions to the new parent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const parentSessionId = "sess_rebind_parent";
  const persistence = { version: 1, data: { zcodeSessionId: parentSessionId } };
  f.setSubagents(parentSessionId, {
    revision: 1,
    childSessionIds: ["sess_rebind_child_1"],
    running: [{
      childSessionId: "sess_rebind_child_1", toolCallId: "agent-call-rebind-1",
      subagentType: "Explore", status: "running",
    }],
    ended: { total: 0, items: [] },
  });
  f.session("sess_rebind_child_1", { sessionStatus: "running", messages: [] });

  await f.open({}, persistence, "replay");
  t.mock.timers.tick(0); await flush();
  const first = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_rebind_child_1");
  assert.equal(first.parentSessionId, "paseo-session");

  f.setSubagents(parentSessionId, {
    revision: 2,
    childSessionIds: ["sess_rebind_child_1", "sess_rebind_child_2"],
    running: [
      { childSessionId: "sess_rebind_child_1", toolCallId: "agent-call-rebind-1", subagentType: "Explore", status: "running" },
      { childSessionId: "sess_rebind_child_2", toolCallId: "agent-call-rebind-2", subagentType: "Explore", status: "running" },
    ],
    ended: { total: 0, items: [] },
  });
  f.session("sess_rebind_child_2", { sessionStatus: "running", messages: [] });

  await f.open({}, persistence, "replay", "paseo-second");
  t.mock.timers.tick(0); await flush();

  const reopened = f.events.filter((event) => event.type === "session.opened" && event.sessionId === "sess_rebind_child_1").at(-1);
  assert.equal(reopened.parentSessionId, "paseo-second", "the existing child must be rebound to the new parent");
  const secondChild = f.events.find((event) => event.type === "session.opened" && event.sessionId === "sess_rebind_child_2");
  assert.equal(secondChild.parentSessionId, "paseo-second");
  assert.ok(
    f.events.some((event) => event.type === "session.closed" && event.sessionId === "sess_rebind_child_1"),
    "children bound to the superseded parent must be closed",
  );
  assert.ok(
    !f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_rebind_child_2"
      && event.parentSessionId === "paseo-session"),
    "a child must never attach to the superseded Paseo session",
  );
});

test("without session.subsession, subagents stay on the legacy background card", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { subsessions: false });
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "bg-sub-1", taskKind: "subagent", status: "running" } });
  t.mock.timers.tick(0); await flush();
  assert.ok(f.events.some((event) => event.type === "timeline.item" && event.item.id === "zcode:background:bg-sub-1"));

  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_c"],
    running: [{ childSessionId: "sess_subagent_c", toolCallId: "agent-call-3", subagentType: "Explore" }],
    ended: { total: 0, items: [] },
  });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-x", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.equal(f.calls("session/subagents").length, 0);
  assert.ok(!f.events.some((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_c"));
});

test("with session.subsession, subagent background tasks render as subsessions instead of shell cards", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "bg-sub-2", taskKind: "subagent", status: "running" } });
  t.mock.timers.tick(0); await flush();
  assert.ok(!f.events.some((event) => event.type === "timeline.item" && event.item.id === "zcode:background:bg-sub-2"));
  // bash background tasks keep their shell card
  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "bg-bash-1", taskKind: "bash", command: "npm test", status: "running" } });
  t.mock.timers.tick(0); await flush();
  assert.ok(f.events.some((event) => event.type === "timeline.item" && event.item.id === "zcode:background:bg-bash-1"));
});

/** A subagent fleet ZCode keeps running after the main agent's turn is over. */
const RUNNING_FLEET = [
  { taskId: "agent_alpha", toolName: "Agent", taskKind: "subagent", status: "running" },
  { taskId: "agent_beta", toolName: "Agent", taskKind: "subagent", status: "running" },
];

/** The provider-owned turn standing in for background work, as Paseo hears it. */
const backgroundTurnEvents = (f) => f.events.filter((event) => event.type === "session.turn"
  && event.turnId.startsWith("zcode:background-turn:"));

/**
 * Runs a prompted turn to completion while subagents are still running: the
 * main agent delegated to a background fleet and stopped, as ZCode reports it.
 */
async function settleBehindFleet(t, f, options = {}) {
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.session(sessionId, { backgroundJobs: structuredClone(options.fleet ?? RUNNING_FLEET) });
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-1" });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-1", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  return sessionId;
}

test("a turn that ends while background tasks keep running hands over to a background turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);
  // ZCode's own turn is over, but the agent is not: Paseo must not be told it went idle.
  assert.deepEqual(backgroundTurnEvents(f).map((event) => [event.state, event.sessionId]), [["started", "paseo-session"]]);
  assert.equal(f.events.filter((event) => event.type === "session.turn").at(-1).turnId, "zcode:background-turn:1");

  f.session(sessionId, { backgroundJobs: RUNNING_FLEET.map((job) => ({ ...job, status: "success" })) });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "agent_beta", taskKind: "subagent", status: "completed" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "completed"]);
});

test("the background turn closes on its own once the last task ends without a push", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);
  // No session.updated arrives for the last task.
  f.session(sessionId, { backgroundJobs: RUNNING_FLEET.map((job) => ({ ...job, status: "success" })) });
  t.mock.timers.tick(subagentSyncTiming.backgroundPollMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "completed"]);
});

test("ZCode turns that start behind the background turn never get a Paseo turn of their own", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  // A finished subagent wakes the main agent without a prompt. Announcing that
  // turn would end in Paseo dipping to idle in the middle of the background work.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-wakeup" });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-wakeup", payload: { kind: "text_delta", delta: "第一路审查已返回" } });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-wakeup", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-wakeup"));
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started"]);
  assert.ok(f.events.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message"));

  // The fleet drains while a later wake-up turn is still answering: the answer
  // is part of the background work and the turn waits for it.
  f.session(sessionId, { backgroundJobs: RUNNING_FLEET.map((job) => ({ ...job, status: "success" })) });
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-final" });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started"]);
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-final", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "completed"]);
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-final"));
});

test("a prompt sent during the background turn runs inside it instead of replacing the work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-asked" });
  // Paseo binds the prompt to the turn that is already open, so it never
  // interrupts the fleet to make room for the message.
  assert.deepEqual(f.events.filter((event) => event.type === "session.prompt_result").at(-1).result, { type: "turn", turnId: "zcode:background-turn:1" });
  assert.equal(f.calls("session/stop").length, 0);
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-asked"));

  // The prompt's turn ends with ZCode's answer to it; the fleet's remaining
  // work then continues under a new background turn.
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-asked", payload: { resultType: "success" } });
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "completed"]);
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => [event.turnId, event.state]), [
    ["zcode:background-turn:1", "started"],
    ["zcode:background-turn:1", "completed"],
    ["zcode:background-turn:2", "started"],
  ]);
});

test("stopping during the background turn cancels the fleet and it stays stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);
  assert.ok(f.events.some((event) => event.type === "request.completed" && event.requestId === "stop"));
  // Paseo interrupts the same way before replacing a turn, so the fleet is
  // only cancelled once no prompt has followed.
  assert.deepEqual(f.calls("session/cancelBackgroundTask"), []);
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  assert.deepEqual(f.calls("session/cancelBackgroundTask").map((params) => params.taskId).sort(), ["agent_alpha", "agent_beta"]);

  // A task ZCode could not cancel is still running: that must not revive the agent.
  f.session(sessionId, { backgroundJobs: [{ ...RUNNING_FLEET[1], cancellable: false }] });
  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "agent_beta", taskKind: "subagent", status: "running" } });
  t.mock.timers.tick(subagentSyncTiming.backgroundPollMs); await flush();
  assert.equal(backgroundTurnEvents(f).length, 2);

  // The next prompt is a fresh start: work it leaves behind shows again.
  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-2" });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-2", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled", "started"]);
});

test("a message that follows an interrupt replaces the turn without touching the fleet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  // What Paseo does when a person writes to a running agent: interrupt, then prompt.
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  await f.prompt();
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  assert.deepEqual(f.calls("session/cancelBackgroundTask"), []);
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);

  // The message gets a turn of its own and the fleet's work resumes after it.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-asked" });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-asked", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.ok(f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-asked" && event.state === "completed"));
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled", "started"]);
});

test("a prompt ZCode folds into a running turn is bound to that turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  // A subagent just finished and ZCode woke the main agent; no turn.started
  // will follow the message below because ZCode feeds it to that turn.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-wakeup" });
  await f.prompt();
  assert.deepEqual(f.events.filter((event) => event.type === "session.prompt_result").at(-1).result, { type: "turn", turnId: "zcode:background-turn:1" });

  // The prompt's turn must end with ZCode's, or Paseo would wait forever.
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-wakeup", payload: { resultType: "success" } });
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "completed"]);
});

test("a prompt after a stop adopts the ZCode turn that is still running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  // ZCode wakes the main agent behind the background turn, then the user
  // stops. The stop closes the provider-owned turn but the ZCode turn it
  // absorbed keeps running and will not emit another turn.started.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-wakeup" });
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);

  // The prompt is folded into that still-running turn, so it has to adopt it.
  await f.prompt();
  assert.deepEqual(f.events.filter((event) => event.type === "session.prompt_result").at(-1).result, { type: "turn", turnId: "turn-wakeup" });

  // Its end closes the prompt's Paseo turn instead of being swallowed with
  // the background turn that was already closed.
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-wakeup", payload: { resultType: "success" } });
  assert.ok(f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-wakeup" && event.state === "completed"));
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);
});

test("a task ZCode reports as not cancellable is left alone by a stop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await settleBehindFleet(t, f, {
    fleet: [RUNNING_FLEET[0], { ...RUNNING_FLEET[1], cancellable: false }],
  });
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  assert.deepEqual(f.calls("session/cancelBackgroundTask").map((params) => params.taskId), ["agent_alpha"]);
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);
});

test("a stop leaves work that outlives a normal turn out of sight until the next prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.session(sessionId, { backgroundJobs: [{ taskId: "exec-build", toolName: "Bash", taskKind: "bash", status: "running" }] });
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-1" });
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-1", payload: { resultType: "cancelled" } });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  // ZCode's stop only aborted the turn; the shell task outlives it.
  assert.deepEqual(backgroundTurnEvents(f), []);
  assert.deepEqual(f.calls("session/cancelBackgroundTask").map((params) => params.taskId), ["exec-build"]);
});

test("a message sent while a stop is still cancelling background work waits for the revision that leaves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);
  const revision = f.state(sessionId).revision;
  // ZCode takes a while over each cancellation, and each one changes the session.
  f.enforceRevision();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  f.beforeCancel(() => held);
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  assert.deepEqual(f.calls("session/cancelBackgroundTask").map((params) => params.taskId).sort(), ["agent_alpha", "agent_beta"]);
  const sent = f.calls("session/send").length;

  // The person writes right behind the stop. The grace has run out, so the
  // cancellation is under way: a send now would name the revision it replaces.
  const sending = f.prompt();
  await flush();
  assert.equal(f.calls("session/send").length, sent);

  release();
  await sending;
  assert.deepEqual(f.calls("session/send").slice(sent).map((params) => params.expectedRevision), [revision + 2]);
  assert.ok(!f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "canceled"]);
});

test("a second stop while the cancellation is under way is waited for as well", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);
  const revision = f.state(sessionId).revision;
  f.enforceRevision();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  f.beforeCancel(() => held);
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  // Stop is pressed again while ZCode is still cancelling.
  await f.connection.send({ type: "session.interrupt", requestId: "stop-again", sessionId: "paseo-session" });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  const sent = f.calls("session/send").length;

  const sending = f.prompt();
  await flush();
  assert.equal(f.calls("session/send").length, sent);

  release();
  await sending;
  assert.deepEqual(f.calls("session/send").slice(sent).map((params) => params.expectedRevision), [revision + 2]);
  // The second pass found nothing left running.
  assert.equal(f.calls("session/cancelBackgroundTask").length, 2);
});

test("a setting changed right behind a stop waits for that cancellation as well", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);
  const revision = f.state(sessionId).revision;
  f.enforceRevision();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  f.beforeCancel(() => held);
  await f.connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-session" });
  t.mock.timers.tick(subagentSyncTiming.stopGraceMs); await flush();
  const modes = f.calls("session/setMode").length;

  const changing = f.configure({ mode: "plan" });
  await flush();
  assert.equal(f.calls("session/setMode").length, modes);
  release();
  await changing;
  assert.deepEqual(f.calls("session/setMode").slice(modes).map((params) => params.expectedRevision), [revision + 2]);
  assert.ok(!f.events.some((event) => event.type === "request.failed"));
});

test("a failure behind the background turn fails it and keeps the error visible", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const sessionId = await settleBehindFleet(t, f);

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-wakeup" });
  f.sessionEvent({
    type: "turn.failed", sessionId, turnId: "turn-wakeup",
    payload: { error: { type: "provider", message: "ProviderBusinessError: [1305] overloaded" }, turnPhase: "model" },
  });
  const failed = backgroundTurnEvents(f).at(-1);
  assert.equal(failed.state, "failed");
  assert.match(failed.error.message, /1305/);
  // The fleet keeps running, but nothing may cover the failure with activity.
  t.mock.timers.tick(subagentSyncTiming.backgroundPollMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started", "failed"]);
});

test("without session.subsession, background tasks still keep the agent running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { subsessions: false });
  const sessionId = await settleBehindFleet(t, f, { fleet: [{ taskId: "exec-build", toolName: "Bash", taskKind: "bash", status: "running" }] });
  assert.deepEqual(backgroundTurnEvents(f).map((event) => event.state), ["started"]);
});

test("a turn that ends with no background work settles as before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-plain" });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-plain", payload: { resultType: "success" } });
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f), []);
  assert.deepEqual(f.events.filter((event) => event.type === "session.turn").map((event) => [event.turnId, event.state]), [
    ["turn-plain", "started"],
    ["turn-plain", "completed"],
  ]);
});

test("reopening a session mid-wait shows the fleet ZCode still has running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { initialBackgroundJobs: RUNNING_FLEET });
  await f.open({ model: BINGLM }, { version: 1, data: { zcodeSessionId: "sess_wait" } }, "replay");
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => [event.state, event.sessionId]), [["started", "paseo-session"]]);

  // The turn belonged to the closed Paseo session; the reopened one gets its own.
  await f.close();
  assert.ok(!backgroundTurnEvents(f).some((event) => event.state === "completed"));
  await f.open({ model: BINGLM }, { version: 1, data: { zcodeSessionId: "sess_wait" } }, "skip", "paseo-second");
  t.mock.timers.tick(subagentSyncTiming.settledMs); await flush();
  assert.deepEqual(backgroundTurnEvents(f).map((event) => [event.state, event.sessionId]), [
    ["started", "paseo-session"],
    ["started", "paseo-second"],
  ]);
});

test("an app-server exit fails the background turn instead of leaving it open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await settleBehindFleet(t, f);
  f.appServerExit();
  const last = backgroundTurnEvents(f).at(-1);
  assert.equal(last.state, "failed");
  assert.match(last.error.message, /app-server/);
});

test("history replay links Agent cards to subagent subsessions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "assistant", messageId: "ha-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{
          type: "tool", partId: "hp-1", callId: "agent-call-4", tool: "Agent",
          state: { status: "completed", input: { description: "历史调研", subagent_type: "Explore" }, output: "历史结论" },
        }],
      },
    ],
  });
  f.setSubagents("sess_history", {
    childSessionIds: ["sess_subagent_d"],
    running: [],
    ended: {
      total: 1,
      items: [{ childSessionId: "sess_subagent_d", toolCallId: "agent-call-4", subagentType: "Explore", title: "历史调研", status: "success" }],
    },
  });
  f.session("sess_subagent_d", { messages: [
    { info: { role: "assistant", messageId: "cd-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cd-1", text: "子会话结论" }] },
  ] });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "replay");
  t.mock.timers.tick(0); await flush();

  const parentCard = f.events.find((event) => event.type === "timeline.item" && event.item.id === "agent-call-4").item;
  assert.equal(parentCard.detail.childSessionId, "sess_subagent_d");
  assert.equal(parentCard.detail.log, "历史结论");
  const cardIndex = f.events.findIndex((event) => event.type === "timeline.item" && event.item.id === "agent-call-4");
  const openedIndex = f.events.findIndex((event) => event.type === "session.opened" && event.sessionId === "sess_subagent_d");
  assert.ok(openedIndex > cardIndex, "child subsession opens after the parent timeline rows");
  assert.ok(f.events.some((event) => event.type === "timeline.item" && event.sessionId === "sess_subagent_d" && event.item.text === "子会话结论"));
  const childTurn = f.events.find((event) => event.type === "session.turn" && event.sessionId === "sess_subagent_d");
  assert.equal(childTurn.state, "completed");
});

test("generic AskUserQuestion requests use Paseo's native question form", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.serverRequest("server-question-1", {
    sessionId,
    requestId: "ask-1",
    toolName: "AskUserQuestion",
    questions: [{
      header: "Confirm",
      question: "Proceed with the migration?",
      options: [{ label: "Yes", description: "Run it" }, { label: "No" }],
    }],
  }, "interaction/requestUserInput");

  const card = f.events.find((event) => event.type === "session.permission");
  assert.equal(card.request.kind, "question");
  assert.equal(card.request.name, "AskUserQuestion");
  assert.deepEqual(card.request.input, {
    questions: [{
      header: "Confirm",
      question: "Proceed with the migration?",
      options: [{ label: "Yes", description: "Run it" }, { label: "No" }],
      multiSelect: false,
      allowOther: true,
      allowEmpty: false,
    }],
  });
  assert.deepEqual(card.request.actions, []);
  assert.deepEqual(f.serverReplies, []);

  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-question-1",
    response: { behavior: "allow", updatedInput: { answers: { Confirm: "Yes" } } },
  });
  assert.deepEqual(f.serverReplies, [{
    id: "server-question-1",
    result: { action: "accept", content: { answers: { "Proceed with the migration?": "Yes" } } },
  }]);
});

test("declining a generic question resolves as declined", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.serverRequest("server-question-2", {
    sessionId,
    requestId: "ask-2",
    toolName: "AskUserQuestion",
    questions: [{ header: "Confirm", question: "Proceed?", options: [{ label: "Yes" }] }],
  }, "interaction/requestUserInput");

  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-question-2",
    response: { behavior: "deny" },
  });
  assert.deepEqual(f.serverReplies, [{ id: "server-question-2", result: { action: "decline" } }]);
});

test("an AskUserQuestion row keeps what was asked and, once answered, the answer", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const question = "哪台设备当出口节点？";
  const questions = [{
    header: "出口设备",
    question,
    multiSelect: false,
    options: [
      { label: "阿里云服务器当出口 (Recommended)", description: "最稳定" },
      { label: "Mac 当出口", description: "不花钱" },
      { label: "先不配" },
    ],
  }];
  const row = () => f.events.filter((event) => event.type === "timeline.item" && event.item.id === "call-ask").at(-1)?.item;
  const asked = `${question}\n- 阿里云服务器当出口 (Recommended)：最稳定\n- Mac 当出口：不花钱\n- 先不配`;

  // The call is published as soon as the model names it: the question is readable while the form is open.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-ask",
    payload: { kind: "tool_call", toolCallId: "call-ask", toolName: "AskUserQuestion", input: { questions } },
  });
  assert.deepEqual(row(), {
    type: "tool_call", id: "call-ask", callId: "call-ask", name: "AskUserQuestion", status: "running", error: null,
    detail: { type: "plain_text", label: "出口设备", text: asked },
  });

  f.serverRequest("server-ask-1", {
    sessionId, requestId: "ask-1", toolCallId: "call-ask", toolName: "AskUserQuestion", questions,
  }, "interaction/requestUserInput");
  await f.connection.send({
    type: "session.permission",
    sessionId: "paseo-session",
    permissionId: "server-ask-1",
    response: { behavior: "allow", updatedInput: { answers: { 出口设备: "Mac 当出口" } } },
  });
  assert.deepEqual(f.serverReplies, [{
    id: "server-ask-1",
    result: { action: "accept", content: { answers: { [question]: "Mac 当出口" } } },
  }]);

  // ZCode reports the call settled with a line for the model, which names neither the tool nor its input.
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: "turn-ask",
    payload: { kind: "result", toolCallId: "call-ask", result: { success: true, content: "User has answered your questions" } },
  });
  assert.deepEqual(row(), {
    type: "tool_call", id: "call-ask", callId: "call-ask", name: "AskUserQuestion", status: "completed", error: null,
    detail: { type: "plain_text", label: "出口设备", text: `${asked}\n回答：Mac 当出口` },
  });
});

test("a replayed AskUserQuestion row reads the answer from the line ZCode gave the model", () => {
  const question = "你想让哪台设备当出口节点？";
  const [row] = zcodeHistoryTimelineItems([{
    info: { role: "assistant", messageId: "msg_a1", semantics: { transcriptVisibility: "visible" } },
    // What the session store keeps: the call's input without the answers, and that line as its output.
    parts: [{
      type: "tool", tool: "AskUserQuestion", callId: "call-ask",
      state: {
        status: "completed",
        input: { questions: [{ header: "出口设备", multiSelect: false, question, options: [{ label: "阿里云服务器当出口 (Recommended)" }, { label: "两台都配" }] }] },
        output: `User has answered your questions: "${question}"="两台都配". You can now continue with the user's answers in mind.`,
      },
    }],
  }], "sess_x");
  assert.deepEqual(row.detail, {
    type: "plain_text", label: "出口设备",
    text: `${question}\n- 阿里云服务器当出口 (Recommended)\n- 两台都配\n回答：两台都配`,
  });
});

test("replayed answers are told apart by the questions they were asked", () => {
  const first = '要先做 "最小可用" 的那部分吗？';
  const [row] = zcodeHistoryTimelineItems([{
    info: { role: "assistant", messageId: "msg_a1", semantics: { transcriptVisibility: "visible" } },
    parts: [{
      type: "tool", tool: "AskUserQuestion", callId: "call-ask",
      state: {
        status: "completed",
        input: { questions: [{ header: "范围", question: first }, { header: "时机", question: "什么时候开始？" }, { header: "验收", question: "谁来验收？" }] },
        output: `The user answered some questions and skipped 1. Provided answers: "${first}"="最小可用, 现在就做", "什么时候开始？"="明天". Continue with the provided answers and use your best judgment for the unanswered questions; do not invent user preferences.`,
      },
    }],
  }], "sess_x");
  // Quotes in a question and a multi-select answer do not confuse the pairs; the skipped question gets no answer.
  assert.equal(row.detail.text, `${first}\n回答：最小可用, 现在就做\n\n什么时候开始？\n回答：明天\n\n谁来验收？`);
});

test("the command catalog exposes ZCode commands Paseo can execute", async (t) => {
  const f = await fixture(t, {
    slashCommands: [
      { name: "compact", description: "Compact the conversation", inputHint: "[instructions]", source: "builtin" },
      { name: "goal", description: "Show or set the goal", inputHint: "[objective]", source: "builtin" },
      { name: "fork", description: "Fork from a checkpoint", inputHint: "[latest|id]", source: "builtin" },
      { name: "workflow", description: "Design and launch a dynamic workflow", inputHint: "[task]", source: "builtin" },
      { name: "dwf", description: "List or resume dynamic workflow runs", source: "builtin" },
      { name: "help", description: "Show help", source: "builtin" },
      { name: "review", description: "Review the diff", source: "custom" },
    ],
  });
  await f.open({ model: BINGLM });
  assert.deepEqual(
    f.commandList().map((command) => command.name),
    ["compact", "goal", "fork", "workflow", "dwf", "review", "tasks", "stop-task", "usage"],
    "supported builtins and custom commands stay; UI-only builtins are filtered",
  );
  assert.equal(f.commandList().find((command) => command.name === "compact").argumentHint, "[instructions]");
});

test("slash commands execute through ZCode and settle Paseo prompts", async (t) => {
  const f = await fixture(t, {
    initialBackgroundJobs: [{ taskId: "task-1", status: "running", toolName: "Bash", command: "npm test" }],
  });
  await f.open({ model: BINGLM });
  const zcodeSessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  await f.command("compact", "focus on tests");
  assert.equal(f.calls("session/compact").at(-1).sessionId, zcodeSessionId);
  assert.equal(f.calls("session/compact").at(-1).instructions, "focus on tests");
  assert.equal(f.compactionItems().at(-1).item.trigger, "manual");
  assert.equal(f.compactionItems().at(-1).item.status, "loading");
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === "command-message" && event.result.type === "completed"));

  await f.command("goal", "Ship the migration");
  const goalCall = f.calls("session/goal").at(-1);
  assert.equal(goalCall.sessionId, zcodeSessionId);
  assert.equal(goalCall.action, "set");
  assert.equal(goalCall.objective, "Ship the migration");
  const goal = f.goalItems().at(-1).item;
  assert.equal(goal.status, "running");
  assert.match(goal.detail.text, /Ship the migration/);

  await f.command("tasks");
  assert.match(f.notifications().at(-1).item.message, /task-1/);
  await f.command("stop-task", "task-1");
  assert.deepEqual(f.calls("session/cancelBackgroundTask").at(-1), {
    sessionId: zcodeSessionId,
    taskId: "task-1",
  });
  assert.match(f.notifications().at(-1).item.message, /task-1/);

  await f.command("usage");
  assert.match(f.notifications().at(-1).item.message, /total: 1234/);
  await f.command("fork", "latest");
  assert.deepEqual(f.calls("session/fork").at(-1).target, { kind: "latestCheckpoint" });
  assert.match(f.notifications().at(-1).item.message, /forked-session/);

  await f.command("review", "src/app.ts");
  assert.equal(f.calls("session/send").at(-1).content, "/review src/app.ts");
});

test("goal state and context usage surface on open and update", async (t) => {
  const f = await fixture(t, {
    initialTarget: {
      targetID: "goal-1",
      objective: "Ship the migration",
      status: "active",
      tokensUsed: 10,
      tokenBudget: 100,
      timeUsedSeconds: 5,
    },
    initialContextUsed: 1234,
  });
  await f.open({ model: BINGLM });
  const goal = f.goalItems().at(-1).item;
  assert.equal(goal.status, "running");
  assert.equal(goal.detail.label, "Goal · active");
  assert.match(goal.detail.text, /Tokens: 10 \/ 100/);
  const usage = f.events.filter((event) => event.type === "session.usage").at(-1);
  assert.equal(usage.usage.contextWindowUsedTokens, 1234);
  assert.equal(usage.usage.contextWindowMaxTokens, 500_000);

  await f.command("goal", "pause");
  assert.equal(f.goalItems().at(-1).item.detail.label, "Goal · paused");
  await f.command("goal", "clear");
  assert.equal(f.goalItems().at(-1).item.status, "completed");
  assert.match(f.goalItems().at(-1).item.detail.text, /目标已清除/);
});

test("turn.completed reports decode speed from model stream timing", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-speed", timestamp: 900 });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-speed", timestamp: 1_000,
    payload: { kind: "start", assistantMessageId: "assistant-1" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-speed", timestamp: 1_100,
    payload: { kind: "reasoning_start", assistantMessageId: "assistant-1" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-speed", timestamp: 1_200,
    payload: { kind: "reasoning_delta", assistantMessageId: "assistant-1", delta: "thinking" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-speed", timestamp: 2_100,
    payload: { kind: "reasoning_delta", assistantMessageId: "assistant-1", delta: "more" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-speed", timestamp: 2_100,
    payload: { kind: "finish", assistantMessageId: "assistant-1" },
  });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-speed", timestamp: 2_200,
    payload: {
      response: "done",
      resultType: "success",
      usage: { inputTokens: 1200, outputTokens: 100, cacheReadTokens: 45000, cacheWriteTokens: 0 },
    },
  });

  const notice = f.notifications().find((event) => event.item.id.includes(":usage:"));
  assert.ok(notice, "a usage notice was emitted");
  assert.match(notice.item.message, /Token 用量：输入 1\.2k · 缓存读 45k · 输出 100 · 速度 100 tok\/s/);
  assert.equal(f.events.filter((event) => event.type === "session.usage").at(-1).usage.outputTokens, 100);
});

test("decode speed aggregates every model request and skips tool-only requests", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  // Two content requests: 500ms + 1000ms of decode time.
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_000, payload: { kind: "start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_100, payload: { kind: "text_start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_600, payload: { kind: "text_delta", delta: "tail" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_600, payload: { kind: "finish" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_700, payload: { kind: "start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 1_800, payload: { kind: "reasoning_start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 2_800, payload: { kind: "reasoning_delta", delta: "tail" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-multi", timestamp: 2_800, payload: { kind: "finish" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-multi", timestamp: 2_900,
    payload: { response: "done", resultType: "success", usage: { outputTokens: 150 } },
  });
  assert.match(f.notifications().at(-1).item.message, /速度 100 tok\/s/);

  // A tool-only request has no content boundary, so its row carries no decode
  // span; the wall span (start frame → commit) still reports throughput.
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-only", timestamp: 3_000, payload: { kind: "start" } });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-tool-only", timestamp: 3_100,
    payload: { kind: "tool_call", toolCallId: "tool-1", toolName: "bash", input: {} },
  });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-only", timestamp: 3_800, payload: { kind: "finish" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-tool-only", timestamp: 3_900,
    payload: { response: "done", resultType: "success", usage: { outputTokens: 38 } },
  });
  const toolOnly = f.notifications().find((event) => event.item.id.includes(":usage:turn-tool-only"));
  assert.ok(toolOnly, "a tool-only turn still reports its token row");
  assert.match(toolOnly.item.message, /输出 38 · 速度 42 tok\/s/);

  // Under ten tokens per second keeps one decimal, like the dsh provider.
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-slow", timestamp: 4_000, payload: { kind: "start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-slow", timestamp: 4_100, payload: { kind: "text_start" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-slow", timestamp: 8_100, payload: { kind: "text_delta", delta: "tail" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-slow", timestamp: 8_100, payload: { kind: "finish" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-slow", timestamp: 8_200,
    payload: { response: "done", resultType: "success", usage: { outputTokens: 38 } },
  });
  assert.match(f.notifications().at(-1).item.message, /速度 9\.5 tok\/s/);

  // A resumed stream may omit the start marker; the first delta still opens
  // the decode window.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-delta-only", timestamp: 9_000,
    payload: { kind: "text_delta", delta: "x" },
  });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-delta-only", timestamp: 10_000, payload: { kind: "text_delta", delta: "y" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-delta-only", timestamp: 10_000, payload: { kind: "finish" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-delta-only", timestamp: 10_100,
    payload: { response: "done", resultType: "success", usage: { outputTokens: 10 } },
  });
  assert.match(f.notifications().at(-1).item.message, /速度 10 tok\/s/);
});

test("model completions stream one usage row per request", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-live", timestamp: 900 });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-live", timestamp: 1_000,
    payload: { kind: "text_delta", delta: "one" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-live", timestamp: 2_000,
    payload: { kind: "text_delta", delta: "tail" },
  });
  // A main-turn model request commits mid-turn; the app-server projects it as
  // session.updated with the request's usage snapshot.
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-live", timestamp: 2_000,
    payload: {
      querySource: "main_turn",
      content: "step one",
      contextWindow: 400_000,
      usage: { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 10 },
    },
  });

  let rows = f.notifications();
  assert.equal(rows.length, 1, "the first row lands while the turn is still running");
  assert.equal(rows[0].item.id, "zcode:paseo-session:usage:turn-live:1");
  assert.match(rows[0].item.message, /Token 用量：输入 1k · 缓存读 800 · 缓存写 10 · 输出 50 · 速度 50 tok\/s/);
  const firstMeter = f.events.filter((event) => event.type === "session.usage").at(-1);
  assert.equal(firstMeter.usage.contextWindowUsedTokens, 1_050);
  assert.equal(firstMeter.usage.contextWindowMaxTokens, 400_000);

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-live", timestamp: 3_000,
    payload: { kind: "reasoning_delta", delta: "two" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-live", timestamp: 4_500,
    payload: { kind: "reasoning_delta", delta: "tail" },
  });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-live", timestamp: 4_500,
    payload: { querySource: "main_turn", usage: { inputTokens: 1_200, outputTokens: 100 } },
  });

  rows = f.notifications();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].item.id, "zcode:paseo-session:usage:turn-live:2");
  assert.match(rows[1].item.message, /Token 用量：输入 1\.2k · 输出 100 · 速度 67 tok\/s/);

  // Compact, title and subagent requests, plus all-zero hydration snapshots,
  // never become turn steps.
  for (const [index, payload] of [
    { querySource: "compact", usage: { inputTokens: 9_000, outputTokens: 400 } },
    { querySource: "subagent", usage: { inputTokens: 8_000, outputTokens: 300 } },
    { querySource: "main_turn", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } },
  ].entries()) {
    f.sessionEvent({
      type: "session.updated", sessionId, turnId: "turn-live", timestamp: 5_000 + index,
      payload,
    });
  }
  assert.equal(f.notifications().length, 2);

  // Per-step rows already cover the turn; settling must not append a total.
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-live", timestamp: 6_000,
    payload: {
      response: "done",
      resultType: "success",
      usage: { inputTokens: 2_200, outputTokens: 150, cacheReadTokens: 800 },
    },
  });
  assert.equal(f.notifications().length, 2);
  assert.ok(f.events.some((event) => event.type === "session.turn"
    && event.turnId === "turn-live" && event.state === "completed"));
});

test("a re-broadcast final usage snapshot does not duplicate the row", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-dup", timestamp: 1_000 });
  // Step one commits: the app-server projects its ModelComplete with usage.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-dup", timestamp: 1_100,
    payload: { kind: "text_delta", delta: "one" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-dup", timestamp: 2_000,
    payload: { kind: "text_delta", delta: "tail" },
  });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-dup", timestamp: 2_000,
    payload: { querySource: "main_turn", usage: { inputTokens: 50_900, outputTokens: 125, cacheReadTokens: 49_300 } },
  });
  // Step two commits with different numbers, but the app-server batched the
  // whole response into one burst frame: the content span is a forwarding
  // artifact, so the row falls back to the request's wall span — anchored at
  // step one's commit (2_000) — and reports honest throughput.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-dup", timestamp: 3_000,
    payload: { kind: "text_delta", delta: "two" },
  });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-dup", timestamp: 3_001,
    payload: { querySource: "main_turn", usage: { inputTokens: 52_200, outputTokens: 58, cacheReadTokens: 50_800 } },
  });

  let rows = f.notifications();
  assert.equal(rows.length, 2);
  assert.match(rows[1].item.message, /Token 用量：输入 52\.2k · 缓存读 50\.8k · 输出 58 · 速度 58 tok\/s$/);

  // The app-server re-broadcasts the final request's snapshot when the turn
  // settles: same numbers, no streaming in between. It must not become a row.
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-dup", timestamp: 4_000,
    payload: { querySource: "main_turn", usage: { inputTokens: 52_200, outputTokens: 58, cacheReadTokens: 50_800 } },
  });
  assert.equal(f.notifications().length, 2, "the re-broadcast snapshot is dropped");
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-dup", timestamp: 4_100,
    payload: { response: "done", resultType: "success", usage: { inputTokens: 52_200, outputTokens: 58, cacheReadTokens: 50_800 } },
  });
  assert.equal(f.notifications().length, 2, "settling still does not append a total");
});

test("batched frame bursts and idle tails do not distort decode speed", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  // The app-server batched a whole 694-token response, generated over ~7s,
  // into frames spread over 5ms: the content span is a forwarding artifact,
  // so the row falls back to the request's wall span and reports ~96 tok/s.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-burst", timestamp: 900 });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-burst", timestamp: 8_000, payload: { kind: "text_delta", delta: "one" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-burst", timestamp: 8_005, payload: { kind: "text_delta", delta: "two" } });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-burst", timestamp: 8_100,
    payload: { querySource: "main_turn", usage: { inputTokens: 123_000, outputTokens: 694, cacheReadTokens: 122_000 } },
  });
  let row = f.notifications().at(-1);
  assert.match(row.item.message, /输出 694 · 速度 96 tok\/s$/);

  // If even the wall span is implausibly short for the token count, both
  // figures are rejected and the row keeps the counts without a speed.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-implausible", timestamp: 9_000 });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-implausible", timestamp: 9_500, payload: { kind: "text_delta", delta: "one" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-implausible", timestamp: 9_505, payload: { kind: "text_delta", delta: "two" } });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-implausible", timestamp: 9_600,
    payload: { querySource: "main_turn", usage: { inputTokens: 123_000, outputTokens: 694, cacheReadTokens: 122_000 } },
  });
  row = f.notifications().at(-1);
  assert.match(row.item.message, /输出 694$/);

  // The idle tail between the last content frame and the usage event stays
  // outside the window: 40 tokens over a 500ms content span is 80 tok/s, not
  // the 20 tok/s the old first-frame → commit span would report.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-tail", timestamp: 11_900 });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tail", timestamp: 12_000, payload: { kind: "text_delta", delta: "a" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tail", timestamp: 12_500, payload: { kind: "text_delta", delta: "b" } });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-tail", timestamp: 13_500,
    payload: { querySource: "main_turn", usage: { inputTokens: 3_000, outputTokens: 40 } },
  });
  row = f.notifications().at(-1);
  assert.match(row.item.message, /速度 80 tok\/s$/);

  // The plausibility bound itself stays generous: 1000 tok/s survives.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-bound", timestamp: 13_900 });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-bound", timestamp: 14_000, payload: { kind: "text_delta", delta: "a" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-bound", timestamp: 15_000, payload: { kind: "text_delta", delta: "b" } });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-bound", timestamp: 15_100,
    payload: { querySource: "main_turn", usage: { inputTokens: 2_000, outputTokens: 1000 } },
  });
  row = f.notifications().at(-1);
  assert.match(row.item.message, /速度 1000 tok\/s$/);
});

test("identical usage numbers with fresh streaming still become a row", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-same", timestamp: 1_000 });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-same", timestamp: 2_000,
    payload: { querySource: "main_turn", usage: { inputTokens: 1_000, outputTokens: 50 } },
  });
  assert.equal(f.notifications().length, 1);

  // Two real requests may legitimately report the same numbers; the streaming
  // in between marks the second snapshot as a new request, not a replay.
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-same", timestamp: 3_000,
    payload: { kind: "text_delta", delta: "again" },
  });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-same", timestamp: 4_000,
    payload: { querySource: "main_turn", usage: { inputTokens: 1_000, outputTokens: 50 } },
  });
  const rows = f.notifications();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].item.id, "zcode:paseo-session:usage:turn-same:2");
});

test("replayed sessions leave usage notices to the live timeline", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "user", messageId: "user-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p1", text: "First" }],
      },
      {
        info: { role: "assistant", messageId: "assistant-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p2", text: "Answer 1" }],
      },
      {
        info: { role: "user", messageId: "user-2", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p3", text: "Second" }],
      },
      {
        info: { role: "assistant", messageId: "assistant-2", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p4", text: "Answer 2" }],
      },
    ],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "replay");
  await flush();

  const rows = f.events.filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.deepEqual(rows.map((item) => `${item.type}:${item.id}`), [
    "user_message:user-1",
    "assistant_message:assistant-1:text:0",
    "user_message:user-2",
    "assistant_message:assistant-2:text:0",
  ]);
  // Paseo records live notifications durably; replaying them on every reopen
  // would append duplicates because the projection drops notification ids.
  assert.equal(f.notifications().length, 0);
  // Session totals still reach the client as one usage event.
  const totals = f.events.filter((event) => event.type === "session.usage").at(-1);
  assert.equal(totals.usage.inputTokens, 1_000);
  assert.equal(totals.usage.cachedInputTokens, 50);
  assert.equal(totals.usage.contextWindowMaxTokens, 500_000);
});

test("replayed sessions surface session totals without a notice", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "user", messageId: "user-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p1", text: "Only" }],
      },
      {
        info: { role: "assistant", messageId: "assistant-1", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "p2", text: "Answer" }],
      },
    ],
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_totals" } }, "replay");
  await flush();

  assert.equal(f.calls("session/usage").length, 1);
  assert.equal(f.notifications().length, 0);
  const totals = f.events.filter((event) => event.type === "session.usage").at(-1);
  assert.equal(totals.usage.inputTokens, 1_000);
  assert.equal(totals.usage.outputTokens, 234);
});

test("delta-only streams close the decode window at turn completion and tool calls", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;

  // The app-server forwards content as delta frames only: no start/finish.
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-deltas", timestamp: 1_000, payload: { kind: "text_delta", delta: "S" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-deltas", timestamp: 1_100, payload: { kind: "reasoning_delta", delta: "R" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-deltas", timestamp: 2_000, payload: { kind: "reasoning_delta", delta: "tail" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-deltas", timestamp: 2_000,
    payload: { response: "SPEED_OK", resultType: "success", usage: { outputTokens: 5 } },
  });
  assert.match(f.notifications().at(-1).item.message, /输出 5 · 速度 5 tok\/s/);
  const noticeIndex = f.events.findIndex((event) => event.type === "timeline.item" && event.item.id.includes(":usage:turn-deltas"));
  const settledIndex = f.events.findIndex((event) => event.type === "session.turn" && event.turnId === "turn-deltas" && event.state === "completed");
  assert.ok(noticeIndex >= 0 && settledIndex >= 0 && noticeIndex < settledIndex,
    "the usage row lands before the turn terminal event");

  // A tool call closes the current model segment; the next delta reopens it.
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-split", timestamp: 3_000, payload: { kind: "text_delta", delta: "a" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-split", timestamp: 3_500, payload: { kind: "text_delta", delta: "tail" } });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-tool-split", timestamp: 3_600,
    payload: { kind: "tool_call", toolCallId: "tool-1", toolName: "bash", input: {} },
  });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-split", timestamp: 4_500, payload: { kind: "text_delta", delta: "b" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn-tool-split", timestamp: 5_000, payload: { kind: "text_delta", delta: "tail" } });
  f.sessionEvent({
    type: "turn.completed", sessionId, turnId: "turn-tool-split", timestamp: 5_000,
    payload: { response: "done", resultType: "success", usage: { outputTokens: 10 } },
  });
  assert.match(f.notifications().at(-1).item.message, /速度 10 tok\/s/);
});

test("reasoning streams to the timeline while the model is still thinking", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const reasoning = () => f.events.filter((event) => event.type === "timeline.item" && event.item.type === "reasoning");

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-thought", timestamp: 1_000 });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-thought", timestamp: 1_100,
    payload: { kind: "start", assistantMessageId: "assistant-thought" },
  });
  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-thought", timestamp: 1_200,
    payload: { kind: "reasoning_delta", assistantMessageId: "assistant-thought", delta: "先查" },
  });
  assert.deepEqual(reasoning().map((event) => event.item.text), ["先查"], "the first thought lands without waiting for the request");
  const id = reasoning()[0].item.id;

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-thought", timestamp: 1_300,
    payload: { kind: "reasoning_delta", assistantMessageId: "assistant-thought", delta: "一下" },
  });
  assert.equal(reasoning().length, 1, "deltas within the interval stay together");

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-thought", timestamp: 1_700,
    payload: { kind: "reasoning_delta", assistantMessageId: "assistant-thought", delta: "规则" },
  });
  assert.deepEqual(reasoning().map((event) => event.item.text), ["先查", "先查一下规则"], "a later snapshot carries the whole thought so far");
  assert.ok(reasoning().every((event) => event.item.id === id), "snapshots stay on one timeline row");

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-thought", timestamp: 1_800,
    payload: { kind: "tool_call", toolCallId: "tool-1", toolName: "Read", input: {} },
  });
  assert.equal(reasoning().length, 2, "the committed thought is not sent a second time");
});

test("compaction state updates render loading and completed rows", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const before = f.state().revision ?? 0;
  f.notify({}, before + 1, "compact_started");
  assert.equal(f.compactionItems().at(-1).item.status, "loading");
  f.notify({}, before + 2, "session_compacted");
  assert.equal(f.compactionItems().at(-1).item.status, "completed");
});

/**
 * A compaction change as ZCode 0.18 projects it onto `session.updated`, with
 * the fields left out that no reader needs. Recorded from the app-server.
 */
const compactionEvent = (sessionId, status, fields = {}) => ({
  type: "session.updated", sessionId, turnId: "turn-compaction", timestamp: 1_000,
  payload: {
    operationId: "cmp_9e71061a-4fb5-4ef9-9f32-e7f21b7d901d",
    messageId: "msg_my19d5cx_ca8034a6",
    partId: "part_my19d5cx_5941a9c2",
    status,
    trigger: "auto",
    phase: "mid_turn",
    compactReason: "context_limit",
    display: "separator",
    preCompactTokenCount: 573961,
    startedAt: 1798091048533,
    ...fields,
  },
});
const compactionStates = (f) => f.compactionItems().map(({ item }) => [item.status, item.trigger]);

test("an automatic compaction opens one loading row that its end closes", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent(compactionEvent(sessionId, "started"));
  assert.deepEqual(compactionStates(f), [["loading", "auto"]]);
  // An automatic compaction repeats `started` as `retrying` on each retry.
  // Paseo only closes the newest loading row, so a second one would spin forever.
  f.sessionEvent(compactionEvent(sessionId, "retrying", { attempt: 2, maxAttempts: 3 }));
  assert.deepEqual(compactionStates(f), [["loading", "auto"]]);
  f.sessionEvent(compactionEvent(sessionId, "completed", {
    replace: true,
    boundaryId: "compact_07b12daa-d547-4b4b-96d1-ed6a2af47a43",
    postCompactTokenCount: 456930,
    truePostCompactTokenCount: 37805,
    endedAt: 1798091187326,
  }));
  const items = f.compactionItems();
  assert.deepEqual(compactionStates(f), [["loading", "auto"], ["completed", "auto"]]);
  assert.equal(items[1].item.id, items[0].item.id, "the end settles the row the start opened");
  assert.equal(items[1].item.preTokens, 573961);
  assert.equal(f.notifications().length, 0, "a finished compaction is not an error");
});

test("a manual /compact shares one marker between the request and its events", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const manual = (status, fields) => compactionEvent(sessionId, status, {
    trigger: "manual",
    phase: "standalone_turn",
    compactReason: "user_requested",
    preCompactTokenCount: 6968,
    ...fields,
  });
  // The app-server announces the request while it is still being answered,
  // then the timeline event, then the request returns.
  f.notify({}, f.state().revision + 1, "compact_started");
  f.sessionEvent(manual("started"));
  await f.command("compact");
  assert.deepEqual(compactionStates(f), [["loading", "manual"]]);
  f.sessionEvent(manual("completed", { replace: true, postCompactTokenCount: 23885, endedAt: 1798098436619 }));
  f.notify({}, f.state().revision + 1, "session_compacted");
  const items = f.compactionItems();
  assert.deepEqual(compactionStates(f), [["loading", "manual"], ["completed", "manual"]]);
  assert.equal(items[1].item.preTokens, 6968);
  assert.equal(f.notifications().filter(({ item }) => item.message === "已开始压缩会话").length, 1);
});

test("a failed automatic compaction closes its marker with the reason", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent(compactionEvent(sessionId, "started"));
  f.sessionEvent(compactionEvent(sessionId, "failed", { reason: "provider overflow", endedAt: 1798091187326 }));
  assert.deepEqual(compactionStates(f), [["loading", "auto"], ["completed", "auto"]]);
  assert.equal(f.notifications().at(-1).item.message, "上下文压缩失败：provider overflow");
  assert.equal(f.notifications().at(-1).item.level, "warning");
  // The request's own failure report follows the event; the marker is already closed.
  f.notify({}, f.state().revision + 1, "session_compact_failed");
  assert.equal(f.compactionItems().length, 2);
  assert.equal(f.notifications().length, 1);
});

test("a compaction that ended before its start was seen leaves a completed row, a skipped one nothing", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  // The session was opened mid-compaction (or the start was replayed over).
  f.sessionEvent(compactionEvent(sessionId, "completed", { replace: true, endedAt: 1798091187326 }));
  assert.deepEqual(compactionStates(f), [["completed", "auto"]]);
  assert.equal(f.compactionItems()[0].item.preTokens, 573961);
  f.sessionEvent(compactionEvent(sessionId, "skipped", { operationId: "cmp_other", replace: true, endedAt: 1798091190000 }));
  assert.equal(f.compactionItems().length, 1, "nothing was compacted, so nothing is reported");
  // A `session.updated` that merely carries an operation and a status is not a compaction.
  f.sessionEvent({ type: "session.updated", sessionId, payload: { taskId: "task-1", operationId: "op-1", status: "running" } });
  assert.equal(f.compactionItems().length, 1);
});

test("a compaction summary is not shown as the assistant's reply", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
  const replies = () => f.events
    .filter((event) => event.type === "timeline.item" && event.item.type === "assistant_message")
    .map((event) => event.item.text);
  // Mid-turn, as the app-server projects an automatic compaction: the timeline
  // events, and around them the summary committed like any model step.
  f.sessionEvent(compactionEvent(sessionId, "started"));
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-compaction", timestamp: 2_000,
    payload: {
      content: "Summary:\n1. Primary Request and Intent:\n   - The user asked for ok.",
      stopReason: "stop",
      usage: { inputTokens: 22_669, outputTokens: 975, cacheReadTokens: 8_512, cacheWriteTokens: 0 },
      querySource: "compact",
      toolCallCount: 0,
    },
  });
  f.sessionEvent(compactionEvent(sessionId, "completed", { replace: true }));
  assert.deepEqual(replies(), [], "the summary is written for the next context, not for the user");
  assert.deepEqual(compactionStates(f), [["loading", "auto"], ["completed", "auto"]]);
  // The step that follows the compaction is the reply. An app-server that
  // names no source is an older one, whose steps are all the main turn's.
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-compaction", timestamp: 3_000,
    payload: { content: "done", querySource: "main_turn", usage: { inputTokens: 900, outputTokens: 20 } },
  });
  f.sessionEvent({
    type: "session.updated", sessionId, turnId: "turn-compaction", timestamp: 4_000,
    payload: { content: " too", usage: { inputTokens: 900, outputTokens: 20 } },
  });
  assert.deepEqual(replies(), ["done", " too"]);
});

test("forked ZCode sessions appear in the import list", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  f.session("forked-session", {
    sessionKind: "fork",
    mode: "build",
    runtimeMode: "build",
    model: structuredClone(defaultSelection),
    revision: 0,
    eventSeq: 0,
  });
  f.session("side-chat", {
    sessionKind: "selection_side_chat",
    mode: "build",
    runtimeMode: "build",
    model: structuredClone(defaultSelection),
    revision: 0,
    eventSeq: 0,
  });
  await f.listSessions();
  const sessions = f.events.filter((event) => event.type === "sessions").at(-1).sessions;
  const ids = sessions.map((session) => session.persistence.data.zcodeSessionId);
  assert.ok(ids.includes("forked-session"), "forked sessions are importable");
  assert.ok(!ids.includes("side-chat"), "auxiliary side chats stay out of the picker");
});

test("history replay surfaces compaction, fork and goal-verification markers", async (t) => {
  const f = await fixture(t, {
    historyMessages: [{
      info: { role: "assistant", messageId: "history-marker-1", semantics: { transcriptVisibility: "visible" } },
      parts: [
        { type: "compaction", partId: "compact-part-1", auto: true },
        {
          type: "timeline", partId: "compact-part-2", timelineType: "context_compaction",
          status: "completed", trigger: "manual", preCompactTokenCount: 12345,
        },
        {
          type: "timeline", partId: "verify-part-1", timelineType: "goal_verification",
          verification: { passed: false, reason: "tests fail" },
        },
        {
          type: "timeline", partId: "fork-part-1", timelineType: "session_fork",
          targetCheckpointId: "checkpoint-9",
        },
        { type: "text", partId: "text-part-1", text: "done" },
      ],
    }],
  });
  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history_markers" } }, "replay");

  const items = f.events
    .filter((event) => event.type === "timeline.item" && event.sessionId === "paseo-session")
    .map((event) => event.item);
  const compactions = items.filter((item) => item.type === "compaction");
  assert.equal(compactions.length, 2);
  assert.equal(compactions[0].trigger, "auto");
  assert.equal(compactions[1].trigger, "manual");
  assert.equal(compactions[1].preTokens, 12345);
  const notifications = items.filter((item) => item.type === "notification");
  assert.ok(notifications.some((item) => /not satisfied/.test(item.message)));
  assert.ok(notifications.some((item) => /checkpoint-9/.test(item.message)));
  assert.ok(items.some((item) => item.type === "assistant_message" && item.text === "done"));
});

test("history replay shows one row per compaction although ZCode persists each twice", async (t) => {
  // What session/read returns for one compaction, as ZCode 0.18 answers it:
  // the operation's message carries a `timeline` part and a `compaction` part
  // for the same operation, and names the operation only inside `metadata`.
  const operationId = "cmp_e6903dcf-1305-4e2e-8d7c-e9c1718a9f6e";
  const boundaryId = "compact_07b12daa-d547-4b4b-96d1-ed6a2af47a43";
  const f = await fixture(t, {
    historyMessages: [
      {
        info: { role: "user", messageId: "history-ask", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "ask-text", text: "please continue" }],
      },
      {
        info: {
          role: "assistant", messageId: "history-compaction",
          semantics: { origin: "system", kind: "timeline_event", transcriptVisibility: "visible" },
        },
        parts: [
          {
            type: "timeline", partId: "part-operation_timeline", timelineType: "context_compaction",
            display: "separator", status: "completed", operationId, trigger: "auto", phase: "mid_turn",
            compactReason: "context_limit", boundaryId, preCompactTokenCount: 573961,
            postCompactTokenCount: 456930, attempt: 1, maxAttempts: 3,
          },
          {
            type: "compaction", partId: "part-operation", auto: true,
            metadata: {
              operationId, boundaryId, trigger: "auto", phase: "mid_turn", compactReason: "context_limit",
              timelineStatus: "completed", replace: true, preCompactTokenCount: 573961,
              postCompactTokenCount: 456930, startedAt: 1798091048533, endedAt: 1798091187326,
            },
          },
        ],
      },
      {
        // The checkpoint the summary became is kept out of the transcript.
        info: {
          role: "user", messageId: "history-checkpoint",
          semantics: { origin: "agent_runtime", kind: "compact_summary", transcriptVisibility: "hidden" },
        },
        parts: [{
          type: "compaction", partId: "part-checkpoint", auto: true,
          metadata: { operationId, trigger: "auto", phase: "mid_turn", compactReason: "context_limit" },
        }],
      },
      {
        info: { role: "assistant", messageId: "history-after", semantics: { transcriptVisibility: "visible" } },
        parts: [{ type: "text", partId: "after-text", text: "continuing" }],
      },
    ],
  });
  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history_compaction" } }, "replay");

  const items = f.events
    .filter((event) => event.type === "timeline.item" && event.sessionId === "paseo-session")
    .map((event) => event.item);
  assert.deepEqual(items.map((item) => item.type), ["user_message", "compaction", "assistant_message"]);
  const [compaction] = items.filter((item) => item.type === "compaction");
  assert.equal(compaction.trigger, "auto");
  assert.equal(compaction.preTokens, 573961, "the part that knows the token count is the one kept");
});

test("replay keeps one row per compaction however its parts are ordered or repeated", () => {
  const visible = (role, messageId, parts) => ({
    info: { role, messageId, semantics: { transcriptVisibility: "visible" } },
    parts,
  });
  const timelinePart = {
    type: "timeline", timelineType: "context_compaction", status: "completed",
    operationId: "cmp_1", boundaryId: "compact_1", trigger: "manual", preCompactTokenCount: 6968,
  };
  // ZCode's session store keeps the same ids on the part itself.
  const operationPart = { type: "compaction", auto: false, operationId: "cmp_1", boundaryId: "compact_1" };
  // A checkpoint message an older app-server left visible names the boundary only.
  const checkpointPart = { type: "compaction", auto: false, compactBoundary: { boundaryId: "compact_1" } };

  const items = zcodeHistoryTimelineItems([
    visible("assistant", "m-checkpoint", [checkpointPart]),
    visible("assistant", "m-operation", [operationPart, timelinePart]),
    // A compaction the transcript only kept the plain part of is still shown.
    visible("assistant", "m-older", [{ type: "compaction", auto: true, partId: "older-part" }]),
  ], "paseo-session");
  const compactions = items.filter((item) => item.type === "compaction");
  assert.deepEqual(compactions.map((item) => [item.trigger, item.preTokens ?? null, item.id]), [
    ["manual", 6968, "m-operation:part:1"],
    ["auto", null, "older-part"],
  ]);
});

test("app-server exit clears stale turns so next prompt starts a fresh turn", async (t) => {
  const f = await fixture(t);
  await f.open();
  const sessionId = f.events.find((e) => e.type === "session.persistence").persistence.data.zcodeSessionId;
  await f.connection.send({
    type: "session.prompt",
    sessionId: "paseo-session",
    requestId: "req-prompt-1",
    prompt: {
      clientMessageId: "msg-1",
      input: { type: "message", content: [{ type: "text", text: "first" }] },
    },
  });
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-old" });
  await flush();

  f.appServerExit();
  await flush();

  assert.ok(f.events.some((e) => e.type === "session.turn" && e.turnId === "turn-old" && e.state === "failed"));
  assert.ok(f.events.some((e) => e.type === "session.runtime_failed"));

  // Reopen the session after the crash and send a new prompt.
  await f.open({}, { version: 1, data: { zcodeSessionId: sessionId } }, "skip");
  const beforeSecondPrompt = f.events.length;
  await f.connection.send({
    type: "session.prompt",
    sessionId: "paseo-session",
    requestId: "req-prompt-2",
    prompt: {
      clientMessageId: "msg-2",
      input: { type: "message", content: [{ type: "text", text: "second" }] },
    },
  });
  await flush();

  // The second prompt must NOT be bound to the dead "turn-old".
  const afterSecondPrompt = f.events.slice(beforeSecondPrompt);
  assert.equal(
    afterSecondPrompt.some((e) => e.type === "session.prompt_result" && e.result?.turnId === "turn-old"),
    false,
  );

  // When the new app-server starts a new turn, msg-2 binds to it cleanly.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-new" });
  await flush();
  assert.ok(
    f.events.slice(beforeSecondPrompt).some(
      (e) => e.type === "session.prompt_result" && e.result?.turnId === "turn-new" && e.clientMessageId === "msg-2",
    ),
  );
});

test("turn.failed preserves streamed reasoning and assistant text in timeline", async (t) => {
  const f = await fixture(t);
  await f.open();
  const sessionId = f.events.find((e) => e.type === "session.persistence").persistence.data.zcodeSessionId;
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-fail-1" });
  f.sessionEvent({
    type: "model.streaming",
    sessionId,
    turnId: "turn-fail-1",
    payload: { kind: "reasoning_delta", delta: "partial thought" },
  });
  f.sessionEvent({
    type: "model.streaming",
    sessionId,
    turnId: "turn-fail-1",
    payload: { kind: "text_delta", delta: "partial answer" },
  });
  f.sessionEvent({
    type: "turn.failed",
    sessionId,
    turnId: "turn-fail-1",
    payload: { message: "upstream timeout" },
  });
  await flush();

  const items = f.events
    .filter((e) => e.type === "timeline.item" && e.sessionId === "paseo-session")
    .map((e) => e.item);
  assert.ok(items.some((item) => item.type === "reasoning" && item.text === "partial thought"));
  assert.ok(items.some((item) => item.type === "assistant_message" && item.text === "partial answer"));
  assert.ok(items.some((item) => item.type === "error"));
});

test("sessions listing degrades gracefully when task index fails", async (t) => {
  const f = await fixture(t);
  await f.open();
  t.mock.getter(taskIndex.ZcodeTaskIndex.prototype, "available", () => true);
  t.mock.method(taskIndex.ZcodeTaskIndex.prototype, "hiddenSessionIds", async () => {
    throw new Error("sqlite locked");
  });

  await f.listSessions();
  const sessionsEvent = f.events.find((e) => e.type === "sessions" && e.requestId === "sessions");
  assert.ok(sessionsEvent, "expected sessions event even when task index fails");
  assert.ok(sessionsEvent.sessions.length >= 1);
  assert.ok(f.events.some((e) => e.type === "request.completed" && e.requestId === "sessions"));
});




/** A transcript as session/read returns it: three exchanges. */
const EXCHANGES = [
  ["msg_u1", "First question"], ["msg_a1", "First answer"],
  ["msg_u2", "Second question"], ["msg_a2", "Second answer"],
  ["msg_u3", "Third question"], ["msg_a3", "Third answer"],
];
const transcript = () => EXCHANGES.map(([messageId, text]) => ({
  info: { role: messageId.includes("_u") ? "user" : "assistant", messageId, semantics: { transcriptVisibility: "visible" } },
  parts: [{ type: "text", partId: `${messageId}-part`, text }],
}));

/**
 * Answer a `/rewind` send the way ZCode does: a turn of its own that names
 * the command in its first event and reports through `rewind.triggered`.
 */
async function runRewind(f, sessionId, triggered, response, resultType = "success", turnId = "turn-rewind") {
  await flush();
  const send = f.calls("session/send").at(-1);
  f.sessionEvent({ type: "turn.started", sessionId, turnId, payload: { turnNumber: 9, input: send.content, inputId: "rewind" } });
  for (const payload of triggered) f.sessionEvent({ type: "rewind.triggered", sessionId, turnId, payload });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId, payload: { response, tokenCount: 0, resultType } });
}
const zcodeSessionOf = (f) => f.events.find((event) => event.type === "session.persistence").persistence.data.zcodeSessionId;
const userTexts = (f, sessionId) => f.events
  .filter((event) => event.type === "timeline.item" && event.sessionId === sessionId && event.item.type === "user_message")
  .map((event) => event.item.text);

test("the three revert scopes are offered for Paseo's rewind entry point", async (t) => {
  const offered = ["session.revert.conversation", "session.revert.files", "session.revert.both"];
  const f = await fixture(t);
  for (const capability of offered) assert.ok(f.connection.capabilities.includes(capability));
  // A Paseo without the rewind protocol never sees them.
  const older = await fixture(t, { revert: false });
  for (const capability of offered) assert.ok(!older.connection.capabilities.includes(capability));
});

test("a prompt's ZCode message id is echoed as the revert token of the row Paseo shows", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  await f.prompt();
  f.sessionEvent({
    type: "turn.started", sessionId, turnId: "turn-1",
    payload: { messageId: "msg_u1", input: "hello", inputId: "message" },
  });
  // Paseo folds the row into the prompt it already shows instead of adding one.
  assert.deepEqual(f.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message").map((event) => event.item), [{
    type: "user_message", id: "msg_u1", messageId: "msg_u1", clientMessageId: "message", text: "hello", revertToken: "msg_u1",
  }]);
  assert.ok(f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-1" && event.state === "started"));
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.result.turnId === "turn-1"));
});

test("a turn that reports no message id echoes nothing", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId: zcodeSessionOf(f), turnId: "turn-1", payload: {} });
  assert.ok(!f.events.some((event) => event.type === "timeline.item" && event.item.type === "user_message"));
});

test("a replay offers every user message for rewinding and drops the rewound branch", async (t) => {
  // Rewinds made in the ZCode client are only on record in its session store.
  const settings = { historyMessages: transcript() };
  const f = await fixture(t, settings);
  const persistence = { version: 1, data: { zcodeSessionId: "sess_history" } };
  await f.open({}, persistence, "replay");
  const rows = f.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message").map((event) => event.item);
  assert.deepEqual(rows.map((item) => [item.messageId, item.revertToken]), [["msg_u1", "msg_u1"], ["msg_u2", "msg_u2"], ["msg_u3", "msg_u3"]]);

  settings.sessionRevert = {
    keptMessageIDs: ["msg_u1", "msg_a1", "msg_u2", "msg_a2"], branchCutAfterMessageID: "msg_a3", branchGeneration: 1,
    messageID: "msg_a2", kind: "conversation_rewind", scope: "conversation", targetMessageID: "msg_u3",
  };
  await f.open({}, persistence, "replay", "paseo-session-2");
  assert.deepEqual(userTexts(f, "paseo-session-2"), ["First question", "Second question"]);
});

test("messages a rewind removed stay out of later replays without a session record", async (t) => {
  const f = await fixture(t, { historyMessages: transcript() });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const pending = f.revert("conversation", "msg_u3");
  await runRewind(f, sessionId, [{
    scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u3", removedMessageIds: ["msg_u3", "msg_a3"],
  }], "Rewound conversation to before message msg_u3.");
  await pending;
  // Paseo reopens the session to rebuild its timeline; the store read fails.
  await f.close();
  await f.open({}, { version: 1, data: { zcodeSessionId: sessionId } }, "replay", "paseo-session-2");
  assert.deepEqual(userTexts(f, "paseo-session-2"), ["First question", "Second question"]);
});

test("a conversation revert runs /rewind as a turn Paseo never hears", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const before = f.events.length;
  const pending = f.revert("conversation", "msg_u2");
  await runRewind(f, sessionId, [{
    scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u2", branchCutAfterMessageID: "msg_a3",
    removedMessageIds: ["msg_u2", "msg_a2", "msg_u3", "msg_a3"], reason: "target_in_active_chain",
  }], "Rewound conversation to before message msg_u2.");
  await pending;
  assert.equal(f.calls("session/send").at(-1).content, "/rewind conversation msg_u2");
  const fresh = f.events.slice(before);
  assert.deepEqual(fresh.filter((event) => event.type.startsWith("request.")), [{ type: "request.completed", requestId: "revert" }]);
  assert.ok(!fresh.some((event) => event.type === "session.turn"));
  assert.ok(!fresh.some((event) => event.type === "timeline.item"));
  assert.ok(!fresh.some((event) => event.type === "session.usage"));
});

test("a declined rewind fails the request with ZCode's reason and changes nothing", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const before = f.events.length;
  const pending = f.revert("files", "msg_u2");
  await runRewind(f, sessionId, [{
    scope: "workspace", strategy: "unavailable", targetMessageId: "msg_u2", reason: "target_checkpoint_not_found",
  }], "No workspace checkpoint was found for message msg_u2.");
  await pending;
  assert.equal(f.calls("session/send").at(-1).content, "/rewind code msg_u2");
  const fresh = f.events.slice(before);
  assert.deepEqual(fresh.filter((event) => event.type.startsWith("request.")), [{
    type: "request.failed", requestId: "revert",
    error: { message: "ZCode 未能回退文件：该消息之前没有工作区检查点，无法回退文件（ZCode 只在 Write / Edit 等文件工具执行前创建检查点）" },
  }]);
  assert.ok(!fresh.some((event) => event.type === "timeline.item"));

  // A message outside the active branch is declined without an event.
  const missing = f.revert("conversation", "msg_gone", "paseo-session", "revert-missing");
  await runRewind(f, sessionId, [], "Message msg_gone is not available in the active conversation branch.", "success", "turn-rewind-2");
  await missing;
  const failed = f.events.find((event) => event.type === "request.failed" && event.requestId === "revert-missing");
  assert.match(failed.error.message, /该消息不在当前对话分支中/);

  // A combined rewind that cannot restore files leaves the conversation alone.
  const half = f.revert("both", "msg_u2", "paseo-session", "revert-half");
  await runRewind(f, sessionId, [{ scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u2" }], "Rewound conversation to before message msg_u2.", "success", "turn-rewind-3");
  await half;
  assert.ok(f.events.some((event) => event.type === "request.failed" && event.requestId === "revert-half"));
});

test("a files revert reports the restored files", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const pending = f.revert("files", "msg_u2");
  await runRewind(f, zcodeSessionOf(f), [{
    scope: "workspace", strategy: "active_chain", targetMessageId: "msg_u2", targetCheckpointId: "checkpoint_1", reason: "target_in_active_chain",
  }], "Rewound workspace to checkpoint checkpoint_1: restored 1 file.");
  await pending;
  assert.deepEqual(f.notifications().map((event) => [event.item.level, event.item.message]), [
    ["info", "Rewound workspace to checkpoint checkpoint_1: restored 1 file."],
  ]);
  assert.ok(f.events.some((event) => event.type === "request.completed" && event.requestId === "revert"));
});

test("a combined rewind reports its restored files once the timeline is rebuilt", async (t) => {
  const f = await fixture(t, { historyMessages: transcript() });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const pending = f.revert("both", "msg_u3");
  await runRewind(f, sessionId, [
    { scope: "workspace", strategy: "active_chain", targetMessageId: "msg_u3", targetCheckpointId: "checkpoint_2", reason: "target_in_active_chain" },
    { scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u3", removedMessageIds: ["msg_u3", "msg_a3"], reason: "target_in_active_chain" },
  ], "Rewound workspace to checkpoint checkpoint_2: restored 1 file.\nRewound conversation to before message msg_u3.");
  await pending;
  // Paseo replaces the timeline next; a row sent now would go with it.
  assert.deepEqual(f.notifications(), []);
  await f.close();
  const persistence = { version: 1, data: { zcodeSessionId: sessionId } };
  await f.open({}, persistence, "replay", "paseo-session-2");
  assert.deepEqual(f.notifications().map((event) => event.item.message), ["Rewound workspace to checkpoint checkpoint_2: restored 1 file."]);
  await f.close("paseo-session-2");
  await f.open({}, persistence, "replay", "paseo-session-3");
  assert.equal(f.notifications().length, 1);
});

test("a rewind ZCode never runs times out and frees the session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const pending = f.revert("conversation", "msg_u2");
  await flush();
  assert.equal(f.calls("session/send").at(-1).content, "/rewind conversation msg_u2");
  t.mock.timers.tick(30_000);
  await pending;
  const failed = f.events.find((event) => event.type === "request.failed" && event.requestId === "revert");
  assert.match(failed.error.message, /回退超时/);
  // Later inputs were waiting on it and the next rewind starts clean.
  const retry = f.revert("conversation", "msg_u2", "paseo-session", "revert-retry");
  await runRewind(f, sessionId, [{ scope: "conversation", strategy: "active_chain", targetMessageId: "msg_u2" }], "Rewound conversation to before message msg_u2.", "success", "turn-rewind-retry");
  await retry;
  assert.ok(f.events.some((event) => event.type === "request.completed" && event.requestId === "revert-retry"));
});

test("an app-server exit fails a rewind in flight", async (t) => {
  const f = await fixture(t);
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const pending = f.revert("conversation", "msg_u2");
  await flush();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn-rewind", payload: { turnNumber: 9, input: "/rewind conversation msg_u2" } });
  f.appServerExit();
  await pending;
  const failed = f.events.find((event) => event.type === "request.failed" && event.requestId === "revert");
  assert.match(failed.error.message, /意外退出/);
  // The rewind turn was never a Paseo turn, so it is not one that failed.
  assert.ok(!f.events.some((event) => event.type === "session.turn" && event.turnId === "turn-rewind"));
});

test("rewindOutcome follows the scopes ZCode announced", () => {
  const response = "Rewound conversation to before message msg_u2.";
  const applied = [{ scope: "conversation", strategy: "active_chain", reason: "target_in_active_chain" }];
  assert.deepEqual(rewindOutcome("conversation", applied, response, "success"), { ok: true, response });
  assert.equal(rewindOutcome("both", applied, response, "success").ok, false);
  assert.deepEqual(
    rewindOutcome("conversation", [{ scope: "conversation", strategy: "unavailable", reason: "goal_rewind_requires_atomic_target_restore" }], "", "success"),
    { ok: false, message: "ZCode 未能回退对话：被移除的回合设置过目标，当前存储无法原子还原，无法回退对话" },
  );
  assert.deepEqual(rewindOutcome("files", [], "", "cancelled"), { ok: false, message: "ZCode 回退文件失败：cancelled" });
  // A refusal without a known reason is passed on in ZCode's words.
  const unknown = "Workspace rewind is unavailable because artifact storage is not configured.";
  assert.deepEqual(rewindOutcome("files", [], unknown, "success"), { ok: false, message: `ZCode 未能回退文件：${unknown}` });
});

test("history rows without a ZCode message id offer no rewind", () => {
  const [withId, withoutId] = zcodeHistoryTimelineItems([
    { info: { role: "user", messageId: "msg_u1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: "One" }] },
    { info: { role: "user", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: "Two" }] },
  ], "sess_x");
  assert.equal(withId.revertToken, "msg_u1");
  assert.equal(withoutId.revertToken, undefined);
});

// ---- Account failover ----

const { FAILOVER_RESUME_TEXT, describeResetTime } = require("../server/zcode-failover.ts");
const PLAN_BINGLM = "zai-api";
const PLAN_LGXGLM = "zai-api-2";
const PLAN_LDLGLM = "zai-api-3";
/** Three coding plans behind one upstream, as the desktop app lists them. */
const POOL = [
  { providerId: PLAN_BINGLM, providerName: "binglm", apiKey: "key-binglm", origin: "https://api.z.ai" },
  { providerId: PLAN_LGXGLM, providerName: "lgxglm", apiKey: "key-lgxglm", origin: "https://api.z.ai" },
  { providerId: PLAN_LDLGLM, providerName: "ldlglm", apiKey: "key-ldlglm", origin: "https://api.z.ai" },
];
const POOL_MODELS = POOL.map(({ providerId, providerName }) => ({
  ref: { providerId, modelId: "GLM-5.3" }, label: "GLM-5.3", providerLabel: providerName, contextWindow: 1_000_000,
  reasoning: { levels: ["low", "high", "max"].map((value) => ({ value })), defaultLevel: "max" },
}));
/** When the spent plan returns; three hours on, so it is never "now". */
const RESET_AT = new Date(Date.now() + 3 * 60 * 60_000);
/** What a plan's quota endpoint says: the share of each window that is used. */
const quotaOf = (fiveHour, weekly = 10) => ({
  fiveHour: { usedPct: fiveHour, resetsAt: RESET_AT },
  weekly: { usedPct: weekly },
});
/** The same, from an endpoint that also says when the week ends: `hours` on. */
const quotaEndingIn = (fiveHour, weekly, hours) => ({
  fiveHour: { usedPct: fiveHour, resetsAt: RESET_AT },
  weekly: { usedPct: weekly, resetsAt: new Date(Date.now() + hours * 3_600_000) },
});
/** Zhipu's weekly limit as ZCode passes it on, reset time in Beijing time. */
const WEEKLY_LIMIT = `[1310][Weekly/Monthly Limit Exhausted] 您的 GLM Coding Plan 周额度已用完，将于 ${RESET_AT.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(0, 19)} 后重置`;
const FIVE_HOUR_LIMIT = "[1308] 您当前使用 GLM Coding Plan 的 5 小时额度已用完";
/** `binglm 额度已用完（13:50 重置）`: what every notice about the spent plan says. */
const SPENT = `binglm 额度已用完（${describeResetTime(RESET_AT)}重置）`;

/**
 * A provider connected to an app-server whose session offers three coding
 * plans, with the failover switch on and the quota endpoint answering from
 * `quotas` (a plan left out reads as unknown). Every upstream call is the
 * fixture's: nothing leaves the process.
 */
async function failoverFixture(t, options = {}) {
  const failover = {
    enabled: options.enabled ?? true,
    quotas: options.quotas ?? { [PLAN_LGXGLM]: quotaOf(20), [PLAN_LDLGLM]: quotaOf(60) },
    /** The plans each allowance read asked about, in order. */
    reads: [],
  };
  const f = await fixture(t, {
    available: options.available ?? [...available.filter((model) => model.ref.providerId !== PLAN_BINGLM), ...POOL_MODELS],
    providerOptions: {
      failoverEnabled: () => failover.enabled,
      readFailoverAccounts: () => POOL,
      fetchAccountQuotas: async (accounts) => {
        failover.reads.push(accounts.map((account) => account.providerId));
        return new Map(accounts.map((account) => [account.providerId, failover.quotas[account.providerId]]));
      },
    },
    // The model ZCode creates, or resumes, a session on; the default when a test says nothing.
    ...(options.creationSelection ? { creationSelection: options.creationSelection } : {}),
    ...(options.resumeSelection ? { resumeSelection: options.resumeSelection } : {}),
  });
  const noticesOf = (sessionId) => f.events
    .filter((event) => event.type === "timeline.item" && event.item.type === "notification" && event.sessionId === sessionId)
    .map((event) => event.item.message);
  return Object.assign(f, {
    failover,
    /** Opens a session on a plan of the pool. */
    openOn: (providerId = PLAN_BINGLM, sessionId = "paseo-session") =>
      f.open({ model: `${providerId}::GLM-5.3` }, undefined, "skip", sessionId),
    /** The ZCode session ids Paseo sessions were opened on, in order. */
    zcodes: () => f.events.filter((event) => event.type === "session.persistence").map((event) => event.persistence.data.zcodeSessionId),
    zcode: (at = 0) => f.events.filter((event) => event.type === "session.persistence")[at].persistence.data.zcodeSessionId,
    promptOn: (sessionId, text = "second") => f.connection.send({
      type: "session.prompt", sessionId,
      prompt: { clientMessageId: `message-${sessionId}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
    }),
    configureOn: (sessionId, changes) => f.connection.send({ type: "session.configure", requestId: `configure-${sessionId}`, sessionId, changes }),
    interrupt: (sessionId = "paseo-session") => f.connection.send({ type: "session.interrupt", requestId: `interrupt-${sessionId}`, sessionId }),
    noticesOf,
    /** Every `session/send`, in order. */
    sends: () => f.calls("session/send"),
    /** Every model ZCode was asked to select, in order. */
    setModels: () => f.calls("session/setModel").map((call) => call.model),
    setModelsOn: (zcodeSessionId) => f.calls("session/setModel").filter((call) => call.sessionId === zcodeSessionId).map((call) => call.model),
    turnStates: (turnId) => f.events.filter((event) => event.type === "session.turn" && event.turnId === turnId).map((event) => event.state),
    errors: (sessionId = "paseo-session") => f.events
      .filter((event) => event.type === "timeline.item" && event.item.type === "error" && event.sessionId === sessionId)
      .map((event) => event.item.message),
    itemsOn: (sessionId = "paseo-session") => f.events.filter((event) => event.type === "timeline.item" && event.sessionId === sessionId).map((event) => event.item),
    configsOn: (sessionId = "paseo-session") => f.events.filter((event) => event.type === "session.config" && event.sessionId === sessionId).map((event) => event.config),
    fail: (sessionId, turnId, message = WEEKLY_LIMIT) => f.sessionEvent({
      type: "turn.failed", sessionId, turnId, payload: { error: { type: "provider", message }, turnPhase: "model" },
    }),
  });
}

test("with the failover switch off, a spent allowance fails the turn as before", async (t) => {
  const f = await failoverFixture(t, { enabled: false });
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  assert.equal(f.setModels().length, 1, "only the model chosen at open");
  assert.deepEqual(f.failover.reads, [], "no allowance is read");
  assert.equal(f.sends().length, 1, "nothing is sent to carry on");
  assert.deepEqual(f.noticesOf("paseo-session"), []);
});

test("a turn that ran out of allowance carries on, on the plan with the most left, inside the same Paseo turn", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.sessionEvent({ type: "model.streaming", sessionId, turnId: "turn_1", payload: { kind: "text_delta", delta: "做了一半" } });
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.setModels().at(-1), { providerId: PLAN_LGXGLM, modelId: "GLM-5.3", options: { reasoningLevel: "max" } }, "the same model, same effort, on lgxglm");
  assert.equal(f.config().model, `${PLAN_LGXGLM}::GLM-5.3`, "Paseo's picker is told what the session runs on now");
  assert.deepEqual(f.noticesOf("paseo-session"), [`${SPENT}，已切换到 lgxglm/GLM-5.3 继续`]);
  assert.deepEqual(f.turnStates("turn_1"), ["started"], "the Paseo turn stays open");
  assert.deepEqual(f.errors(), [], "nothing failed as far as Paseo can see");
  assert.ok(f.itemsOn().some((item) => item.type === "assistant_message" && item.text === "做了一半"), "what the turn had produced stays on the timeline");
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]], "each plan's allowance is read once");
  const resume = f.sends().at(-1);
  assert.equal(f.sends().length, 2);
  assert.equal(resume.content, FAILOVER_RESUME_TEXT);
  assert.deepEqual(resume.modelSelection, { providerId: PLAN_LGXGLM, modelId: "GLM-5.3", options: { reasoningLevel: "max" } });

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_2", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m2" } });
  assert.deepEqual(f.turnStates("turn_2"), [], "the turn sent to carry on opens no Paseo turn");
  assert.ok(!f.itemsOn().some((item) => item.type === "user_message" && item.text === FAILOVER_RESUME_TEXT), "and is not echoed as a prompt");
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn_2", payload: { resultType: "success", response: "做完了", usage: { inputTokens: 10, outputTokens: 5 } } });
  assert.deepEqual(f.turnStates("turn_1"), ["started", "completed"], "one uninterrupted turn");
  assert.deepEqual(f.turnStates("turn_2"), []);
  assert.ok(f.events.some((event) => event.type === "session.usage" && event.turnId === "turn_1"), "its usage lands on that turn");
});

test("a prompt whose turn ran out before it started is sent again on the new plan", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.fail(sessionId, "turn_early");
  await flush();

  assert.deepEqual(f.setModels().at(-1).providerId, PLAN_LGXGLM);
  const again = f.sends().at(-1);
  assert.equal(again.content, "hello", "the prompt itself, which left nothing in the transcript");
  assert.equal(again.modelSelection.providerId, PLAN_LGXGLM);
  assert.deepEqual(f.errors(), []);
  assert.ok(!f.events.some((event) => event.type === "session.prompt_result"), "the prompt is still on its way");
  assert.deepEqual(f.turnStates("turn_early"), [], "no turn is invented for the failure");

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  assert.deepEqual(f.turnStates("turn_1"), ["started"]);
  assert.deepEqual(f.events.find((event) => event.type === "session.prompt_result").result, { type: "turn", turnId: "turn_1" }, "the turn is the prompt's own");
});

test("when every plan is spent the turn fails, saying when each one returns", async (t) => {
  const f = await failoverFixture(t, { quotas: { [PLAN_LGXGLM]: quotaOf(100), [PLAN_LDLGLM]: quotaOf(100) } });
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  const at = describeResetTime(RESET_AT);
  assert.deepEqual(f.errors(), [
    `所有 Coding Plan 账号的额度都已用完：binglm（${at}重置）、lgxglm（${at}重置）、ldlglm（${at}重置）`,
  ]);
  assert.equal(f.sends().length, 1, "nothing is sent to carry on");
  assert.equal(f.setModels().length, 1, "the session stays where it is");
  assert.deepEqual(f.noticesOf("paseo-session"), [], "there is no move to report");
});

test("a limit ZCode retries on the same account is no reason to move", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1", "[1305] The engine is overloaded, please retry later");
  await flush();

  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  assert.match(f.errors()[0], /1305/);
  assert.equal(f.setModels().length, 1);
  assert.deepEqual(f.failover.reads, []);
});

test("every other session on the spent plan moves too, spread over the plans that have room", async (t) => {
  const f = await failoverFixture(t, { quotas: { [PLAN_LGXGLM]: quotaOf(30), [PLAN_LDLGLM]: quotaOf(50) } });
  await f.openOn(PLAN_BINGLM, "paseo-session");
  await f.openOn(PLAN_BINGLM, "paseo-session-2");
  await f.openOn(PLAN_BINGLM, "paseo-session-3");
  const [first, second, third] = f.zcodes();
  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId: first, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(first, "turn_1");
  await flush();

  // The failing session picks first; what it took counts against the plan.
  assert.deepEqual(f.noticesOf("paseo-session"), [`${SPENT}，已切换到 lgxglm/GLM-5.3 继续`]);
  assert.deepEqual(f.noticesOf("paseo-session-2"), [`${SPENT}，后续请求改用 ldlglm/GLM-5.3`]);
  assert.deepEqual(f.noticesOf("paseo-session-3"), [`${SPENT}，后续请求改用 lgxglm/GLM-5.3`]);
  assert.deepEqual(f.setModelsOn(second).map((model) => model.providerId), [PLAN_BINGLM, PLAN_LDLGLM]);
  assert.deepEqual(f.setModelsOn(third).map((model) => model.providerId), [PLAN_BINGLM, PLAN_LGXGLM]);
  assert.equal(f.configsOn("paseo-session-2").at(-1).model, `${PLAN_LDLGLM}::GLM-5.3`);
  assert.equal(f.configsOn("paseo-session-3").at(-1).model, `${PLAN_LGXGLM}::GLM-5.3`);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]], "the whole round reads each plan once");
  assert.equal(f.sends().length, 2, "only the failing session is asked to carry on");
});

test("a session opened on the spent plan is moved before its first request, unless the user chose the plan since", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId: f.zcode(), turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(f.zcode(), "turn_1");
  await flush();

  await f.openOn(PLAN_BINGLM, "paseo-session-4");
  await flush();
  assert.deepEqual(f.noticesOf("paseo-session-4"), [`${SPENT}，本会话改用 lgxglm/GLM-5.3`]);
  assert.equal(f.configsOn("paseo-session-4").at(-1).model, `${PLAN_LGXGLM}::GLM-5.3`);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]], "a move so soon after goes by the allowances already read");

  // The user picks the spent plan on purpose: that choice stands, until it fails.
  await f.configureOn("paseo-session-4", { model: `${PLAN_BINGLM}::GLM-5.3` });
  await f.promptOn("paseo-session-4", "fourth");
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_BINGLM, "sent where the user pointed it");
  assert.equal(f.noticesOf("paseo-session-4").length, 1, "and not moved away from under them");
  assert.deepEqual(f.setModelsOn(f.zcode(1)).map((model) => model.providerId), [PLAN_BINGLM, PLAN_LGXGLM, PLAN_BINGLM]);

  const fourth = f.zcode(1);
  f.sessionEvent({ type: "turn.started", sessionId: fourth, turnId: "turn_4", payload: { input: "fourth", messageId: "m4" } });
  f.fail(fourth, "turn_4");
  await flush();
  assert.deepEqual(f.noticesOf("paseo-session-4").at(-1), `${SPENT}，已切换到 lgxglm/GLM-5.3 继续`, "a failure is still taken care of");
  assert.equal(f.sends().at(-1).content, FAILOVER_RESUME_TEXT);
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_LGXGLM);
  assert.deepEqual(f.turnStates("turn_4"), ["started"]);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM], [PLAN_BINGLM]], "the failed plan's allowance is read afresh, the others as last read");
});

test("a session another one's failure already moved only carries on when its own turn fails there", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn(PLAN_BINGLM, "paseo-session");
  await f.openOn(PLAN_BINGLM, "paseo-session-2");
  const [first, second] = f.zcodes();
  await f.prompt();
  await f.promptOn("paseo-session-2");
  f.sessionEvent({ type: "turn.started", sessionId: first, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.sessionEvent({ type: "turn.started", sessionId: second, turnId: "turn_2", payload: { input: "second", messageId: "m2" } });
  f.fail(first, "turn_1");
  await flush();
  assert.deepEqual(f.setModelsOn(second).map((model) => model.providerId), [PLAN_BINGLM, PLAN_LGXGLM]);

  // Still in flight on the plan it started on, it runs out there too.
  f.fail(second, "turn_2", FIVE_HOUR_LIMIT);
  await flush();

  assert.deepEqual(f.setModelsOn(second).map((model) => model.providerId), [PLAN_BINGLM, PLAN_LGXGLM], "moved once, not twice");
  assert.deepEqual(f.noticesOf("paseo-session-2"), [`${SPENT}，后续请求改用 lgxglm/GLM-5.3`]);
  assert.equal(f.sends().at(-1).sessionId, second);
  assert.equal(f.sends().at(-1).content, FAILOVER_RESUME_TEXT);
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_LGXGLM);
  assert.deepEqual(f.errors("paseo-session-2"), []);
  f.sessionEvent({ type: "turn.started", sessionId: second, turnId: "turn_2b", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m2b" } });
  f.sessionEvent({ type: "turn.completed", sessionId: second, turnId: "turn_2b", payload: { resultType: "success", response: "done" } });
  assert.deepEqual(f.turnStates("turn_2"), ["started", "completed"]);
});

test("a resume that runs out on its new plan moves on again, still inside the first Paseo turn", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_2", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m2" } });
  // This failure names no reset time: when the plan returns is read from its allowance.
  f.failover.quotas[PLAN_LGXGLM] = quotaOf(100);
  f.fail(sessionId, "turn_2", FIVE_HOUR_LIMIT);
  await flush();

  assert.deepEqual(f.setModels().map((model) => model.providerId), [PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]);
  assert.deepEqual(f.noticesOf("paseo-session").at(-1), `lgxglm 额度已用完（${describeResetTime(RESET_AT)}重置），已切换到 ldlglm/GLM-5.3 继续`);
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_LDLGLM);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM], [PLAN_LGXGLM]]);
  assert.deepEqual(f.errors(), []);

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_3", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m3" } });
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn_3", payload: { resultType: "success", response: "done" } });
  assert.deepEqual(f.turnStates("turn_1"), ["started", "completed"]);
});

test("a failure reported twice while it is being moved carries on once", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  // ZCode 4.0's event and the older builds' operation event for the same turn.
  f.sessionEvent({ type: "zcode.turn_failed", sessionId, turnId: "turn_1" });
  await flush();

  assert.equal(f.sends().filter((send) => send.content === FAILOVER_RESUME_TEXT).length, 1);
  assert.deepEqual(f.errors(), []);
  assert.deepEqual(f.turnStates("turn_1"), ["started"]);
});

test("stopping the session while its failure is being moved reports the failure instead of carrying on", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();
  assert.equal(f.sends().length, 2, "asked to carry on; ZCode has not started the turn");

  await f.interrupt();
  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"], "the turn ends with the stop");
  assert.deepEqual(f.errors(), [`${SPENT}，已停止，未自动继续`]);
  const stops = f.calls("session/stop").length;

  // ZCode starts the turn anyway: stopped where it shows up, and kept from Paseo.
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_2", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m2" } });
  assert.equal(f.calls("session/stop").length, stops + 1);
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn_2", payload: { resultType: "cancelled", response: "" } });
  assert.deepEqual(f.turnStates("turn_2"), []);
  assert.ok(!f.itemsOn().some((item) => item.type === "assistant_message"), "nothing of it reaches the timeline");

  // The stop does not outlive the failure it answered.
  await f.prompt();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_3", payload: { input: "hello", messageId: "m3" } });
  assert.deepEqual(f.turnStates("turn_3"), ["started"], "the next prompt starts its turn as usual");
});

test("stopping the session while its failure is being seen to reports the failure and sends nothing to carry on", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  // Paseo stops a run with an interrupt, as for Stop and for a message that replaces the turn.
  await f.interrupt();
  await flush();

  assert.equal(f.sends().length, 1, "nothing is sent to carry on");
  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  assert.deepEqual(f.errors(), [`${SPENT}，已停止，未自动继续`]);
});

test("a message that replaces the stopped run runs as usual, while the resume ZCode had queued is stopped", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();
  await f.interrupt();
  await f.promptOn("paseo-session", "next");

  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_2", payload: { input: FAILOVER_RESUME_TEXT, messageId: "m2" } });
  assert.deepEqual(f.turnStates("turn_2"), [], "the old work stays stopped");
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_3", payload: { input: "next", messageId: "m3" } });
  assert.deepEqual(f.turnStates("turn_3"), ["started"]);
  assert.deepEqual(
    f.events.filter((event) => event.type === "session.prompt_result").at(-1).result,
    { type: "turn", turnId: "turn_3" },
    "and the message is bound to its own turn",
  );
});

test("a prompt of the user's that reads like the resume they stopped is an ordinary prompt", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.fail(sessionId, "turn_early");
  await flush();
  await f.interrupt();
  assert.ok(f.events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed"));

  await f.promptOn("paseo-session", "hello");
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  assert.deepEqual(f.turnStates("turn_1"), ["started"], "not mistaken for the resend that was stopped");
});

test("a prompt that cannot be carried on, or that ZCode never starts carrying on, reports the failure instead", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.rejectSend();
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  assert.deepEqual(f.errors(), [`${SPENT}，切换账号后未能继续，请重新发送`]);
});

test("a resume ZCode never starts reports the failure instead of leaving the turn open", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn();
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.fail(sessionId, "turn_1");
  await flush();
  assert.deepEqual(f.turnStates("turn_1"), ["started"], "while the turn may still start");

  t.mock.timers.tick(20_000);
  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"]);
  assert.deepEqual(f.errors(), [`${SPENT}，切换账号后未能继续，请重新发送`]);
});

test("a replayed session shows the resume as a notice, not as a prompt of the user's", () => {
  const [resume, prompt] = zcodeHistoryTimelineItems([
    { info: { role: "user", messageId: "msg_resume", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: FAILOVER_RESUME_TEXT }] },
    { info: { role: "user", messageId: "msg_u1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: "One" }] },
  ], "sess_x");
  assert.equal(resume.type, "notification");
  assert.equal(resume.id, "msg_resume");
  assert.match(resume.message, /切换/);
  assert.equal(prompt.type, "user_message");
});

// ---- Automatic models ----

/** The automatic entry of GLM-5.3, which the three plans of the pool offer. */
const AUTO = "auto::GLM-5.3";
/** A plan's own GLM-5.3 as ZCode reports a selection: at the default effort. */
const onPlan = (providerId) => ({ providerId, modelId: "GLM-5.3", options: { reasoningLevel: "max" } });
/** A model one plan of the pool lists, as the app-server's catalog does. */
const planModel = (providerId, providerName, modelId) => ({
  ref: { providerId, modelId }, label: modelId, providerLabel: providerName, contextWindow: 1_000_000,
  reasoning: { levels: ["low", "high", "max"].map((value) => ({ value })), defaultLevel: "max" },
});
/** Reopen a session, which ZCode resumes on the model it last ran. */
const reopenOn = (f, config, zcodeSessionId = "sess_before") =>
  f.open(config, { version: 1, data: { zcodeSessionId } }, "skip");

test("the catalog lists an automatic model ahead of the plans' own, and defaults to it when ZCode starts sessions on that model", async (t) => {
  const f = await failoverFixture(t, { creationSelection: onPlan(PLAN_BINGLM) });
  await f.refreshCatalog();
  const catalog = f.events.find((event) => event.type === "catalog").catalog;

  assert.deepEqual(catalog.models[0], {
    id: AUTO,
    label: "自动/GLM-5.3",
    description: "自动选择账号：新会话用周额度快重置的账号，之后沿用",
    contextWindowMaxTokens: 1_000_000,
    thinkingOptions: [{ id: "low", label: "low" }, { id: "high", label: "high" }, { id: "max", label: "max" }],
    defaultThinkingOptionId: "max",
  });
  assert.equal(catalog.models.filter((model) => model.id.startsWith("auto::")).length, 1, "one plan lists GLM-5.3-Flash: nothing to choose between");
  assert.deepEqual(
    catalog.models.slice(1).map((model) => model.id).filter((id) => id.endsWith("::GLM-5.3")),
    [`${ACCOUNT}::GLM-5.3`, `${PLAN_BINGLM}::GLM-5.3`, `${PLAN_LGXGLM}::GLM-5.3`, `${PLAN_LDLGLM}::GLM-5.3`],
    "every account's own entry stays, behind the automatic one",
  );
  assert.equal(catalog.defaultModel, AUTO, "what ZCode starts a session on, as an automatic model when it has one");
});

test("the default stays an account's own model when ZCode starts sessions on a model no pool offers", async (t) => {
  const f = await failoverFixture(t);
  await f.refreshCatalog();
  assert.equal(f.events.find((event) => event.type === "catalog").catalog.defaultModel, `${ACCOUNT}::GLM-5.3`);
});

test("a session that names no model stays on the model ZCode starts it on when an account outside the pool offers it", async (t) => {
  // ZCode creates the session on the BigModel account's GLM-5.3: the model the pool offers, billed elsewhere.
  const f = await failoverFixture(t);
  await f.open();

  assert.equal(f.config().model, `${ACCOUNT}::GLM-5.3`, "left where ZCode put it");
  assert.deepEqual(f.failover.reads, [], "nothing to choose");
  assert.deepEqual(f.noticesOf("paseo-session"), []);
});

test("with no plan saying when its week ends, a new session on the automatic model runs on the plan with the most left, and Paseo is told the automatic model", async (t) => {
  const f = await failoverFixture(t);
  await f.open({ model: AUTO });

  assert.deepEqual(f.setModels(), [onPlan(PLAN_LGXGLM)], "lgxglm has the most left");
  assert.equal(f.config().model, AUTO, "the picker keeps showing the automatic model");
  assert.deepEqual(f.config().thinkingOptions.map((option) => option.id), ["low", "high", "max"]);
  assert.equal(f.config().models[0].id, AUTO);
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 lgxglm/GLM-5.3"]);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]], "each plan's allowance is read once to choose");

  await f.prompt();
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_LGXGLM, "the prompt goes out on the plan chosen");
});

test("a session goes to the plan whose week ends soonest, though another has more left, and on to the next such plan", async (t) => {
  // One morning's allowances: binglm nearly untouched, its week lasting seven days yet;
  // lgxglm a third gone, its week ending tomorrow.
  const f = await failoverFixture(t, {
    quotas: {
      [PLAN_BINGLM]: quotaEndingIn(5, 1, 167.5),
      [PLAN_LGXGLM]: quotaEndingIn(20, 30, 26.4),
      [PLAN_LDLGLM]: quotaEndingIn(11, 24, 44.7),
    },
  });
  await f.open({ model: AUTO });

  assert.deepEqual(f.setModels(), [onPlan(PLAN_LGXGLM)], "what is left of lgxglm's week is lost first, so it is spent first");
  assert.equal(f.config().model, AUTO, "the picker keeps showing the automatic model");
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 lgxglm/GLM-5.3"]);
  assert.deepEqual(f.failover.reads, [[PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM]], "each plan's allowance is read once to choose");

  // lgxglm's 5-hour window gives out; the rest of its week waits for the window to return.
  f.failover.quotas[PLAN_LGXGLM] = quotaEndingIn(100, 30, 26.4);
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1", FIVE_HOUR_LIMIT);
  await flush();

  assert.deepEqual(f.setModels().map((model) => model.providerId), [PLAN_LGXGLM, PLAN_LDLGLM], "onto the plan whose week ends next, not the fullest");
  assert.equal(f.config().model, AUTO, "Paseo's picker is still told the automatic model");
  assert.deepEqual(f.noticesOf("paseo-session"), [
    "已自动选择 lgxglm/GLM-5.3",
    `lgxglm 额度已用完（${describeResetTime(RESET_AT)}重置），已切换到 ldlglm/GLM-5.3 继续`,
  ]);
  assert.deepEqual(f.errors(), []);
  assert.equal(f.sends().at(-1).content, FAILOVER_RESUME_TEXT);
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_LDLGLM, "carried on there");
});

test("a session that names no model starts on the automatic one when what ZCode starts it on has one", async (t) => {
  const f = await failoverFixture(t, { creationSelection: onPlan(PLAN_LDLGLM) });
  await f.open();

  assert.equal(f.config().model, AUTO);
  assert.deepEqual(f.setModels(), [onPlan(PLAN_LGXGLM)], "chosen by allowance, not left where ZCode put it");
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 lgxglm/GLM-5.3"]);
});

test("plans with equal room leave a new session where ZCode put it", async (t) => {
  // No plan's allowance can be read: they rank equal.
  const f = await failoverFixture(t, { quotas: {}, creationSelection: onPlan(PLAN_LDLGLM) });
  await f.open({ model: AUTO });

  assert.deepEqual(f.setModels(), [onPlan(PLAN_LDLGLM)], "nothing moves without a reason");
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 ldlglm/GLM-5.3"]);
});

test("a session reopened on the automatic model stays on the plan it ran on", async (t) => {
  const f = await failoverFixture(t, { resumeSelection: onPlan(PLAN_LGXGLM) });
  // Far fuller plans elsewhere: staying is not choosing again.
  f.failover.quotas = { [PLAN_BINGLM]: quotaOf(0), [PLAN_LDLGLM]: quotaOf(0) };
  await reopenOn(f, { model: AUTO });

  assert.deepEqual(f.setModelsOn("sess_before"), [onPlan(PLAN_LGXGLM)], "applied again at open, on the same plan");
  assert.equal(f.config().model, AUTO);
  assert.deepEqual(f.noticesOf("paseo-session"), [], "nothing moved, nothing said");
  assert.deepEqual(f.failover.reads, [], "no allowance is read to stay");
});

test("a session reopened on the automatic model leaves its plan once that plan ran out", async (t) => {
  const f = await failoverFixture(t, { resumeSelection: onPlan(PLAN_LGXGLM) });
  // Another session's failure on lgxglm put it in cooldown.
  await f.openOn(PLAN_LGXGLM, "paseo-other");
  await f.promptOn("paseo-other");
  f.sessionEvent({ type: "turn.started", sessionId: f.zcode(0), turnId: "turn_o", payload: { input: "second", messageId: "m2" } });
  f.fail(f.zcode(0), "turn_o");
  await flush();

  await reopenOn(f, { model: AUTO });

  assert.deepEqual(f.setModelsOn("sess_before"), [onPlan(PLAN_BINGLM)], "off lgxglm, onto the plan with the most room of the rest");
  assert.equal(f.config().model, AUTO);
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 binglm/GLM-5.3"]);
});

test("choosing the automatic model chooses a plan; a new reasoning effort alone keeps it", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn(PLAN_LDLGLM);
  await f.configure({ model: AUTO });

  assert.deepEqual(f.setModels().map((model) => model.providerId), [PLAN_LDLGLM, PLAN_LGXGLM]);
  assert.equal(f.config().model, AUTO);
  assert.deepEqual(f.noticesOf("paseo-session"), ["已自动选择 lgxglm/GLM-5.3"]);

  // ldlglm now has the most left; only the effort changes.
  f.failover.quotas = { [PLAN_LGXGLM]: quotaOf(90), [PLAN_LDLGLM]: quotaOf(0) };
  await f.configure({ thinkingOption: "low" });

  assert.deepEqual(f.setModels().at(-1), { providerId: PLAN_LGXGLM, modelId: "GLM-5.3", options: { reasoningLevel: "low" } }, "the same plan at the new effort");
  assert.equal(f.config().model, AUTO, "still the automatic model");
  assert.equal(f.config().thinkingOption, "low");
  assert.equal(f.noticesOf("paseo-session").length, 1, "nothing moved, nothing said");
  assert.equal(f.failover.reads.length, 1, "no allowance is read for an effort change");
});

test("choosing the automatic model again chooses its plan again", async (t) => {
  const f = await failoverFixture(t);
  await f.open({ model: AUTO });
  assert.equal(f.setModels().at(-1).providerId, PLAN_LGXGLM);

  // Two minutes on, the allowances last read no longer stand, and lgxglm has little left.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(2 * 60_000 + 1);
  f.failover.quotas = { [PLAN_LGXGLM]: quotaOf(95), [PLAN_LDLGLM]: quotaOf(5) };
  await f.configure({ model: AUTO });

  assert.equal(f.setModels().at(-1).providerId, PLAN_LDLGLM);
  assert.deepEqual(f.noticesOf("paseo-session").at(-1), "已自动选择 ldlglm/GLM-5.3");
  assert.deepEqual(f.failover.reads, [
    [PLAN_BINGLM, PLAN_LGXGLM, PLAN_LDLGLM],
    [PLAN_LGXGLM, PLAN_BINGLM, PLAN_LDLGLM],
  ], "read again, the last read being stale; the plan the session is on asked first, as it wins a tie");
});

test("a reasoning effort the automatic model does not have is refused before any plan is chosen", async (t) => {
  const f = await failoverFixture(t);
  await f.openOn(PLAN_LDLGLM);
  await f.configure({ model: AUTO, thinkingOption: "medium" });

  const failure = f.events.find((event) => event.type === "request.failed" && event.requestId === "configure");
  assert.match(failure.error.message, /not supported by auto::GLM-5\.3/);
  assert.equal(f.config().model, `${PLAN_LDLGLM}::GLM-5.3`, "the account's own model it was on");
  assert.equal(f.setModels().length, 1, "nothing was selected");
  assert.deepEqual(f.failover.reads, [], "no allowance was read");
});

test("a session on the automatic model that runs out carries on like any other, and stays on the automatic model", async (t) => {
  const f = await failoverFixture(t);
  await f.open({ model: AUTO });
  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.setModels().map((model) => model.providerId), [PLAN_LGXGLM, PLAN_BINGLM], "off lgxglm, onto the plan with the most room of the rest");
  assert.equal(f.config().model, AUTO, "Paseo's picker is still told the automatic model");
  assert.deepEqual(f.noticesOf("paseo-session"), [
    "已自动选择 lgxglm/GLM-5.3",
    `lgxglm 额度已用完（${describeResetTime(RESET_AT)}重置），已切换到 binglm/GLM-5.3 继续`,
  ]);
  assert.deepEqual(f.errors(), []);
  assert.equal(f.sends().at(-1).content, FAILOVER_RESUME_TEXT);
  assert.equal(f.sends().at(-1).modelSelection.providerId, PLAN_BINGLM, "carried on there");
});

test("when a plan runs out, a session on the automatic model moves off it with the others, and stays automatic", async (t) => {
  const f = await failoverFixture(t);
  await f.open({ model: AUTO }, undefined, "skip", "paseo-auto");
  await f.openOn(PLAN_LGXGLM, "paseo-plan");
  const [autoSession, planSession] = f.zcodes();
  await f.promptOn("paseo-plan");
  f.sessionEvent({ type: "turn.started", sessionId: planSession, turnId: "turn_p", payload: { input: "second", messageId: "m2" } });
  f.fail(planSession, "turn_p");
  await flush();

  assert.deepEqual(f.setModelsOn(autoSession).map((model) => model.providerId), [PLAN_LGXGLM, PLAN_LDLGLM], "moved with the others, spread over what is left");
  assert.equal(f.configsOn("paseo-auto").at(-1).model, AUTO, "and still told as the automatic model");
  assert.deepEqual(f.noticesOf("paseo-auto"), [
    "已自动选择 lgxglm/GLM-5.3",
    `lgxglm 额度已用完（${describeResetTime(RESET_AT)}重置），后续请求改用 ldlglm/GLM-5.3`,
  ]);
});

test("with the failover switch off the automatic model still picks a plan when chosen, and moves on nothing else", async (t) => {
  const f = await failoverFixture(t, { enabled: false });
  await f.open({ model: AUTO });
  assert.deepEqual(f.setModels(), [onPlan(PLAN_LGXGLM)], "chosen when the model is");

  await f.prompt();
  const sessionId = f.zcode();
  f.sessionEvent({ type: "turn.started", sessionId, turnId: "turn_1", payload: { input: "hello", messageId: "m1" } });
  f.fail(sessionId, "turn_1");
  await flush();

  assert.deepEqual(f.turnStates("turn_1"), ["started", "failed"], "the switch is off: a failure moves nothing");
  assert.equal(f.setModels().length, 1);
  assert.equal(f.config().model, AUTO);
});

test("an automatic model that lost its second plan is a plan's own model again", async (t) => {
  const f = await failoverFixture(t, { available: [planModel(PLAN_BINGLM, "binglm", "GLM-5.3-Flash"), planModel(PLAN_LGXGLM, "lgxglm", "GLM-5.3")] });
  await f.open({ model: AUTO });

  assert.deepEqual(f.setModels(), [onPlan(PLAN_LGXGLM)], "the one plan that still offers it");
  assert.equal(f.config().model, `${PLAN_LGXGLM}::GLM-5.3`, "told as what it is");
  assert.ok(!f.config().models.some((model) => model.id === AUTO), "and no longer listed");
  assert.deepEqual(f.noticesOf("paseo-session"), []);
  assert.deepEqual(f.failover.reads, [], "nothing to choose between");
});

test("an automatic model no plan offers any more is unavailable, like any other", async (t) => {
  const f = await failoverFixture(t, { available: [planModel(PLAN_BINGLM, "binglm", "GLM-5.3-Flash")] });
  await f.open({ model: AUTO });

  const failure = f.events.find((event) => event.type === "request.failed" && event.requestId === "open");
  assert.match(failure.error.message, /ZCode model is unavailable: auto::GLM-5\.3/);
  assert.ok(!f.events.some((event) => event.type === "session.ready"));
});

test("the automatic model follows its model, not its account", async (t) => {
  const f = await failoverFixture(t);
  await f.open({ model: AUTO });
  // The same model on another plan, as the desktop app switching accounts reports it.
  f.externalState({ model: { current: onPlan(PLAN_LDLGLM) } }, 7);
  assert.equal(f.config().model, AUTO, "the account is the plugin's to choose");
  assert.equal(f.noticesOf("paseo-session").length, 1, "and nothing is said of it");

  f.externalState({ model: { current: { providerId: PLAN_LDLGLM, modelId: "GLM-5.3-Flash" } } }, 8);
  assert.equal(f.config().model, `${PLAN_LDLGLM}::GLM-5.3-Flash`, "the model is not: it is a plan's own again");
});

/** What the session store holds for one tool call: an image per artifact URI. */
const storedImages = (callId, ...uris) => new Map([[
  callId,
  { callId, images: uris.map((uri, index) => ({ uri, mime: index === 0 ? "image/png" : "image/jpeg" })) },
]]);
/** What a replay reads from the store for one tool call: its images alone. */
const historyImagesOf = (callId, ...uris) => new Map([[callId, uris.map((uri) => ({ uri, mime: "image/png" }))]]);
/** The rows a session's timeline holds, as `type:id`. */
const rowIds = (f, sessionId = "paseo-session") => f.events
  .filter((event) => event.type === "timeline.item" && event.sessionId === sessionId)
  .map((event) => `${event.item.type}:${event.item.id}`);

/** The result of a tool call, as ZCode reports it on the wire: text where each image sits. */
function toolResult(f, sessionId, callId, toolName, input, content, success = true) {
  f.sessionEvent({
    type: "tool.updated", sessionId, turnId: `turn-${callId}`,
    payload: { kind: "result", toolCallId: callId, toolName, input, result: { success, content } },
  });
}

test("the images a finished tool call returned follow its row, once ZCode has filed them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // ZCode files the call's part when its step ends: the first read finds nothing.
  const f = await fixture(t, { toolParts: (read) => (read === 1 ? new Map() : storedImages("call-read", "zcode-artifact://sess_a/art-1", "zcode-artifact://sess_a/art-2")) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);

  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/wide.png" }, "[Attached image/png: Read image]");
  const settledAt = Date.now();
  // The call's own row comes at once; its images wait for the store.
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);
  t.mock.timers.tick(0); await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);

  t.mock.timers.tick(toolImageTiming.readDelays[1]); await flush();
  const rows = f.events.filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.deepEqual(rows.map((item) => `${item.type}:${item.id}`), ["tool_call:call-read", "plugin:call-read:image:0", "plugin:call-read:image:1"]);
  assert.deepEqual(rows.slice(1), [
    {
      type: "plugin", id: "call-read:image:0", pluginId: "zcode", kind: "zcode-image", version: 1,
      data: { callId: "call-read", tool: "Read", image: { uri: "zcode-artifact://sess_a/art-1", path: "/tmp/wide.png" } },
    },
    {
      type: "plugin", id: "call-read:image:1", pluginId: "zcode", kind: "zcode-image", version: 1,
      data: { callId: "call-read", tool: "Read", image: { uri: "zcode-artifact://sess_a/art-2", path: "/tmp/wide.png" } },
    },
  ]);
  // The reads are of the session's own store rows, among those written since the call settled.
  assert.deepEqual(f.toolPartReads.map((read) => read.sessionId), [sessionId, sessionId]);
  for (const { updatedSince } of f.toolPartReads) {
    assert.ok(updatedSince <= settledAt - toolImageTiming.writtenBeforeMs && updatedSince > settledAt - toolImageTiming.writtenBeforeMs - 60_000, String(updatedSince));
  }
  // Found once, the images are not looked for again, nor shown twice.
  t.mock.timers.tick(60_000); await flush();
  assert.equal(f.toolPartReads.length, 2);
  assert.equal(rowIds(f).length, 3);
});

test("only a call that may have returned an image is looked up in the store", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const image = { uri: "zcode-artifact://sess_a/art-1", mime: "image/png" };
  // What the store holds under the id of every call, to tell a call that was looked up from one that was not.
  const f = await fixture(t, { toolParts: new Map([
    "call-quiet", "call-shot", "call-shell", "call-text", "call-code", "call-failed",
  ].map((callId) => [callId, { callId, images: [image] }])) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const notice = "[Attached image/png: Read image]";

  // A Read whose text does not say so still read an image file, whatever the case of its extension.
  toolResult(f, sessionId, "call-quiet", "Read", { file_path: "/tmp/photo.JPG" }, "");
  // Another tool's result carries an image too, and says so in its text.
  toolResult(f, sessionId, "call-shot", "mcp__browser__screenshot", { selector: "main" }, `taken\n${notice}`);
  toolResult(f, sessionId, "call-shell", "Bash", { command: "cat a.png" }, notice);
  // Nothing to look for: a file read as text, an image only mentioned in a name, and a call that failed.
  toolResult(f, sessionId, "call-text", "Read", { file_path: "/tmp/notes.md" }, "# notes");
  toolResult(f, sessionId, "call-code", "Read", { file_path: "/tmp/image.png.ts" }, "export {}");
  toolResult(f, sessionId, "call-failed", "Read", { file_path: "/tmp/gone.png" }, notice, false);
  t.mock.timers.tick(0); await flush();
  // The calls of one step are looked for together, once.
  assert.deepEqual(f.toolPartReads.map((read) => read.sessionId), [sessionId]);
  assert.deepEqual(
    rowIds(f).filter((id) => id.startsWith("plugin:")),
    ["plugin:call-quiet:image:0", "plugin:call-shot:image:0", "plugin:call-shell:image:0"],
  );
});

test("a store that has nothing for a call yet is asked again, more slowly, until its turn has ended", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { toolParts: new Map() });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-late", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");

  // The first read is immediate, and each later one follows the delay before it: nothing is read again before then.
  t.mock.timers.tick(0); await flush();
  let reads = 1;
  for (let i = 0; i < 10; i += 1) {
    t.mock.timers.tick(1); await flush();
  }
  assert.equal(f.toolPartReads.length, reads, "the store is not read in a busy loop");
  for (const delay of toolImageTiming.readDelays.slice(1)) {
    t.mock.timers.tick(delay); await flush();
    assert.equal(f.toolPartReads.length, reads += 1, `after ${delay} ms`);
  }
  // The last delay is repeated while the turn runs.
  t.mock.timers.tick(30_000); await flush();
  assert.equal(f.toolPartReads.length, reads += 1);
  // Once the turn has ended the store gets one last look, and no more.
  f.sessionEvent({ type: "turn.completed", sessionId, turnId: "turn-call-late", payload: { resultType: "success" } });
  t.mock.timers.tick(30_000); await flush();
  assert.equal(f.toolPartReads.length, reads += 1);
  t.mock.timers.tick(600_000); await flush();
  assert.equal(f.toolPartReads.length, reads, "the store is not watched");
  assert.deepEqual(rowIds(f), ["tool_call:call-late"]);
});

test("a store that cannot be read yet is asked again like one with nothing yet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // A store that is locked, or not open yet, is no answer that there are no images.
  const f = await fixture(t, { toolParts: (read) => (read === 1 ? undefined : storedImages("call-read", "zcode-artifact://sess_a/art-1")) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");

  t.mock.timers.tick(0); await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);
  t.mock.timers.tick(toolImageTiming.readDelays[1]); await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read", "plugin:call-read:image:0"]);
});

test("images ZCode files while the reads have slowed down are shown once the store has them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The parts are filed 10 s after the Read's result, by which time the reads come every few seconds.
  const f = await fixture(t, { toolParts: (read) => (read <= 6 ? new Map() : storedImages("call-read", "zcode-artifact://sess_a/art-1")) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");
  toolResult(f, sessionId, "call-slow", "Bash", { command: "sleep 12" }, "(Bash completed with no output)");

  for (const delay of toolImageTiming.readDelays.slice(0, 6)) {
    t.mock.timers.tick(delay); await flush();
  }
  assert.deepEqual(rowIds(f), ["tool_call:call-read", "tool_call:call-slow"]);
  t.mock.timers.tick(toolImageTiming.readDelays[6]); await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read", "tool_call:call-slow", "plugin:call-read:image:0"]);
});

test("the last call of a step settling is when the store is looked at again, as far back as its first", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let filed = false;
  const settledAt = new Map();
  // ZCode files the parts of a step, with their attachments, once its last call has settled: a look only sees a call's part if it reaches back to that call's result.
  const f = await fixture(t, { toolParts: (read, { updatedSince }) => new Map(
    [...settledAt].filter(([, at]) => filed && updatedSince <= at - toolImageTiming.writtenBeforeMs)
      .map(([callId]) => [callId, { callId, images: [{ uri: `zcode-artifact://sess_a/${callId}`, mime: "image/png" }] }]),
  ) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  const read = (callId, file) => {
    toolResult(f, sessionId, callId, "Read", { file_path: file }, "[Attached image/png: Read image]");
    settledAt.set(callId, Date.now());
  };

  // While the step's slow call runs, the reads for the first Read have slowed down, and seen nothing.
  read("call-first", "/tmp/a.png");
  for (const delay of toolImageTiming.readDelays) {
    t.mock.timers.tick(delay); await flush();
  }
  const slowReads = f.toolPartReads.length;
  // A second Read of the same step settles, and is looked for at once.
  read("call-second", "/tmp/b.png");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.toolPartReads.length, slowReads + 1, "a call that settles does not wait for the next slow read");
  assert.deepEqual(rowIds(f), ["tool_call:call-first", "tool_call:call-second"]);

  // The step's last call settles; it carries no image of its own.
  filed = true;
  toolResult(f, sessionId, "call-slow", "Bash", { command: "sleep 12" }, "(Bash completed with no output)");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.toolPartReads.length, slowReads + 2, "the store is read at once, not at the next slow read");
  // The look reaches back to the first Read's result, and so shows both calls' images.
  assert.deepEqual(rowIds(f), [
    "tool_call:call-first", "tool_call:call-second", "tool_call:call-slow",
    "plugin:call-first:image:0", "plugin:call-second:image:0",
  ]);
});

test("closing the session cancels the reads still pending for a call's images", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { toolParts: new Map() });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.toolPartReads.length, 1);

  await f.close();
  t.mock.timers.tick(600_000); await flush();
  assert.equal(f.toolPartReads.length, 1, "nothing is read for a session that is gone");
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);
});

test("images that arrive after their session closed are not shown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  const f = await fixture(t, { toolParts: () => new Promise((resolve) => { release = resolve; }) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.toolPartReads.length, 1, "the store is being read");

  await f.close();
  release(storedImages("call-read", "zcode-artifact://sess_a/art-1"));
  await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);
  assert.equal(f.sizedRows.length, 0, "nothing is read off the disk for a session that is gone");
});

test("reopening a session replays the images its tool calls returned, after each call's row", async (t) => {
  const f = await fixture(t, {
    historyMessages: [
      { info: { role: "user", messageId: "user-1", time: { created: 1_000 }, semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: "看图" }] },
      { info: { role: "assistant", messageId: "assistant-1", time: { created: 2_000 }, semantics: { transcriptVisibility: "visible" } }, parts: [
        { type: "tool", partId: "tool-read", callId: "tool-read", tool: "Read", state: { status: "completed", input: { file_path: "/tmp/wide.png" }, output: "[Attached image/png: Read image]" } },
        // A call that failed returned no image, whatever the store holds under its id.
        { type: "tool", partId: "tool-failed", callId: "tool-failed", tool: "Read", state: { status: "error", input: { file_path: "/tmp/gone.png" }, output: "[Attached image/png: Read image]" } },
      ] },
    ],
    historyImages: historyImagesOf("tool-read", "zcode-artifact://sess_history/art-1", "zcode-artifact://sess_history/art-2"),
    // The size read off each image's file goes into its row before the row is shown.
    sizeImages: (items) => items.map((item) => item.type === "plugin"
      ? { ...item, data: { ...item.data, image: { ...item.data.image, width: 1600, height: 500 } } }
      : item),
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "replay");

  const history = f.events.filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.deepEqual(history.map((item) => `${item.type}:${item.id}`), [
    "user_message:user-1", "tool_call:tool-read", "plugin:tool-read:image:0", "plugin:tool-read:image:1", "tool_call:tool-failed",
  ]);
  assert.deepEqual(history[2].data, {
    callId: "tool-read", tool: "Read",
    image: { uri: "zcode-artifact://sess_history/art-1", path: "/tmp/wide.png", width: 1600, height: 500 },
  });
  // The store is read once, for the session being reopened, and each image row's size is read before it is shown.
  assert.deepEqual(f.historyImageReads.map((read) => read.sessionId), ["sess_history"]);
  assert.deepEqual(f.sizedRows.at(-1).map((item) => item.id), ["user-1", "tool-read", "tool-read:image:0", "tool-read:image:1", "tool-failed"]);
});

test("a session whose store cannot be read is replayed without its images", async (t) => {
  const f = await fixture(t, {
    historyMessages: [{
      info: { role: "assistant", messageId: "assistant-1", semantics: { transcriptVisibility: "visible" } },
      parts: [{ type: "tool", partId: "tool-read", callId: "tool-read", tool: "Read", state: { status: "completed", input: { file_path: "/tmp/a.png" }, output: "[Attached image/png: Read image]" } }],
    }],
    historyImages: () => Promise.reject(new Error("store is locked")),
  });

  await f.open({}, { version: 1, data: { zcodeSessionId: "sess_history" } }, "replay");

  assert.deepEqual(rowIds(f), ["tool_call:tool-read"]);
  assert.equal(f.historyImageReads.length, 1);
});

test("images whose sizes were still being read as their session closed are not shown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  const f = await fixture(t, {
    toolParts: storedImages("call-read", "zcode-artifact://sess_a/art-1"),
    sizeImages: (items) => new Promise((resolve) => { release = resolve; }),
  });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);
  toolResult(f, sessionId, "call-read", "Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.sizedRows.length, 1, "the sizes are being read");

  await f.close();
  const [row] = f.sizedRows[0];
  release([{ ...row, data: { ...row.data, image: { ...row.data.image, width: 1600, height: 500 } } }]);
  await flush();
  assert.deepEqual(rowIds(f), ["tool_call:call-read"]);
});

test("a subagent's transcript shows the images its tool calls returned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, {
    historyImages: historyImagesOf("child-read", "zcode-artifact://sess_subagent_b/art-1"),
    sizeImages: (items) => items.map((item) => item.type === "plugin"
      ? { ...item, data: { ...item.data, image: { ...item.data.image, width: 120, height: 80 } } }
      : item),
  });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent-3",
    payload: { kind: "tool_call", toolCallId: "agent-call-3", toolName: "Agent", input: { description: "读图", subagent_type: "Explore" } },
  });
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_b"],
    running: [],
    ended: {
      total: 1,
      items: [{ childSessionId: "sess_subagent_b", toolCallId: "agent-call-3", subagentType: "Explore", title: "读图", status: "success", summary: "看完了" }],
    },
  });
  f.session("sess_subagent_b", { messages: [
    { info: { role: "assistant", messageId: "cb-1", semantics: { transcriptVisibility: "visible" } }, parts: [
      { type: "text", partId: "cb-1", text: "图里是" },
      { type: "tool", partId: "child-read", callId: "child-read", tool: "Read", state: { status: "completed", input: { file_path: "/tmp/small.gif" }, output: "[Attached image/gif: Read image]" } },
    ] },
  ] });
  toolResult(f, sessionId, "agent-call-3", "Agent", { description: "读图", subagent_type: "Explore" }, "看完了");
  t.mock.timers.tick(0); await flush();

  const childRows = f.events.filter((event) => event.type === "timeline.item" && event.sessionId === "sess_subagent_b").map((event) => event.item);
  assert.deepEqual(childRows.map((item) => `${item.type}:${item.id}`), ["assistant_message:cb-1:text:0", "tool_call:child-read", "plugin:child-read:image:0"]);
  assert.deepEqual(childRows[2].data, {
    callId: "child-read", tool: "Read",
    image: { uri: "zcode-artifact://sess_subagent_b/art-1", path: "/tmp/small.gif", width: 120, height: 80 },
  });
  // The child's own part of the store is read.
  assert.deepEqual(f.historyImageReads.map((read) => read.sessionId), ["sess_subagent_b"]);
});

test("a subagent's transcript read as its parent closed shows nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  const f = await fixture(t, { historyImages: () => new Promise((resolve) => { release = resolve; }) });
  await f.open({ model: BINGLM });
  const sessionId = zcodeSessionOf(f);

  f.sessionEvent({
    type: "model.streaming", sessionId, turnId: "turn-agent-4",
    payload: { kind: "tool_call", toolCallId: "agent-call-4", toolName: "Agent", input: { description: "读图", subagent_type: "Explore" } },
  });
  f.setSubagents(sessionId, {
    childSessionIds: ["sess_subagent_b"],
    running: [],
    ended: {
      total: 1,
      items: [{ childSessionId: "sess_subagent_b", toolCallId: "agent-call-4", subagentType: "Explore", title: "读图", status: "success", summary: "看完了" }],
    },
  });
  f.session("sess_subagent_b", { messages: [
    { info: { role: "assistant", messageId: "cb-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", partId: "cb-1", text: "调研结论" }] },
  ] });
  toolResult(f, sessionId, "agent-call-4", "Agent", { description: "读图", subagent_type: "Explore" }, "看完了");
  t.mock.timers.tick(0); await flush();
  assert.equal(f.historyImageReads.length, 1, "the child's transcript is being read");

  await f.close();
  release(historyImagesOf("child-read", "zcode-artifact://sess_subagent_b/art-1"));
  await flush();
  assert.deepEqual(rowIds(f, "sess_subagent_b"), []);
});

test("composer option labels are padded past the width of any Paseo control row", () => {
  // Paseo's widest composer layout budgets 7px per code point of the selected
  // label, and only folds the setting into its Features sheet when that
  // layout does not fit: the setting alone has to be wider than the row.
  const padded = composerPillLabel("Skills 开");
  assert.equal(padded.replace(/\u200b/g, ""), "Skills 开", "the text a reader sees is unchanged");
  assert.ok(padded.startsWith("Skills 开"), "the padding trails the text, so nothing is inserted inside it");
  assert.equal(/^[\u200b]*$/.test(padded.slice("Skills 开".length)), true, "only zero-width spaces are added");
  assert.ok(Array.from(padded).length * 7 >= 4096, "wider than any control row: Paseo caps the composer at 820 CSS px");
  assert.equal(
    Array.from(composerPillLabel("Auto review")).length,
    Array.from(composerPillLabel("Skills 关")).length,
    "every option is the same length, whichever is selected",
  );
});
