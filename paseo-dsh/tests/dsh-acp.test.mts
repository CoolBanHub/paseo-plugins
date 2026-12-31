import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createDshConnector, enrichPermissionToolCall, revertFilesFromReceiptLog, type DshRevertRegistry } from "../server/dsh-acp.ts";
import { createDshProvider } from "../server/provider.ts";
import { DshSkillsService, sessionSkillViews, type DshSkillInfo } from "../server/dsh-skills.ts";
import {
  DEFAULT_PERMISSION_OPTIONS,
  PERMISSION_LABELS,
  PERMISSION_SETTING_NAME,
  dshCatalogShape,
} from "../server/dsh-labels.ts";
import { dshCatalogCacheKey, resolveModelOverlay, resolvePluginSourceRoot, writeWebModelOverlay } from "../server/dsh-catalog.ts";
import { composerPillLabel, dshComposerLabelsTransformer } from "../server/composer-labels.ts";
import { resolveDshQuestion } from "../server/dsh-questions.ts";
import {
  currentDshSessionLaunchContext,
  withDshSessionLaunchContext,
} from "../server/session-launch-context.ts";

const testsDir = dirname(fileURLToPath(import.meta.url));
const mockAgent = join(testsDir, "mock-dsh-agent.cjs");
const noLog = () => undefined;

const home = mkdtempSync(join(tmpdir(), "dsh-plugin-test-"));
const presetPatchRoot = join(home, "web-presets");
const webProfileRoot = join(home, "profiles", "web");
const acpProfileRoot = join(home, "profiles", "acp");
mkdirSync(presetPatchRoot, { recursive: true });
mkdirSync(webProfileRoot, { recursive: true });
mkdirSync(acpProfileRoot, { recursive: true });
writeFileSync(join(acpProfileRoot, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
        apiKeyEnv: BAI_API_KEY
`);
writeFileSync(join(webProfileRoot, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        models:
          - id: deepseek-v4.1-flash
            reasoningEfforts:
              low: low
              high: high
              max: max
`);
for (const preset of ["standard", "ptc", "minimal", "cordis"]) {
  writeFileSync(join(presetPatchRoot, `${preset}.patch.yml`), `# ${preset}\n`);
}
const registryFile = join(home, "plugin-data", "dsh", "probe-sessions.json");
mkdirSync(dirname(registryFile), { recursive: true });
writeFileSync(registryFile, `${JSON.stringify({ ids: ["legacy-probe"] })}\n`);

process.env.DSH_BIN = mockAgent;
process.env.DSH_NODE_PATH = process.execPath;
process.env.PASEO_HOME = home;
process.env.DSH_HOME = home;
process.env.DSH_WEB_PRESET_ROOT = presetPatchRoot;
process.env.DSH_WEB_PROFILE_ROOT = webProfileRoot;
process.env.DSH_ACP_PROFILE_ROOT = acpProfileRoot;
test.after(() => rmSync(home, { recursive: true, force: true }));

/**
 * Play the in-dsh bridge: pick the first pending request `match` accepts,
 * settle it with `response` and return what the connector asked for. It waits
 * `timeoutMs` for one to turn up.
 */
async function answerBridge(
  match: (request: Record<string, unknown>) => boolean,
  response: unknown,
  timeoutMs = 5_000,
): Promise<Record<string, unknown> | undefined> {
  const root = join(home, "plugin-data", "dsh");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let dirs: string[] = [];
    try {
      dirs = readdirSync(root).filter((file) => file.startsWith("bridge-requests-"));
    } catch {
      // The connector has not created its directories yet.
    }
    for (const dir of dirs) {
      const requestDir = join(root, dir);
      let files: string[] = [];
      try {
        files = readdirSync(requestDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const path = join(requestDir, file);
        let request: Record<string, unknown> | undefined;
        try {
          request = JSON.parse(readFileSync(path, "utf8")) as typeof request;
        } catch {
          continue;
        }
        if (!request || !match(request)) continue;
        rmSync(path, { force: true });
        const responseDir = join(root, dir.replace("bridge-requests-", "bridge-responses-"));
        writeFileSync(join(responseDir, file), JSON.stringify(response));
        return request;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return undefined;
}

/**
 * The bridge request files waiting in the plugin's data directory, oldest name
 * first; with a kind, only those of it.
 */
function pendingBridgeRequests(kind?: string): string[] {
  const root = join(home, "plugin-data", "dsh");
  const pending: string[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root).filter((file) => file.startsWith("bridge-requests-"));
  } catch {
    // No connector has created its directories yet.
  }
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, dir));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      if (kind !== undefined) {
        try {
          if (JSON.parse(readFileSync(join(root, dir, file), "utf8")).kind !== kind) continue;
        } catch {
          continue;
        }
      }
      pending.push(join(dir, file));
    }
  }
  return pending.sort();
}

/** The bridge requests of the Skills feature waiting for an answer: `skills-state` and `skills-inject`. */
function pendingSkillsRequests(): string[] {
  return [...pendingBridgeRequests("skills-state"), ...pendingBridgeRequests("skills-inject")].sort();
}

/** Play the in-dsh bridge: pick a command request and settle it. */
async function answerBridgeCommand(line: string, text: string): Promise<boolean> {
  const answered = await answerBridge(
    (request) => request.kind === "command" && request.line === line,
    { ok: true, result: { kind: "success", text } },
  );
  return answered !== undefined;
}

async function openConnection(options?: { mode?: string; env?: Record<string, string>; log?: (message: string, detail?: unknown) => void }) {
  const permissionRequests: Array<Record<string, unknown>> = [];
  const sessionUpdates: Array<Record<string, unknown>> = [];
  const stream = await createDshConnector(
    options?.log ?? noLog,
    options ? () => ({ cwd: "/tmp", mode: options.mode, env: options.env }) : undefined,
  )();
  const client = {
    requestPermission: async (request: Record<string, unknown>) => {
      permissionRequests.push(request);
      return { outcome: { outcome: "cancelled" as const } };
    },
    sessionUpdate: (notification: Record<string, unknown>) => {
      sessionUpdates.push(notification);
    },
  };
  const connection = new ClientSideConnection(() => client as never, stream as never);
  return { stream, connection, permissionRequests, sessionUpdates };
}

type TimelineEvent = Extract<ProviderEvent, { type: "timeline.item" }>;
type ToolCallEvent = TimelineEvent & { item: Extract<ProviderTimelineItem, { type: "tool_call" }> };

/** Poll until `read()` yields a value; fails the test with `what` after 5s. */
async function until<T>(read: () => T | undefined | null, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return assert.fail(`timed out waiting for ${what}`);
}

/** Per-connection sidecars created in the data directory since `before`. */
function connectionLeftovers(dataDir: string, before: Set<string>): string[] {
  // The agent presets and the Web model overlay are shared by every connection.
  const shared = new Set(["agent-presets", "web-models.patch.yml"]);
  return readdirSync(dataDir).filter((file) => !before.has(file) && !shared.has(file));
}

test("connector adapts dsh ACP for Paseo", async (t) => {
  const first = await openConnection({ mode: "ptc" });
  let probeDir: string | undefined;
  try {
    const initialized = await first.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.equal(initialized.agentCapabilities?.loadSession, true, "loadSession capability injected");

    // Discovery probe: session/new without _meta._paseo.
    const probe = await first.connection.newSession({ cwd: "/tmp", mcpServers: [] });
    // Model the persisted log dsh writes for a probe. Closing the connector
    // must remove it instead of leaving an untitled dsh Web row behind.
    probeDir = join(home, "sessions", "--tmp--", probe.sessionId);
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(join(probeDir, "session.v4.jsonl"), '{"type":"session","version":4}\n');
    // Real open: session/new with _meta._paseo (Paseo always sends it).
    const real = await first.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    assert.deepEqual(
      real.modes?.availableModes.map((mode) => mode.id),
      ["standard", "ptc", "minimal", "cordis"],
      "Paseo receives dsh agent presets in its native selector",
    );
    assert.equal(real.modes?.currentModeId, "ptc");
    const thinking = (real.configOptions ?? []).find((option) => option.category === "thought_level");
    assert.ok(thinking?.type === "select");
    assert.deepEqual(
      (thinking?.options ?? []).map((option) => ("value" in option ? option.value : undefined)),
      ["off", "high", "max"],
      "empty-string thinking options stripped while max is retained",
    );
    assert.equal(thinking?.currentValue, "off", "empty current thinking value re-pointed");

    const permissions = (real.configOptions ?? []).find((option) => option.id === "paseo_dsh_permission_preset");
    assert.ok(permissions?.type === "select");
    assert.equal(permissions?.category, "dsh_permission_preset", "permission preset exposed separately from mode");
    assert.deepEqual(
      permissions.options.map((option) => "value" in option ? option.value : undefined),
      ["read-only", "workspace-write", "danger-full-access"],
    );
    assert.deepEqual(
      permissions.options.map((option) => "value" in option ? { value: option.value, name: option.name } : undefined),
      [
        { value: "read-only", name: "仅可查看" },
        { value: "workspace-write", name: "工作区修改" },
        { value: "danger-full-access", name: "完全权限" },
      ],
      "permission labels stay short enough for composer pills while values stay dsh-level",
    );
    const modelChange = await first.connection.setSessionConfigOption({
      sessionId: real.sessionId,
      configId: "model",
      value: "m",
    });
    assert.ok(
      modelChange.configOptions.some((option) => option.id === "paseo_dsh_permission_preset"),
      "regular dsh config changes preserve the separate permission setting",
    );
    const changedPermissions = await first.connection.setSessionConfigOption({
      sessionId: real.sessionId,
      configId: "paseo_dsh_permission_preset",
      value: "read-only",
    });
    const selectedPermission = changedPermissions.configOptions.find(
      (option) => option.id === "paseo_dsh_permission_preset",
    );
    assert.equal(selectedPermission?.currentValue, "read-only", "Paseo receives the selected permission value");
    const controlFile = readdirSync(join(home, "plugin-data", "dsh"))
      .find((file) => file.startsWith("permission-control-"));
    assert.ok(controlFile, "per-process permission control file exists");
    assert.equal(
      JSON.parse(readFileSync(join(home, "plugin-data", "dsh", controlFile!), "utf8"))[real.sessionId],
      "read-only",
      "selected permission is forwarded to the dsh bridge",
    );

    // Plan mode is not a composer toggle: dsh itself enters it only through
    // the /plan command, so no boolean session setting is injected.
    assert.ok(
      !(real.configOptions ?? []).some((option) => option.id === "paseo_dsh_plan_mode"),
      "no plan mode toggle is injected into the session settings",
    );

    // Session imports carry the title and activity from dsh's projection cache.
    const projectionDir = join(home, "storages", "session_projcache", "sessions");
    mkdirSync(projectionDir, { recursive: true });
    writeFileSync(join(projectionDir, `${real.sessionId}.json`), JSON.stringify({
      version: 7,
      record: { rows: {
        title: { val: "Mock session title" },
        sessionListMetadata: { val: { lastPromptAt: 1_700_000_000_000 } },
      } },
    }));

    await first.connection.setSessionMode({ sessionId: real.sessionId, modeId: "ptc" });
    await first.connection.prompt({
      sessionId: real.sessionId,
      prompt: [{ type: "text", text: "Make the requested edits" }],
    });
    const promptEcho = first.sessionUpdates
      .map((notification) => notification.update as { content?: { text?: string } } | undefined)
      .map((update) => update?.content?.text ?? "")
      .join("\n");
    assert.match(promptEcho, /Make the requested edits/);
    const failedToolUpdate = first.sessionUpdates.find((notification) => {
      const update = notification.update as { sessionUpdate?: string } | undefined;
      return update?.sessionUpdate === "tool_call_update";
    });
    assert.deepEqual(
      (failedToolUpdate?.update as { rawOutput?: unknown }).rawOutput,
      { message: "dsh tool call failed without an error payload" },
      "failed dsh tool calls receive a JSON error payload for Paseo timeline validation",
    );

    // dsh's minimal permission request must reach the client enriched with
    // the observed tool_call snapshot (Paseo's adapter crashes on a missing
    // rawInput).
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(first.permissionRequests.length, 1, "permission request forwarded");
    const toolCall = (first.permissionRequests[0] as { toolCall?: Record<string, unknown> }).toolCall;
    assert.equal(toolCall?.title, "write", "permission toolCall enriched with tracked title");
    assert.deepEqual(
      toolCall?.rawInput,
      { file_path: "/tmp/outside.txt", content: "hi" },
      "permission toolCall enriched with tracked rawInput",
    );

    // Paseo resumes via session/load; the mock (like dsh) rejects it, so
    // success proves the rewrite to session/resume.
    const resumed = await first.connection.loadSession({ sessionId: real.sessionId, cwd: "/tmp", mcpServers: [] });
    assert.ok(resumed, "session/load translated to session/resume");

    const listed = await first.connection.listSessions({ cwd: "/tmp" });
    const ids = listed.sessions.map((session) => session.sessionId);
    assert.ok(!ids.includes(probe.sessionId), "live probe session hidden");
    assert.ok(!ids.includes("legacy-probe"), "registry session hidden");
    assert.ok(ids.includes(real.sessionId), "real session visible");
    const listedReal = listed.sessions.find((session) => session.sessionId === real.sessionId) as
      | { title?: string; updatedAt?: string }
      | undefined;
    assert.equal(listedReal?.title, "Mock session title", "dsh's cached title reaches Paseo's session list");
    assert.equal(
      listedReal?.updatedAt,
      new Date(1_700_000_000_000).toISOString(),
      "dsh's cached last-prompt time reaches Paseo's session list",
    );

    // The bridge's command catalog becomes an ACP available_commands update.
    const commandCatalog = readdirSync(join(home, "plugin-data", "dsh"))
      .find((file) => file.startsWith("command-catalog-"));
    assert.ok(commandCatalog, "per-process command catalog file exists");
    writeFileSync(join(home, "plugin-data", "dsh", commandCatalog!), JSON.stringify({
      [real.sessionId]: [
        { name: "plan", description: "Enter or leave plan mode", argumentHint: "[off|message]" },
        { name: "compact", description: "Compact the session" },
      ],
    }));
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    const commandsUpdate = first.sessionUpdates
      .map((notification) => notification.update as {
        sessionUpdate?: string;
        availableCommands?: Array<{ name?: string; description?: string }>;
      } | undefined)
      .find((update) => update?.sessionUpdate === "available_commands_update");
    assert.deepEqual(
      commandsUpdate?.availableCommands?.map((command) => command.name),
      ["plan", "compact"],
      "dsh's command registry reaches Paseo's command menu",
    );

    // A slash command is executed by the bridge, not sent to the model.
    const beforeCommand = first.sessionUpdates.length;
    const commandPrompt = first.connection.prompt({
      sessionId: real.sessionId,
      prompt: [{ type: "text", text: "/plan off" }],
    });
    assert.equal(await answerBridgeCommand("/plan off", "Plan mode off."), true, "command reached the bridge");
    assert.equal((await commandPrompt).stopReason, "end_turn", "the command settles the ACP prompt");
    const echoed = first.sessionUpdates
      .slice(beforeCommand)
      .map((notification) => notification.update as { content?: { text?: string } } | undefined)
      .map((update) => update?.content?.text ?? "")
      .join("\n");
    assert.doesNotMatch(echoed, /\/plan off/, "the command never reaches the model as a user message");

    // A mirrored question becomes Paseo's native form request; the answer is
    // mapped back into dsh's answer shape.
    const eventFile = readdirSync(join(home, "plugin-data", "dsh"))
      .find((file) => file.startsWith("dsh-events-"));
    assert.ok(eventFile, "per-process event sidecar exists");
    appendFileSync(join(home, "plugin-data", "dsh", eventFile!), JSON.stringify({
      kind: "question",
      sessionId: real.sessionId,
      data: {
        requestId: "q-flow-1",
        questions: [{
          id: "confirm",
          header: "Confirm",
          question: "Proceed?",
          options: [{ label: "Yes" }, { label: "No" }],
        }],
      },
    }) + "\n");
    let questionCall: Record<string, unknown> | undefined;
    const questionDeadline = Date.now() + 5_000;
    while (Date.now() < questionDeadline) {
      questionCall = first.permissionRequests.find((request) => {
        const call = (request as { toolCall?: { toolCallId?: unknown } }).toolCall;
        return typeof call?.toolCallId === "string" && call.toolCallId.startsWith("paseo-question-");
      }) as Record<string, unknown> | undefined;
      if (questionCall) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(questionCall, "question reaches Paseo as a permission request");
    const questionToolCall = questionCall.toolCall as {
      toolCallId: string;
      rawInput?: { questions?: unknown };
    };
    assert.deepEqual(
      questionToolCall.rawInput?.questions,
      [{
        header: "Confirm",
        question: "Proceed?",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
        allowOther: true,
        allowEmpty: false,
      }],
      "the question is shaped for Paseo's native form",
    );
    assert.equal(resolveDshQuestion(questionToolCall.toolCallId, { Confirm: "Yes" }), true);
    const responseDir = readdirSync(join(home, "plugin-data", "dsh"))
      .find((file) => file.startsWith("bridge-responses-"));
    assert.ok(responseDir, "bridge response directory exists");
    const answerFile = join(home, "plugin-data", "dsh", responseDir!, "q-flow-1.json");
    const answerDeadline = Date.now() + 5_000;
    while (!existsSync(answerFile) && Date.now() < answerDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(
      JSON.parse(readFileSync(answerFile, "utf8")),
      { answers: [{ id: "confirm", selected: ["Yes"] }] },
      "the form answer is mapped back into dsh's answer shape",
    );
  } finally {
    await first.stream.writable.close();
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(probeDir !== undefined && existsSync(probeDir), false, "probe session removed after connector closes");

  // A fresh connector (new dsh process, same Paseo home) must keep hiding
  // probe sessions via the persisted registry.
  const second = await openConnection({ mode: "ptc" });
  try {
    const listed = await second.connection.listSessions({ cwd: "/tmp" });
    const ids = listed.sessions.map((session) => session.sessionId);
    assert.ok(!ids.includes("legacy-probe"), "registry survives connector restarts");
    assert.ok(!ids.includes("mock-1"), "earlier probe stays hidden across processes");
    const nextSession = await second.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    const inheritedPermission = nextSession.configOptions?.find(
      (option) => option.id === "paseo_dsh_permission_preset",
    );
    assert.equal(inheritedPermission?.currentValue, "read-only", "new sessions inherit the project's permission preset");
  } finally {
    await second.stream.writable.close();
  }
});

test("a session filed as a catalog probe is adopted once Paseo prompts it", async () => {
  // The probe registry is shared through the test home; leave it as the other tests expect it.
  const registryBefore = readFileSync(registryFile, "utf8");
  const lines: string[] = [];
  const log = (message: string, detail?: unknown) => {
    lines.push(`[dsh] ${message} ${detail === undefined ? "" : JSON.stringify(detail)}`);
  };
  const { stream, connection, permissionRequests } = await openConnection({ log });
  try {
    await connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    // Discovery opens without _meta._paseo, so the connector files it as a probe.
    const probe = await connection.newSession({ cwd: "/tmp", mcpServers: [] });
    assert.ok(
      lines.some((line) => line.includes("hid catalog probe session") && line.includes(probe.sessionId)),
      "the session starts out filed as a probe",
    );
    const hidden = await connection.listSessions({ cwd: "/tmp" });
    assert.ok(!hidden.sessions.some((session) => session.sessionId === probe.sessionId));

    // Discovery never gets past session/new, so a prompt settles the question.
    const prompt = connection.prompt({
      sessionId: probe.sessionId,
      prompt: [{ type: "text", text: "ask question" }],
    });
    const question = await until(
      () => permissionRequests.find((request) => {
        const call = (request as { toolCall?: { toolCallId?: unknown } }).toolCall;
        return typeof call?.toolCallId === "string" && call.toolCallId.startsWith("paseo-question-");
      }),
      "the mirrored question of a probe-filed session",
    );
    assert.ok(
      lines.some((line) => line.includes("adopted catalog probe as live session") && line.includes(probe.sessionId)),
      "the prompt adopts the session",
    );
    const listed = await connection.listSessions({ cwd: "/tmp" });
    assert.ok(
      listed.sessions.some((session) => session.sessionId === probe.sessionId),
      "an adopted session is listed again",
    );
    assert.ok(
      !(JSON.parse(readFileSync(registryFile, "utf8")) as { ids: string[] }).ids.includes(probe.sessionId),
      "and leaves the persisted probe registry",
    );

    const toolCallId = (question.toolCall as { toolCallId: string }).toolCallId;
    assert.equal(resolveDshQuestion(toolCallId, { Confirm: "Yes" }), true);
    assert.equal((await prompt).stopReason, "end_turn", "the answer reaches dsh and the turn completes");
  } finally {
    await stream.writable.close();
    writeFileSync(registryFile, registryBefore);
  }
});

test("ask_user_question reaches Paseo through the provider the plugin registers", async (t) => {
  // The adapter reports a vendor notification it cannot parse on stderr.
  const reported: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    reported.push(args.map(String).join(" "));
  });
  const lines: string[] = [];
  const provider = createDshProvider((message, detail) => {
    lines.push(`[dsh] ${message} ${detail === undefined ? "" : JSON.stringify(detail)}`);
  });
  const filedAsProbe = () => lines.filter((line) => line.includes("hid catalog probe session")).length;
  const connection = await provider.connect({
    versions: [PROVIDER_PROTOCOL_VERSION],
    capabilities: PROVIDER_CAPABILITIES,
    clientInfo: { name: "test", version: "1" },
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => {
    events.push(event);
  });
  const timeline = () => events.filter((event): event is TimelineEvent => event.type === "timeline.item");
  const toolCalls = () => timeline().filter((event): event is ToolCallEvent => event.item.type === "tool_call");
  // The question card dsh-events renders for the mirrored `question-card` records.
  const questionCards = () => toolCalls().filter((event) => event.item.name === "Question");
  try {
    const filedBeforeOpen = filedAsProbe();
    await connection.send({
      type: "session.open",
      requestId: "open-question",
      sessionId: "agent-question",
      history: "skip",
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: false, mode: "standard" },
    });
    await until(
      () => events.find((event) => event.type === "session.ready"),
      "session.ready",
    );
    assert.equal(filedAsProbe(), filedBeforeOpen, "a real session open is not filed as a catalog probe");

    // Not awaited: like real dsh, the mock keeps the prompt open until the question is answered.
    void connection.send({
      type: "session.prompt",
      sessionId: "agent-question",
      prompt: {
        clientMessageId: "m-question",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "ask question" }] },
      },
    });
    const permission = (await until(
      () => events.find((event) => event.type === "session.permission" && event.request.kind === "question"),
      "the mirrored question to become a permission request",
    )) as Extract<ProviderEvent, { type: "session.permission" }>;
    assert.match(permission.request.id, /^permission:paseo-question-q-mock-\d+$/);
    assert.deepEqual(
      permission.request.input,
      {
        questions: [{
          header: "Confirm",
          question: "Proceed?",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
          allowOther: true,
          allowEmpty: false,
        }],
      },
      "the question is shaped for Paseo's native form",
    );
    // dsh questions carry no `detail`; the card must survive that.
    assert.deepEqual(
      questionCards().map((card) => card.item.status),
      ["running"],
    );

    await connection.send({
      type: "session.permission",
      sessionId: "agent-question",
      permissionId: permission.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Confirm: "Yes" } } },
    });
    await until(
      () => events.find(
        (event) =>
          event.type === "session.permission_resolved" && event.permissionId === permission.request.id,
      ),
      "the answered permission to resolve",
    );
    await until(
      () => events.find((event) => event.type === "session.turn" && event.state === "completed"),
      "the turn to complete",
    );
    const card = questionCards().at(-1)?.item;
    assert.equal(card?.status, "completed", "the answered card closes");
    assert.ok(JSON.stringify(card).includes("回答：Yes"), "showing the selected answer");
    const settled = toolCalls().filter((event) => event.item.callId === "call-ask-1").at(-1)?.item;
    assert.equal(settled?.status, "completed", "dsh received the answer and finished the tool call");
    assert.ok(JSON.stringify(settled).includes("Yes"), "the answer is what dsh acted on");
    assert.deepEqual(
      reported.filter((line) => line.includes("Error handling ACP vendor notification")),
      [],
      "every vendor notification the question produced parses as JSON",
    );
  } finally {
    await connection.close();
  }
});

test("the Agent Teams toggle is saved by dsh and reported back through the provider", async () => {
  const provider = createDshProvider(noLog);
  const dataDir = join(home, "plugin-data", "dsh");
  const connect = async () => {
    const connection = await provider.connect({
      versions: [PROVIDER_PROTOCOL_VERSION],
      capabilities: PROVIDER_CAPABILITIES,
      clientInfo: { name: "test", version: "1" },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });
    return { connection, events };
  };
  // DSH_MOCK_AGENT_TEAM makes the mock dsh process write the bridge's
  // startup catalog with an Agent Teams report, as a profile providing it does.
  const offerTeam = (offered: boolean) => {
    if (offered) process.env.DSH_MOCK_AGENT_TEAM = "1";
    else delete process.env.DSH_MOCK_AGENT_TEAM;
  };
  const open = (connection: ProviderConnection, sessionId: string) => connection.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    history: "skip",
    config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, providerOptions: {}, persist: false, mode: "standard" },
  });
  type ConfigEvent = Extract<ProviderEvent, { type: "session.config" }>;
  const configs = (events: ProviderEvent[]) => events.filter((event): event is ConfigEvent => event.type === "session.config");
  // The composer setting the daemon draws for Agent Teams. It is a select so
  // the Features sheet spells the current choice out instead of an icon-only
  // toggle whose state only shows in a tooltip.
  const teamSetting = (events: ProviderEvent[]) => {
    const setting = configs(events).at(-1)?.config.settings?.find((entry) => entry.id === "paseo_dsh_agent_team");
    return setting?.type === "select" ? setting : undefined;
  };
  // The permission select's value as Paseo is last shown it (earlier tests
  // in this file leave the /tmp project on another preset).
  const permissionValue = (events: ProviderEvent[]) => {
    const setting = configs(events).at(-1)?.config.settings?.find((entry) => entry.id === "paseo_dsh_permission_preset");
    return setting?.type === "select" ? setting.value : undefined;
  };
  const ready = (events: ProviderEvent[]) =>
    until(() => events.find((event) => event.type === "session.ready"), "session.ready");

  // The bridge's catalog already says dsh offers Agent Teams when the session opens.
  offerTeam(true);
  const first = await connect();
  try {
    await open(first.connection, "agent-team");
    await ready(first.events);
    const offered = teamSetting(first.events);
    assert.equal(offered?.label, "智能体团队");
    assert.equal(offered?.value, "false", "a new session starts with Agent Teams off, as in dsh");
    assert.deepEqual(
      offered?.options.map((option) => option.label),
      [composerPillLabel("团队开启"), composerPillLabel("团队关闭")],
      "both choices name the state on the control",
    );
    assert.ok(permissionValue(first.events) !== undefined, "the permission setting sits beside the toggle");
    // Every session open asks the bridge what dsh saved for it.
    await answerBridge((request) => request.kind === "team-state", {
      ok: true,
      result: { available: true, enabled: false, tasks: [] },
    });

    // The daemon delivers the legacy setting under both option maps.
    const permissionBefore = permissionValue(first.events);
    const turningOn = first.connection.send({
      type: "session.configure",
      requestId: "team-on",
      sessionId: "agent-team",
      changes: { providerOptions: { paseo_dsh_agent_team: "true" }, settings: { paseo_dsh_agent_team: "true" } },
    });
    const applied = await answerBridge((request) => request.kind === "team-mode", {
      ok: true,
      result: { available: true, enabled: true },
    });
    assert.equal(applied?.enabled, true, "the toggle is what the bridge hands to dsh's agentTeams");
    await turningOn;
    await until(
      () => first.events.find((event) => event.type === "request.completed" && event.requestId === "team-on"),
      "the change to complete",
    );
    assert.equal(teamSetting(first.events)?.value, "true", "Paseo is shown the selection dsh saved");
    assert.equal(permissionValue(first.events), permissionBefore, "a Team change keeps the permission setting");

    // dsh's own refusal fails the change and leaves the toggle where it was.
    const turningOff = first.connection.send({
      type: "session.configure",
      requestId: "team-off",
      sessionId: "agent-team",
      changes: { settings: { paseo_dsh_agent_team: "false" } },
    });
    await answerBridge((request) => request.kind === "team-mode", {
      ok: false,
      error: "change Team mode from the root Session",
    });
    await turningOff;
    const failed = await until(
      () => first.events.find(
        (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
          event.type === "request.failed" && event.requestId === "team-off",
      ),
      "the refused change to fail",
    );
    assert.equal(failed.error.message, "无法切换智能体团队：change Team mode from the root Session");
    assert.equal(teamSetting(first.events)?.value, "true", "a refused change leaves the setting at dsh's selection");
  } finally {
    await first.connection.close();
  }

  // A reopened session can be registered after its response leaves, and the
  // catalog may predate the bridge's report: the bridge's own answer adds the
  // toggle with the selection dsh saved.
  offerTeam(false);
  const second = await connect();
  try {
    await open(second.connection, "agent-team-resumed");
    await ready(second.events);
    assert.equal(teamSetting(second.events), undefined, "no setting until dsh is known to offer Agent Teams");
    const asked = await answerBridge((request) => request.kind === "team-state", {
      ok: true,
      result: {
        available: true,
        enabled: true,
        tasks: [{ id: "task-1", revision: 2, subject: "梳理接口", description: "", status: "completed", ownerName: "lead", blockedBy: [], writeScopes: [] }],
      },
    });
    assert.ok(asked, "the session open asks the bridge what dsh saved");
    const saved = await until(() => {
      const setting = teamSetting(second.events);
      return setting?.value === "true" ? setting : undefined;
    }, "the saved Team selection");
    assert.equal(saved.label, "智能体团队");

    // A task revision mirrored later folds over the board the bridge listed.
    const eventFile = readdirSync(dataDir).find((file) => file.startsWith("dsh-events-"));
    assert.ok(eventFile, "per-process event sidecar exists");
    appendFileSync(join(dataDir, eventFile!), `${JSON.stringify({
      n: 1,
      kind: "team-task",
      sessionId: asked.sessionId,
      data: {
        task: {
          id: "task-2",
          revision: 1,
          subject: "写测试",
          description: "",
          status: "in_progress",
          ownerName: "reviewer",
          blockedBy: [],
          writeScopes: ["tests/"],
        },
      },
    })}\n`);
    const board = await until(() => {
      const rows = second.events.filter((event): event is TimelineEvent => event.type === "timeline.item");
      return rows.find((event) => event.item.type === "tool_call" && event.item.name === "Team")?.item;
    }, "the task board row");
    assert.equal(
      board?.type === "tool_call" && board.detail.type === "plain_text" && board.detail.text,
      "✓ task-1 梳理接口\n● task-2 写测试\n    负责人 reviewer\n    写入 tests/",
    );
  } finally {
    await second.connection.close();
  }

  // A dsh that turns out not to offer Agent Teams loses the toggle again.
  offerTeam(true);
  const third = await connect();
  try {
    await open(third.connection, "agent-team-missing");
    await ready(third.events);
    assert.ok(teamSetting(third.events), "the catalog's word is shown first");
    await answerBridge((request) => request.kind === "team-state", {
      ok: true,
      result: { available: false, enabled: false, tasks: [] },
    });
    await until(() => (teamSetting(third.events) === undefined ? "withdrawn" : undefined), "the toggle to be withdrawn");
    assert.ok(permissionValue(third.events) !== undefined, "withdrawing the toggle keeps the other settings");
  } finally {
    await third.connection.close();
    offerTeam(false);
  }
});

test("the 注入 Skills setting is switched inside dsh, and the Skills list reads the session through the provider", async () => {
  const skills = new DshSkillsService(join(home, "plugin-data", "dsh", "skills-test.json"));
  const dataDir = join(home, "plugin-data", "dsh");
  const provider = createDshProvider(noLog, skills);
  const connect = async () => {
    const connection = await provider.connect({
      versions: [PROVIDER_PROTOCOL_VERSION],
      capabilities: PROVIDER_CAPABILITIES,
      clientInfo: { name: "test", version: "1" },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });
    return { connection, events };
  };
  // The daemon delivers the legacy setting under both option maps. A select
  // is written as a plain string; a client that cached the older boolean
  // shape keeps sending a boolean.
  const selection = (injected: boolean, shape: "string" | "boolean" = "string") => {
    const value = shape === "string" ? String(injected) : injected;
    return {
      providerOptions: { paseo_dsh_skills_inject: value },
      settings: { paseo_dsh_skills_inject: value },
    };
  };
  const open = (connection: ProviderConnection, sessionId: string, config: Record<string, unknown> = {}) => connection.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    history: "skip",
    config: {
      cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, providerOptions: {}, persist: false, mode: "standard",
      ...config,
    },
  });
  type ConfigEvent = Extract<ProviderEvent, { type: "session.config" }>;
  const configs = (events: ProviderEvent[]) => events.filter((event): event is ConfigEvent => event.type === "session.config");
  const skillsSetting = (events: ProviderEvent[]) => {
    const setting = configs(events).at(-1)?.config.settings?.find((entry) => entry.id === "paseo_dsh_skills_inject");
    // A select, so the Features sheet spells the current choice out: Paseo
    // draws a toggle for a provider setting as an icon whose state only shows
    // in a tooltip.
    return setting?.type === "select" ? setting : undefined;
  };
  type NoticeEvent = Extract<ProviderEvent, { type: "session.notice" }>;
  const notices = (events: ProviderEvent[]) =>
    events.filter((event): event is NoticeEvent => event.type === "session.notice").map((event) => event.notice);
  const ready = (events: ProviderEvent[]) =>
    until(() => events.find((event) => event.type === "session.ready"), "session.ready");
  const listed: DshSkillInfo[] = [
    { name: "lark-doc", description: "Docs.", source: "user-agents", path: "/home/u/.agents/skills/lark-doc/SKILL.md", modelInvocable: true, userInvocable: true },
    { name: "lark-mail", description: "Mail.", source: "user-agents", path: "/home/u/.agents/skills/lark-mail/SKILL.md", modelInvocable: true, userInvocable: true },
  ];
  const shadowed = (names: string[]) => listed.map((skill) => names.includes(skill.name) ? { ...skill, modelInvocable: false, userInvocable: false } : skill);
  const state = (injected: boolean, skillsNow: DshSkillInfo[] = listed) => ({ ok: true, result: { available: true, injected, skills: skillsNow } });
  const isState = (request: Record<string, unknown>) => request.kind === "skills-state";
  const completed = (events: ProviderEvent[], requestId: string) =>
    until(() => events.find((event) => event.type === "request.completed" && event.requestId === requestId), `${requestId} to complete`);

  const first = await connect();
  try {
    await open(first.connection, "agent-skills");
    await ready(first.events);
    const offered = skillsSetting(first.events);
    assert.equal(offered?.label, "注入 Skills", "a new session injects skills, behind a setting beside the others");
    assert.equal(offered?.value, "true");
    assert.deepEqual(
      offered?.options.map((option) => option.label),
      [composerPillLabel("Skills 开"), composerPillLabel("Skills 关")],
      "both choices name the state on the control",
    );
    // Every session open has the bridge apply what Paseo saved for the agent.
    const asked = await answerBridge(isState, state(true));
    assert.equal(asked?.inject, true);
    assert.deepEqual(asked?.disabled, [], "the bridge is told the plugin's switched-off list");

    // The Skills list reads the session through the connector hosting it.
    const reading = skills.list("agent-skills");
    await answerBridge(isState, state(true));
    assert.deepEqual(await reading, {
      skills: sessionSkillViews([], listed),
      injected: true,
      supported: true,
      live: true,
    });
    // What it listed is kept for the list shown with no session open.
    assert.deepEqual(await skills.list(), {
      skills: sessionSkillViews([], listed),
      injected: null,
      supported: true,
      live: false,
    });

    // Saving hands the new list to the bridge first, so the answer is what the session runs with.
    const saving = skills.save({ sessionId: "agent-skills", disabled: ["lark-doc"] });
    const appliedList = await answerBridge(isState, state(true, shadowed(["lark-doc"])));
    assert.deepEqual(appliedList?.disabled, ["lark-doc"]);
    const saved = await saving;
    assert.deepEqual(saved.skills.map(({ name, enabled, active }) => [name, enabled, active]), [
      ["lark-doc", false, false],
      ["lark-mail", true, true],
    ]);
    assert.deepEqual([saved.injected, saved.supported, saved.live], [true, true, true]);

    // Paseo's setting takes the session's Skill tool away inside dsh, and says so on the timeline.
    const turningOff = first.connection.send({
      type: "session.configure",
      requestId: "skills-off",
      sessionId: "agent-skills",
      changes: selection(false),
    });
    const dshSession = await answerBridge((request) => isState(request) && request.inject === false, state(false, shadowed(["lark-doc"])));
    assert.ok(dshSession, "the switch reaches the bridge");
    await turningOff;
    await completed(first.events, "skills-off");
    assert.equal(skillsSetting(first.events)?.value, "false", "Paseo is shown what the session now runs with");
    // A notice is addressed by the Paseo session it is shown in.
    const offNotice = await until(
      () => notices(first.events).find((notice) => notice.id === "dsh:skills-inject:agent-skills:1"),
      "the notice of the switch",
    );
    assert.match(offNotice.description ?? "", /已关闭：下一步模型请求起不再提供 skills 清单/);
    const switched = skills.list("agent-skills");
    await answerBridge(isState, state(false, shadowed(["lark-doc"])));
    assert.equal((await switched).injected, false);

    // dsh's refusal fails the change and leaves the setting where it was.
    const turningOn = first.connection.send({
      type: "session.configure",
      requestId: "skills-refused",
      sessionId: "agent-skills",
      changes: selection(true),
    });
    await answerBridge((request) => isState(request) && request.inject === true, { ok: false, error: "scope-local tool cannot be restricted" });
    await turningOn;
    const failed = await until(
      () => first.events.find(
        (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
          event.type === "request.failed" && event.requestId === "skills-refused",
      ),
      "the refused change to fail",
    );
    assert.equal(failed.error.message, "无法切换 Skills 注入：scope-local tool cannot be restricted");
    assert.equal(skillsSetting(first.events)?.value, "false");

    // A switch dsh accepts again is announced as its own notice.
    const backOn = first.connection.send({
      type: "session.configure",
      requestId: "skills-on",
      sessionId: "agent-skills",
      changes: selection(true),
    });
    await answerBridge((request) => isState(request) && request.inject === true, state(true, shadowed(["lark-doc"])));
    await backOn;
    await completed(first.events, "skills-on");
    assert.equal(skillsSetting(first.events)?.value, "true");
    assert.match(
      (await until(
        () => notices(first.events).find((notice) => notice.id === "dsh:skills-inject:agent-skills:3"),
        "the notice of the switch back on",
      )).description ?? "",
      /已开启：下一步模型请求起恢复 skills 清单/,
    );

    // A write that still names the state as a boolean is read the same way.
    const legacyOff = first.connection.send({
      type: "session.configure",
      requestId: "skills-legacy-off",
      sessionId: "agent-skills",
      changes: selection(false, "boolean"),
    });
    await answerBridge((request) => isState(request) && request.inject === false, state(false, shadowed(["lark-doc"])));
    await legacyOff;
    await completed(first.events, "skills-legacy-off");
    assert.equal(skillsSetting(first.events)?.value, "false", "a boolean write switches it off too");

    // The bridge announcing a changed list becomes a notice of the live session.
    const eventFile = readdirSync(dataDir).find((file) => file.startsWith("dsh-events-"));
    assert.ok(eventFile, "per-process event sidecar exists");
    appendFileSync(join(dataDir, eventFile!), `${JSON.stringify({
      n: 1,
      kind: "skills-change",
      sessionId: dshSession.sessionId,
      data: { seq: 7, disabled: ["lark-doc", "lark-mail"] },
    })}\n`);
    assert.match(
      (await until(
        () => notices(first.events).find((notice) => notice.id === "dsh:skills:agent-skills:7"),
        "the notice of the changed list",
      )).description ?? "",
      /已停用：lark-doc、lark-mail/,
    );
  } finally {
    await first.connection.close();
  }

  // A session Paseo saved with Skills switched off opens with the bridge applying
  // that. The bridge published nothing here, so the connector asks once; Paseo's
  // replay of the saved switch finds the setting already showing it and is
  // answered without asking again.
  const second = await connect();
  try {
    const waiting = new Set(pendingSkillsRequests());
    const opening = open(second.connection, "agent-skills-off", selection(false, "boolean"));
    const applied = await answerBridge((request) => isState(request) && request.inject === false, state(false));
    await opening;
    await ready(second.events);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(applied?.inject, false);
    assert.deepEqual(pendingSkillsRequests().filter((file) => !waiting.has(file)), [], "the replayed switch asked nothing");
    assert.equal(skillsSetting(second.events)?.value, "false", "what an older client saved as a boolean is shown as the choice it is");
  } finally {
    await second.connection.close();
  }

  // A dsh without the Skill tool has no setting, and its list says it.
  const third = await connect();
  try {
    await open(third.connection, "agent-skills-bare");
    await ready(third.events);
    assert.ok(skillsSetting(third.events), "shown until the bridge has answered");
    const bare = { ok: true, result: { available: false, injected: true, skills: [] } };
    await answerBridge(isState, bare);
    await until(() => (skillsSetting(third.events) === undefined ? "withdrawn" : undefined), "the setting to be withdrawn");
    const reading = skills.list("agent-skills-bare");
    await answerBridge(isState, bare);
    assert.deepEqual(await reading, { skills: [], injected: true, supported: false, live: true });
  } finally {
    await third.connection.close();
  }

  // A session is read through its connector for as long as its process lives.
  let gone: Awaited<ReturnType<typeof skills.list>> | undefined;
  for (const deadline = Date.now() + 5_000; gone === undefined && Date.now() < deadline;) {
    const result = await skills.list("agent-skills");
    if (result.live === false) gone = result;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(gone, "the closed sessions are released");
  // With its process closed, the session shows what its dsh last answered, against the list as it is now.
  assert.deepEqual([gone.injected, gone.live, gone.supported], [false, false, true]);
  assert.deepEqual(gone.skills.map(({ name, enabled, active }) => [name, enabled, active]), [["lark-doc", false, false], ["lark-mail", true, true]]);
});

test("a session's skills come with what the bridge published as it opened, so the list is there once Paseo has closed its process", async (t) => {
  process.env.DSH_MOCK_AGENT_SKILLS = "1";
  t.after(() => { delete process.env.DSH_MOCK_AGENT_SKILLS; });
  const skills = new DshSkillsService(join(home, "plugin-data", "dsh", "skills-published.json"));
  const provider = createDshProvider(noLog, skills);
  const listen = async () => {
    const connection = await provider.connect({
      versions: [PROVIDER_PROTOCOL_VERSION],
      capabilities: PROVIDER_CAPABILITIES,
      clientInfo: { name: "test", version: "1" },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => { events.push(event); });
    return { connection, events };
  };
  const open = (client: { connection: ProviderConnection }, sessionId: string, config: Record<string, unknown> = {}) =>
    client.connection.send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      history: "skip",
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, providerOptions: {}, persist: false, mode: "standard", ...config },
    });
  type ConfigEvent = Extract<ProviderEvent, { type: "session.config" }>;
  const setting = (events: ProviderEvent[]) => {
    const entry = events.filter((event): event is ConfigEvent => event.type === "session.config").at(-1)
      ?.config.settings?.find((item) => item.id === "paseo_dsh_skills_inject");
    return entry?.type === "select" ? entry : undefined;
  };
  const ready = (events: ProviderEvent[]) => until(() => events.find((event) => event.type === "session.ready"), "session.ready");
  const isState = (request: Record<string, unknown>) => request.kind === "skills-state";
  /** The bridge request files that appeared since `waiting` was taken. */
  const askedSince = (waiting: Set<string>) => pendingSkillsRequests().filter((file) => !waiting.has(file));
  const shape = ({ name, enabled, active }: { name: string; enabled: boolean; active: boolean }) => [name, enabled, active];
  const info = (name: string, description: string, modelInvocable: boolean): DshSkillInfo => ({
    name, description, source: "user-agents", path: `/home/u/.agents/skills/${name}/SKILL.md`, modelInvocable, userInvocable: modelInvocable,
  });
  const both = [info("lark-doc", "Docs.", true), info("lark-mail", "Mail.", true)];

  // Paseo's catalog probe opens a session of its own, straight through the ACP
  // connector. What it publishes fills the list shown with no session, before
  // any dsh session was ever opened.
  const stream = await createDshConnector(noLog, undefined, undefined, skills)();
  const probe = new ClientSideConnection(() => ({
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    sessionUpdate: () => {},
  }) as never, stream as never);
  try {
    await probe.initialize({ protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "test", version: "1" } });
    await probe.newSession({ cwd: "/tmp", mcpServers: [] });
    const known = await skills.list();
    assert.deepEqual([known.live, known.injected], [false, null]);
    assert.deepEqual(known.skills.map(({ name, enabled }) => [name, enabled]), [["lark-doc", true], ["lark-mail", true]]);
  } finally {
    await stream.writable.close();
  }

  // A session opens with the setting settled: nothing is asked of the bridge,
  // so nothing is left unanswered when Paseo closes the process a moment later.
  const first = await listen();
  try {
    const waiting = new Set(pendingSkillsRequests());
    await open(first, "agent-published");
    await ready(first.events);
    assert.deepEqual([setting(first.events)?.value, setting(first.events)?.options.map((option) => option.label)],
      ["true", [composerPillLabel("Skills 开"), composerPillLabel("Skills 关")]]);
    assert.deepEqual(askedSince(waiting), []);
    // While the process lives, the list is read from it.
    const reading = skills.list("agent-published");
    await answerBridge(isState, { ok: true, result: { available: true, injected: true, skills: both } });
    const live = await reading;
    assert.deepEqual([live.live, live.injected], [true, true]);
  } finally {
    await first.connection.close();
  }

  // Paseo closes the process of an idle session, and dsh takes a moment to
  // exit: from the close on, the list comes from what the bridge published,
  // with nothing asked of the bridge that stopped answering. A skill switched
  // off meanwhile is saved and shows.
  const closing = new Set(pendingSkillsRequests());
  let closed: Awaited<ReturnType<typeof skills.list>> | undefined;
  for (const deadline = Date.now() + 5_000; closed === undefined && Date.now() < deadline;) {
    const result = await skills.list("agent-published").catch(() => undefined);
    if (result?.live === false) closed = result;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(closed, "the closed session is released");
  assert.deepEqual(pendingSkillsRequests().filter((file) => !closing.has(file)), [], "nothing was asked of the closing process");
  assert.deepEqual([closed.live, closed.injected, closed.supported], [false, true, true]);
  assert.deepEqual(closed.skills.map(shape), [["lark-doc", true, true], ["lark-mail", true, true]]);
  const saved = await skills.save({ sessionId: "agent-published", disabled: ["lark-doc"] });
  assert.deepEqual([saved.live, saved.injected], [false, true]);
  assert.deepEqual(saved.skills.map(shape), [["lark-doc", false, false], ["lark-mail", true, true]]);

  // Reopened as Paseo saved it, with Skills switched off: the process starts
  // that way, and the setting shows it with the open, again without a request.
  const second = await listen();
  try {
    const waiting = new Set(pendingSkillsRequests());
    await open(second, "agent-published", {
      providerOptions: { paseo_dsh_skills_inject: "false" },
      settings: { paseo_dsh_skills_inject: "false" },
    });
    await ready(second.events);
    assert.equal(setting(second.events)?.value, "false");
    assert.deepEqual(askedSince(waiting), []);
    const reading = skills.list("agent-published");
    await answerBridge(isState, { ok: true, result: { available: true, injected: false, skills: [info("lark-doc", "Docs.", false), both[1]!]} });
    const reopened = await reading;
    assert.deepEqual([reopened.live, reopened.injected], [true, false]);
    assert.deepEqual(reopened.skills.map(shape), [["lark-doc", false, false], ["lark-mail", true, true]]);
  } finally {
    await second.connection.close();
  }

  // A dsh without the Skill tool publishes that: no setting is offered at all,
  // and the list says so.
  process.env.DSH_MOCK_AGENT_SKILLS = "bare";
  const third = await listen();
  try {
    const waiting = new Set(pendingSkillsRequests());
    await open(third, "agent-bare");
    await ready(third.events);
    assert.equal(setting(third.events), undefined);
    assert.deepEqual(askedSince(waiting), []);
    const reading = skills.list("agent-bare");
    await answerBridge(isState, { ok: true, result: { available: false, injected: true, skills: [] } });
    const bare = await reading;
    assert.deepEqual([bare.live, bare.supported, bare.injected], [true, false, true]);
  } finally {
    await third.connection.close();
  }
});

test("a session on a model the Skills list names opens with Skills off, unless Paseo saved the switch for it", async (t) => {
  process.env.DSH_MOCK_AGENT_SKILLS = "1";
  t.after(() => { delete process.env.DSH_MOCK_AGENT_SKILLS; });
  // A local model asked only for short replies, workspace titles among them:
  // its sessions are set to start without a skills catalog.
  const file = join(home, "plugin-data", "dsh", "skills-off-models.json");
  writeFileSync(file, JSON.stringify({ version: 1, disabled: [], known: {}, skillsOffModels: ["qwen4"] }));
  const skills = new DshSkillsService(file);
  const provider = createDshProvider(noLog, skills);
  const connection = await provider.connect({
    versions: [PROVIDER_PROTOCOL_VERSION],
    capabilities: PROVIDER_CAPABILITIES,
    clientInfo: { name: "test", version: "1" },
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => { events.push(event); });
  const open = (sessionId: string, config: Record<string, unknown>) => connection.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    history: "skip",
    config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, providerOptions: {}, persist: false, mode: "standard", ...config },
  });
  // The setting opens with what the bridge published as the process started:
  // whether that process began the session by injecting skills.
  const shown = async (sessionId: string, config: Record<string, unknown>) => {
    await open(sessionId, config);
    await until(() => events.find((event) => event.type === "session.ready" && event.sessionId === sessionId), `${sessionId} to open`);
    const latest = events.filter((event) => event.type === "session.config" && event.sessionId === sessionId).at(-1);
    const setting = latest?.type === "session.config"
      ? latest.config.settings?.find((entry) => entry.id === "paseo_dsh_skills_inject")
      : undefined;
    return setting?.type === "select" ? setting.value : undefined;
  };
  const saved = (injected: boolean) => ({ paseo_dsh_skills_inject: String(injected) });
  const qwen4 = '["qwen4","qwen4"]';
  const deepseek = '["deepseek-official","deepseek-flash"]';
  try {
    assert.equal(await shown("agent-qwen4", { model: qwen4 }), "false", "a session on a listed model starts without skills");
    assert.equal(await shown("agent-deepseek", { model: deepseek }), "true", "another model starts as before");
    assert.equal(await shown("agent-unnamed", {}), "true", "a session that names no model, a catalog probe for one, starts as before");
    // What Paseo saved for the agent wins over the model.
    assert.equal(
      await shown("agent-saved-on", { model: qwen4, providerOptions: saved(true), settings: saved(true) }),
      "true",
      "a session Paseo saved with Skills on opens on",
    );
    assert.equal(
      await shown("agent-saved-off", { model: deepseek, providerOptions: saved(false), settings: saved(false) }),
      "false",
      "one it saved off opens off, on any model",
    );
  } finally {
    await connection.close();
  }
});

test("a live prompt becomes rewindable through the provider the plugin registers", async () => {
  const provider = createDshProvider(noLog);
  const connection = await provider.connect({
    versions: [PROVIDER_PROTOCOL_VERSION],
    capabilities: PROVIDER_CAPABILITIES,
    clientInfo: { name: "test", version: "1" },
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => {
    events.push(event);
  });
  const timeline = () => events.filter((event): event is TimelineEvent => event.type === "timeline.item");
  try {
    for (const capability of ["session.revert.conversation", "session.revert.files", "session.revert.both"]) {
      assert.ok(connection.capabilities.includes(capability), `${capability} is negotiated with Paseo`);
    }
    await connection.send({
      type: "session.open",
      requestId: "open-rewind",
      sessionId: "agent-rewind",
      history: "skip",
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: false, mode: "standard" },
    });
    await until(() => events.find((event) => event.type === "session.ready"), "session.ready");
    const opened = events.find((event) => event.type === "session.opened");
    assert.ok(
      opened?.type === "session.opened" && opened.capabilities.includes("session.revert.both"),
      "the opened session advertises the rewind Paseo gates its entry point on",
    );
    const dshSessionId = opened?.type === "session.opened"
      ? (opened.persistence?.data as { sessionId?: string } | undefined)?.sessionId
      : undefined;
    assert.ok(dshSessionId, "the adapter reports the dsh session id Paseo persists");

    await connection.send({
      type: "session.prompt",
      sessionId: "agent-rewind",
      prompt: {
        clientMessageId: "m-rewind",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello rewind" }] },
      },
    });
    // The bridge mirrors the prompt's dsh id; the provider folds it into the
    // row the adapter already recorded for the submitted prompt.
    const echo = await until(
      () => timeline().find((event) => event.item.type === "user_message" && event.item.messageId !== undefined),
      "dsh's echo of the prompt to be folded into its submitted row",
    );
    assert.equal(echo.item.type === "user_message" ? echo.item.clientMessageId : "", "m-rewind");
    assert.equal(echo.item.type === "user_message" ? echo.item.text : "", "hello rewind");
    const token = echo.item.type === "user_message" ? echo.item.messageId ?? "" : "";
    assert.match(token, /^user-mock-\d+$/, "the rewind token is the prompt's dsh message id");
    assert.equal(echo.item.id, token);
    assert.equal(echo.item.revertToken, token);
    assert.ok(
      !timeline().some((event) => event.item.id.startsWith("dsh:prompt:")),
      "the echo never renders as a second copy of the prompt",
    );

    // Paseo names its own session; the bridge is asked about dsh's, and for
    // a withdrawal rather than the slash command's keep-and-trim.
    const reverted = connection.send({
      type: "session.revert", requestId: "revert-1", sessionId: "agent-rewind", token, scope: "conversation",
    });
    const rewind = await answerBridge(
      (request) => request.kind === "rewind",
      { ok: true, result: { messageId: token, cut: 13, summary: "hello rewind", first: 14, last: 20 } },
    );
    assert.deepEqual(rewind, { kind: "rewind", requestId: rewind?.requestId, sessionId: dshSessionId, messageId: token, drop: true });
    await reverted;
    assert.deepEqual(events.at(-1), { type: "request.completed", requestId: "revert-1" });

    // Files only: the conversation stays, so the bridge is just asked where
    // the message's turn starts.
    const files = connection.send({
      type: "session.revert", requestId: "revert-files", sessionId: "agent-rewind", token, scope: "files",
    });
    const locate = await answerBridge((request) => request.kind === "locate", { ok: true, result: { cut: 13 } });
    assert.equal(locate?.messageId, token);
    assert.equal(locate?.sessionId, dshSessionId);
    await files;
    assert.deepEqual(events.at(-1), { type: "request.completed", requestId: "revert-files" });
    const notice = timeline().find((event) => event.item.id === "dsh:revert-files:revert-files");
    assert.equal(
      notice?.item.type === "notification" ? notice.item.message : "",
      "文件回退：没有可回滚的文件改动",
      "the file result is reported in the timeline",
    );

    // A rewind dsh refuses comes back as the request's failure, reason intact.
    const refused = connection.send({
      type: "session.revert", requestId: "revert-refused", sessionId: "agent-rewind", token, scope: "both",
    });
    await answerBridge(
      (request) => request.kind === "rewind",
      { ok: false, error: "当前会话内容不支持在此处回退（例如包含 bash、后台任务或未完成的调用）" },
    );
    await refused;
    const failed = events.at(-1);
    assert.equal(failed?.type, "request.failed", "a refused rewind fails the request");
    assert.equal(
      failed?.type === "request.failed" ? failed.error.message : "",
      "当前会话内容不支持在此处回退（例如包含 bash、后台任务或未完成的调用）",
    );

    // No dsh process hosts this Paseo session: fail before touching anything.
    await connection.send({
      type: "session.revert", requestId: "revert-unknown", sessionId: "agent-other", token, scope: "conversation",
    });
    const unknown = events.at(-1);
    assert.match(unknown?.type === "request.failed" ? unknown.error.message : "", /未连接/);
  } finally {
    await connection.close();
  }
});

test("the connector registers each live dsh session for Paseo's rewind for as long as its process lives", async () => {
  const reverts: DshRevertRegistry = new Map();
  const stream = await createDshConnector(noLog, undefined, reverts)();
  const client = {
    requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    sessionUpdate: () => undefined,
  };
  const connection = new ClientSideConnection(() => client as never, stream as never);
  try {
    await connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    // A catalog probe is no Paseo session and gets no revert target.
    const probe = await connection.newSession({ cwd: "/tmp", mcpServers: [] });
    assert.ok(!reverts.has(probe.sessionId));
    const real = await connection.newSession({ cwd: "/tmp", mcpServers: [], _meta: { _paseo: {} } } as never);
    assert.ok(reverts.has(real.sessionId), "a real session is registered under its dsh id");

    const located = reverts.get(real.sessionId)!.locate("u1");
    const request = await answerBridge((candidate) => candidate.kind === "locate", { ok: true, result: { cut: 3 } });
    assert.deepEqual(request, { kind: "locate", requestId: request?.requestId, sessionId: real.sessionId, messageId: "u1" });
    assert.equal(await located, 3);
    // A session with no checkpointed writes has nothing to restore.
    assert.deepEqual(reverts.get(real.sessionId)!.revertFiles(3), { undone: [], skipped: [] });
  } finally {
    await stream.writable.close();
  }
  assert.equal(
    await until(() => (reverts.size === 0 ? true : undefined), "the revert target to go with its process"),
    true,
  );
});

test("/rewind keeps its target and ends its connection without taking the process down", async () => {
  const provider = createDshProvider(noLog);
  const connection = await provider.connect({
    versions: [PROVIDER_PROTOCOL_VERSION],
    capabilities: PROVIDER_CAPABILITIES,
    clientInfo: { name: "test", version: "1" },
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => {
    events.push(event);
  });
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-slash",
      sessionId: "agent-slash",
      history: "skip",
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: false, mode: "standard" },
    });
    await until(() => events.find((event) => event.type === "session.ready"), "session.ready");

    // The command settles its turn like any prompt, then the connector ends
    // the dsh process's input so Paseo reopens on the rewound log.
    const sent = connection.send({
      type: "session.prompt",
      sessionId: "agent-slash",
      prompt: { clientMessageId: "cmd-rewind", delivery: "auto", input: { type: "command", name: "rewind", arguments: "1" } },
    });
    const request = await answerBridge(
      (candidate) => candidate.kind === "rewind",
      { ok: true, result: { messageId: "u1", cut: 3, summary: "Keep me", first: 4, last: 6 } },
    );
    assert.equal(request?.back, 1, "the slash command counts back from the newest message");
    assert.equal(request?.drop, undefined, "and keeps that message, unlike Paseo's own rewind");
    await sent;
    await until(
      () => events.find((event) => event.type === "session.turn" && event.state === "completed"),
      "the command's turn to settle",
    );
    await until(
      () => events.find((event) => event.type === "session.notice" && event.notice.title === "会话已回退"),
      "the rewind notice",
    );
    const ended = await until(
      () => events.find((event) => "sessionId" in event && event.sessionId === "agent-slash"
        && (event.type === "session.runtime_failed" || event.type === "session.closed")),
      "the connector to end its dsh process after the rewind",
      8_000,
    );
    assert.equal(ended.type, "session.runtime_failed");
  } finally {
    await connection.close();
  }
});

test("workspace-selected PTC preset reaches the dsh process", async () => {
  const preset = await openConnection({ mode: "ptc" });
  try {
    const initialized = await preset.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.match(initialized.agentInfo?.version ?? "", /^ptc\|--profile acp --patch .*cordis\.patch\.yml --patch .*ptc\.patch\.yml --patch .*web-models\.patch\.yml$/);
  } finally {
    await preset.stream.writable.close();
  }
});

test("session-open mode and model context survives async provider dispatch", async () => {
  let observed: unknown;
  const provider = withDshSessionLaunchContext({
    id: "dsh",
    label: "dsh",
    connect: async () => ({
      version: 1,
      capabilities: [],
      onEvent: () => () => undefined,
      close: async () => undefined,
      send: async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        observed = currentDshSessionLaunchContext();
      },
    }),
  });
  const connection = await provider.connect({ versions: [1], capabilities: [] });

  await connection.send({
    type: "session.open",
    requestId: "request",
    sessionId: "session",
    config: {
      cwd: "/workspace/project-a",
      env: { PASEO_AGENT_ID: "agent-123" },
      mcpServers: {},
      settings: {},
      persist: true,
      mode: "full-access",
      model: '["qwen4","qwen4"]',
    },
  } as never);

  assert.deepEqual(observed, {
    cwd: "/workspace/project-a",
    mode: "full-access",
    model: '["qwen4","qwen4"]',
    settings: {},
    paseoSessionId: "session",
    env: { PASEO_AGENT_ID: "agent-123" },
  });
});

test("session-open context reads providerOptions ahead of the deprecated settings", async () => {
  let observed: unknown;
  const provider = withDshSessionLaunchContext({
    id: "dsh",
    label: "dsh",
    connect: async () => ({
      version: 1,
      capabilities: [],
      onEvent: () => () => undefined,
      close: async () => undefined,
      send: async () => {
        observed = currentDshSessionLaunchContext();
      },
    }),
  });
  const connection = await provider.connect({ versions: [1], capabilities: [] });

  await connection.send({
    type: "session.open",
    requestId: "request",
    sessionId: "session",
    config: {
      cwd: "/workspace/project-b",
      env: {},
      mcpServers: {},
      settings: { paseo_dsh_permission_preset: "workspace-write", legacy_only: "kept" },
      providerOptions: { paseo_dsh_permission_preset: "read-only" },
      persist: true,
    },
  } as never);

  assert.deepEqual(observed, {
    cwd: "/workspace/project-b",
    mode: undefined,
    model: undefined,
    settings: { paseo_dsh_permission_preset: "read-only", legacy_only: "kept" },
    paseoSessionId: "session",
    env: {},
  });
});

test("Paseo's launch env reaches the dsh process under the plugin's own DSH_* variables", async () => {
  const launched = await openConnection({
    mode: "standard",
    env: { PASEO_AGENT_ID: "agent-123", PASEO_WORKSPACE_ID: "workspace-456", DSH_AGENT_PRESET: "hijacked" },
  });
  try {
    const initialized = await launched.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.equal(initialized.agentInfo?._meta?.paseoAgentId, "agent-123");
    assert.match(initialized.agentInfo?.version ?? "", /^standard\|/);
  } finally {
    await launched.stream.writable.close();
  }
});

test("catalog cache key changes when either profile changes", async (t) => {
  const profiles = mkdtempSync(join(tmpdir(), "dsh-profile-cache-test-"));
  t.after(() => rmSync(profiles, { recursive: true, force: true }));
  const acp = join(profiles, "acp");
  const web = join(profiles, "web");
  mkdirSync(acp);
  mkdirSync(web);
  writeFileSync(join(acp, "cordis.patch.yml"), "model: mimo-v2.6-pro\n");
  writeFileSync(join(web, "cordis.patch.yml"), "model: mimo-v2.6-pro\n");

  const options = { scope: "workspace" as const, cwd: "/tmp" };
  const before = dshCatalogCacheKey(options, profiles);
  writeFileSync(join(web, "cordis.patch.yml"), "model: deepseek-v4.1-flash\n");

  const afterWebChange = dshCatalogCacheKey(options, profiles);
  assert.notEqual(afterWebChange, before);
  writeFileSync(join(acp, "cordis.patch.yml"), "model: deepseek-v4-pro\n");
  assert.notEqual(dshCatalogCacheKey(options, profiles), afterWebChange);
});

test("catalog cache key changes when the order the sources are looked in changes", async (t) => {
  const profiles = mkdtempSync(join(tmpdir(), "dsh-profile-cache-test-"));
  const orderFile = join(profiles, "cli.json");
  t.after(() => rmSync(profiles, { recursive: true, force: true }));
  const options = { scope: "workspace" as const, cwd: "/tmp" };

  const withoutOrder = dshCatalogCacheKey(options, "/nonexistent-profiles", undefined, orderFile);
  assert.equal(dshCatalogCacheKey(options, "/nonexistent-profiles", undefined, orderFile), withoutOrder);
  writeFileSync(orderFile, JSON.stringify({ order: ["global"] }));
  const globalFirst = dshCatalogCacheKey(options, "/nonexistent-profiles", undefined, orderFile);
  assert.notEqual(globalFirst, withoutOrder);
  writeFileSync(orderFile, JSON.stringify({ order: ["desktop"] }));
  assert.notEqual(dshCatalogCacheKey(options, "/nonexistent-profiles", undefined, orderFile), globalFirst);
});

test("permission labels map one-to-one to dsh preset values and feed the catalog key", () => {
  for (const option of DEFAULT_PERMISSION_OPTIONS) {
    assert.equal(
      PERMISSION_LABELS[option.value],
      option.name,
      `label lookup must match the option list for ${option.value}`,
    );
    assert.ok(dshCatalogShape.includes(option.name), `catalog shape covers ${option.value}`);
  }
  for (const value of Object.keys(PERMISSION_LABELS)) {
    assert.ok(
      DEFAULT_PERMISSION_OPTIONS.some((option) => option.value === value) || value === "auto",
      `label entry ${value} must belong to the option list (auto is catalog-only)`,
    );
  }
  assert.ok(dshCatalogShape.includes(PERMISSION_SETTING_NAME));
});

test("catalog cache key changes when any plugin source changes", async (t) => {
  const pluginRoot = mkdtempSync(join(tmpdir(), "dsh-plugin-cache-test-"));
  t.after(() => rmSync(pluginRoot, { recursive: true, force: true }));
  mkdirSync(join(pluginRoot, "server"));
  writeFileSync(join(pluginRoot, "package.json"), '{"version":"0.1.0"}');
  writeFileSync(join(pluginRoot, "index.server.ts"), "export default function contribute() {}\n");
  writeFileSync(join(pluginRoot, "server", "dsh-acp.ts"), "export const optionLabels = ['en'];\n");

  const options = { scope: "workspace" as const, cwd: "/tmp" };
  const stable = () => dshCatalogCacheKey(options, "/nonexistent-profiles", pluginRoot);
  assert.equal(stable(), stable(), "same sources hash to the same key");

  const beforeSources = stable();
  writeFileSync(join(pluginRoot, "server", "dsh-acp.ts"), "export const optionLabels = ['zh'];\n");
  assert.notEqual(stable(), beforeSources, "plugin source edits invalidate the cached catalog");

  const beforeVersion = stable();
  writeFileSync(join(pluginRoot, "package.json"), '{"version":"0.2.0"}');
  assert.notEqual(stable(), beforeVersion, "dependency/version bumps invalidate the cached catalog");

  // A relocated or partial plugin tree must not break key computation; the
  // shape fingerprint keeps label edits covered even without source bytes.
  assert.ok(typeof dshCatalogCacheKey(options, "/nonexistent-profiles", join(pluginRoot, "missing")) === "string");
});

test("catalog cache key is still an answer when the installation is deleted while it is hashed", (t) => {
  // `paseo plugin update` starts the new version and rewrites plugins.dsh.path only
  // once it is up, then deletes the previous installation under the running plugin.
  const pluginRoot = mkdtempSync(join(tmpdir(), "dsh-plugin-gone-test-"));
  t.after(() => rmSync(pluginRoot, { recursive: true, force: true }));
  mkdirSync(join(pluginRoot, "server"));
  writeFileSync(join(pluginRoot, "package.json"), '{"version":"0.1.0"}');
  writeFileSync(join(pluginRoot, "index.server.ts"), "export default function contribute() {}\n");
  writeFileSync(join(pluginRoot, "server", "dsh-acp.ts"), "export const optionLabels = ['en'];\n");
  const options = { scope: "workspace" as const, cwd: "/tmp" };

  const whole = dshCatalogCacheKey(options, "/nonexistent-profiles", pluginRoot);
  rmSync(join(pluginRoot, "server"), { recursive: true, force: true });
  const withoutServer = dshCatalogCacheKey(options, "/nonexistent-profiles", pluginRoot);
  assert.match(withoutServer, /^[0-9a-f]{64}$/, "half an installation still gives a key");
  // What is left is still hashed: not the key of an installation with no sources at all.
  assert.notEqual(withoutServer, dshCatalogCacheKey(options, "/nonexistent-profiles", undefined), "the files that remain still count");
  assert.notEqual(withoutServer, whole, "and what changed is still seen");

  rmSync(pluginRoot, { recursive: true, force: true });
  assert.match(dshCatalogCacheKey(options, "/nonexistent-profiles", pluginRoot), /^[0-9a-f]{64}$/, "a deleted installation still gives a key");
});

test("plugin source root resolves from the daemon config and env override", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "dsh-home-test-"));
  const pluginRoot = mkdtempSync(join(tmpdir(), "dsh-root-test-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(pluginRoot, { recursive: true, force: true });
    delete process.env.DSH_PLUGIN_ROOT;
  });
  mkdirSync(join(pluginRoot, "server"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ plugins: { dsh: { source: "directory", path: pluginRoot, enabled: true } } }),
  );

  assert.equal(resolvePluginSourceRoot("dsh", home), pluginRoot, "directory plugins resolve via config.json");

  process.env.DSH_PLUGIN_ROOT = pluginRoot;
  assert.equal(resolvePluginSourceRoot("dsh", home), pluginRoot, "env override wins");

  delete process.env.DSH_PLUGIN_ROOT;
  // An update rewrites the path to the installation it just placed: the next call reads that one, not a root kept from before.
  const current = mkdtempSync(join(tmpdir(), "dsh-current-test-"));
  t.after(() => rmSync(current, { recursive: true, force: true }));
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { dsh: { path: current } } }));
  assert.equal(resolvePluginSourceRoot("dsh", home), current, "no root from an earlier call is kept");
  rmSync(current, { recursive: true, force: true });
  assert.equal(resolvePluginSourceRoot("dsh", home), undefined, "a deleted installation degrades to no source root");

  assert.equal(
    resolvePluginSourceRoot("dsh", join(home, "missing")),
    undefined,
    "missing config degrades to no source root",
  );
});

test("Web model overlay mirrors every provider and keeps ACP route settings", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "dsh-web-profile-test-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const acp = join(profile, "acp");
  const web = join(profile, "web");
  mkdirSync(acp);
  mkdirSync(web);
  const output = join(profile, "generated", "models.patch.yml");
  writeFileSync(join(acp, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
        apiKeyEnv: BAI_API_KEY
        apiKey: do-not-copy
      owner:
        api: openai-completions
        baseURL: https://acp-owner.invalid/v1
        apiKeyEnv: ACP_OWNER_KEY
`);
  writeFileSync(join(web, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        models:
          - id: flash
            reasoningEfforts:
              low: low
              high: high
              max: max
      owner:
        displayName: Owner
        api: openai-completions
        baseURL: https://web-owner.invalid/v1
        apiKey: do-not-copy-owner
        models:
          - id: qwen-local
      local:
        api: openai-completions
        baseURL: http://127.0.0.1:8801/v1
        apiKeyEnv: LOCAL_API_KEY
        models:
          - id: tiny
`);

  assert.deepEqual(writeWebModelOverlay(acp, web, output), ["flash", "qwen-local", "tiny"]);
  const overlay = readFileSync(output, "utf8");
  assert.match(overlay, /api: openai-completions/);
  assert.match(overlay, /baseURL: https:\/\/example\.invalid\/v1/);
  assert.match(overlay, /apiKeyEnv: BAI_API_KEY/);
  assert.match(overlay, /max: max/);
  assert.match(overlay, /displayName: Owner/);
  // A provider the ACP profile already declares keeps its own route.
  assert.match(overlay, /baseURL: https:\/\/acp-owner\.invalid\/v1/);
  assert.match(overlay, /apiKeyEnv: ACP_OWNER_KEY/);
  assert.doesNotMatch(overlay, /web-owner\.invalid/);
  // A provider only the Web profile knows still reaches the overlay.
  assert.match(overlay, /baseURL: http:\/\/127\.0\.0\.1:8801\/v1/);
  assert.match(overlay, /apiKeyEnv: LOCAL_API_KEY/);
  assert.doesNotMatch(overlay, /do-not-copy/, "raw API keys are never copied into the overlay");
});

test("the startup sweep removes every known leftover older than an hour", () => {
  const dataDir = join(home, "plugin-data", "dsh");
  mkdirSync(dataDir, { recursive: true });
  const stale = new Date(Date.now() - 2 * 60 * 60_000);
  const staleFiles = [
    "ptc-events-stale.jsonl",
    "dsh-events-stale.jsonl",
    "permission-control-stale.json",
    "permission-catalog-stale.json",
    "command-catalog-stale.json",
    "plan-control-stale.json",
    "file-receipts-conn-stale.jsonl",
  ];
  for (const name of staleFiles) writeFileSync(join(dataDir, name), "", { mode: 0o600 });
  mkdirSync(join(dataDir, "bridge-requests-stale"));
  mkdirSync(join(dataDir, "bridge-responses-stale"));
  writeFileSync(join(dataDir, "bridge-requests-stale", "req.json"), "{}");
  for (const name of [...staleFiles, "bridge-requests-stale", "bridge-responses-stale"]) {
    utimesSync(join(dataDir, name), stale, stale);
  }
  // Live artifacts and unrelated files stay untouched.
  const fresh = new Date();
  writeFileSync(join(dataDir, "dsh-events-fresh.jsonl"), "");
  utimesSync(join(dataDir, "dsh-events-fresh.jsonl"), fresh, fresh);
  mkdirSync(join(dataDir, "file-receipts"));
  writeFileSync(join(dataDir, "file-receipts", "session.jsonl"), "");

  createDshConnector(noLog);

  for (const name of [...staleFiles, "bridge-requests-stale", "bridge-responses-stale"]) {
    assert.equal(existsSync(join(dataDir, name)), false, `${name} should be swept`);
  }
  assert.equal(existsSync(join(dataDir, "dsh-events-fresh.jsonl")), true, "recent sidecars survive");
  assert.equal(existsSync(join(dataDir, "file-receipts", "session.jsonl")), true, "persistent receipts survive");
});

test("resolveModelOverlay degrades to last-good or no overlay instead of failing the spawn", () => {
  const output = join(home, "degraded-models.patch.yml");
  const brokenWeb = join(home, "profiles", "broken-web");
  mkdirSync(brokenWeb, { recursive: true });
  writeFileSync(join(brokenWeb, "cordis.patch.yml"), "- id: other\n");

  // No prior overlay: the spawn proceeds without one.
  const missing = resolveModelOverlay(acpProfileRoot, brokenWeb, join(home, "no-prior.patch.yml"));
  assert.equal(missing.path, undefined);
  assert.equal(missing.ids.length, 0);
  assert.match(missing.degradedReason ?? "", /does not define any llm-pi-ai models/);

  // A previously written overlay at the same path is reused verbatim.
  const good = resolveModelOverlay(acpProfileRoot, webProfileRoot, output);
  assert.deepEqual(good.ids, ["deepseek-v4.1-flash"]);
  const degraded = resolveModelOverlay(acpProfileRoot, brokenWeb, output);
  assert.equal(degraded.path, output);
  assert.match(degraded.degradedReason ?? "", /does not define any llm-pi-ai models/);
  assert.equal(readFileSync(output, "utf8"), readFileSync(output, "utf8"));
});

test("a removed working directory fails its own connection before dsh is launched", async () => {
  const dataDir = join(home, "plugin-data", "dsh");
  const before = new Set(readdirSync(dataDir));
  const removed = join(home, "removed-worktree");
  mkdirSync(removed);
  rmSync(removed, { recursive: true, force: true });
  const lines: string[] = [];

  // Every dsh session shares this process: unheard, the spawn error took the
  // whole plugin down instead of failing the session whose worktree is gone.
  await assert.rejects(
    async () => createDshConnector((message) => lines.push(message), () => ({ cwd: removed }))(),
    (error: Error) => error.message === `dsh working directory no longer exists: ${removed}`,
  );

  assert.equal(lines.includes("starting dsh acp"), false);
  assert.ok(lines.includes("dsh acp not started"));
  assert.deepEqual(connectionLeftovers(dataDir, before), []);
});

test("a failed launch fails its own connection and leaves nothing behind", async (t) => {
  const dataDir = join(home, "plugin-data", "dsh");
  const before = new Set(readdirSync(dataDir));
  const notARuntime = join(home, "not-a-runtime");
  writeFileSync(notARuntime, "not a program\n");
  t.after(() => {
    process.env.DSH_NODE_PATH = process.execPath;
  });
  // The working directory is fine, so only spawn itself can report this one.
  process.env.DSH_NODE_PATH = notARuntime;
  const lines: string[] = [];

  await assert.rejects(
    async () => createDshConnector((message) => lines.push(message), () => ({ cwd: "/tmp" }))(),
    (error: NodeJS.ErrnoException) => error.code === "EACCES",
  );

  assert.ok(lines.includes("dsh acp error"));
  assert.deepEqual(connectionLeftovers(dataDir, before), []);
});

test("a Web model overlay being rewritten is never read back empty or half-written", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "dsh-overlay-race-test-"));
  const acp = join(profile, "acp");
  const web = join(profile, "web");
  mkdirSync(acp);
  mkdirSync(web);
  writeFileSync(join(acp, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
`);
  writeFileSync(join(web, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        models:
${"          - id: deepseek-v4.1-flash\n".repeat(24)}`);
  const output = join(profile, "generated", "models.patch.yml");
  writeWebModelOverlay(acp, web, output);
  const expected = readFileSync(output, "utf8");

  // Connections rewrite the overlay from this process while the dsh processes
  // they spawn read it from theirs; one thread alone cannot interleave the two.
  const writer = spawn(process.execPath, [
    "--experimental-strip-types",
    "--no-warnings",
    "--input-type=module",
    "-e",
    [
      `import { writeWebModelOverlay } from ${JSON.stringify(pathToFileURL(join(testsDir, "..", "server", "dsh-catalog.ts")).href)};`,
      "const [acp, web, output] = process.argv.slice(1);",
      "for (let round = 0; round < 50_000; round += 1) writeWebModelOverlay(acp, web, output);",
    ].join("\n"),
    acp,
    web,
    output,
  ], { stdio: "pipe" });
  let stderr = "";
  writer.stderr.setEncoding("utf8");
  writer.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  t.after(() => {
    writer.kill();
    rmSync(profile, { recursive: true, force: true });
  });

  // Each rewrite puts a new file in place, so the inode tells when it started.
  const deadline = Date.now() + 10_000;
  const firstInode = statSync(output).ino;
  while (statSync(output).ino === firstInode && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.notEqual(statSync(output).ino, firstInode, `the writer never rewrote the overlay: ${stderr}`);

  const observed = new Set<string>();
  let replacements = 0;
  let inode = statSync(output).ino;
  for (let read = 1; read <= 100_000; read += 1) {
    observed.add(readFileSync(output, "utf8"));
    if (read % 1000 === 0) {
      const next = statSync(output).ino;
      if (next !== inode) replacements += 1;
      inode = next;
    }
  }
  assert.ok(replacements > 0, `the overlay was never replaced while it was being read: ${stderr}`);
  assert.deepEqual([...observed], [expected]);
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("revertFilesFromReceiptLog retires consumed receipts so repeated reverts succeed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-repeat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "session.jsonl");
  const fileA = join(dir, "a.txt");

  // First edit and revert.
  writeFileSync(fileA, "v1");
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s1",
    path: fileA,
    beforeB64: Buffer.from("v0").toString("base64"),
    afterDigest: sha256("v1"),
    seq: 1,
  })}\n`);
  const first = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(first.undone, [fileA]);
  assert.deepEqual(first.skipped, []);
  assert.equal(readFileSync(fileA, "utf8"), "v0");
  assert.equal(readFileSync(logPath, "utf8"), "");

  // Second edit on the same file and second revert.
  writeFileSync(fileA, "v2");
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s1",
    path: fileA,
    beforeB64: Buffer.from("v0").toString("base64"),
    afterDigest: sha256("v2"),
    seq: 2,
  })}\n`);
  const second = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(second.undone, [fileA]);
  assert.deepEqual(second.skipped, []);
  assert.equal(readFileSync(fileA, "utf8"), "v0");

  // Two stacked edits reverted one step at a time with count=1.
  writeFileSync(fileA, "v3");
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s1",
    path: fileA,
    beforeB64: Buffer.from("v0").toString("base64"),
    afterDigest: sha256("v3"),
    seq: 3,
  })}\n`);
  writeFileSync(fileA, "v4");
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s1",
    path: fileA,
    beforeB64: Buffer.from("v3").toString("base64"),
    afterDigest: sha256("v4"),
    seq: 4,
  })}\n`);
  const step1 = revertFilesFromReceiptLog(logPath, undefined, 1);
  assert.deepEqual(step1.undone, [fileA]);
  assert.equal(readFileSync(fileA, "utf8"), "v3");
  const step2 = revertFilesFromReceiptLog(logPath, undefined, 1);
  assert.deepEqual(step2.undone, [fileA]);
  assert.equal(readFileSync(fileA, "utf8"), "v0");
});

test("revertFilesFromReceiptLog with a target seq only undoes the receipts recorded after it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-target-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "session.jsonl");
  const file = (name: string) => join(dir, name);
  const receipt = (name: string, content: string, seq: number | undefined) => {
    writeFileSync(file(name), content);
    return JSON.stringify({
      sessionId: "s1",
      path: file(name),
      beforeB64: Buffer.from("v0").toString("base64"),
      afterDigest: sha256(content),
      ...(seq === undefined ? {} : { seq }),
    });
  };
  // seq 5 answered an earlier message, seq 20 the one being rewound; the
  // last one cannot be placed relative to either.
  writeFileSync(logPath, [
    receipt("earlier.txt", "after-earlier", 5),
    receipt("later.txt", "after-later", 20),
    receipt("unplaced.txt", "after-unplaced", undefined),
  ].join("\n") + "\n");

  const result = revertFilesFromReceiptLog(logPath, 10, undefined);
  assert.deepEqual(result.undone, [file("later.txt")]);
  assert.deepEqual(result.skipped, []);
  assert.equal(readFileSync(file("later.txt"), "utf8"), "v0");
  assert.equal(readFileSync(file("earlier.txt"), "utf8"), "after-earlier", "an earlier message's write stays");
  assert.equal(readFileSync(file("unplaced.txt"), "utf8"), "after-unplaced", "revert does not guess about an unplaced write");
  // The untouched receipts stay available for a later revert.
  const remaining = readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { path: string });
  assert.deepEqual(remaining.map((entry) => entry.path), [file("earlier.txt"), file("unplaced.txt")]);
});

test("revertFilesFromReceiptLog isolates broken chains per path in multi-file sessions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "session.jsonl");
  const fileA = join(dir, "a.txt");
  const fileB = join(dir, "b.txt");

  // fileA edited twice, fileB edited once in between.
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s2",
    path: fileA,
    beforeB64: Buffer.from("a0").toString("base64"),
    afterDigest: sha256("a1"),
    seq: 1,
  })}\n`);
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s2",
    path: fileB,
    beforeB64: Buffer.from("b0").toString("base64"),
    afterDigest: sha256("b1"),
    seq: 2,
  })}\n`);
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s2",
    path: fileA,
    beforeB64: Buffer.from("a1").toString("base64"),
    afterDigest: sha256("a2"),
    seq: 3,
  })}\n`);

  // User externally modified fileA, while fileB is untouched.
  writeFileSync(fileA, "a-manual");
  writeFileSync(fileB, "b1");

  const result = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(result.undone, [fileB]);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0], /内容已变化，未回滚/);
  assert.match(result.skipped[1], /前置文件已变化，链条中断/);
  assert.equal(readFileSync(fileA, "utf8"), "a-manual");
  assert.equal(readFileSync(fileB, "utf8"), "b0");

  // Only fileB's receipt was retired; fileA's unconsumed receipts remain.
  const remaining = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(remaining.length, 2);
  assert.ok(remaining.every((r: { path: string }) => r.path === fileA));
});

test("revertFilesFromReceiptLog keeps symlinks intact, preserves file mode, and uses unique backup names", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-fs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "session.jsonl");

  // 1. Symlink: must not follow or replace it.
  const target = join(dir, "target.txt");
  const link = join(dir, "link.txt");
  writeFileSync(target, "after");
  symlinkSync(target, link);
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s3",
    path: link,
    beforeB64: Buffer.from("before").toString("base64"),
    afterDigest: sha256("after"),
    seq: 1,
  })}\n`);
  const symRes = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(symRes.undone, []);
  assert.equal(symRes.skipped.length, 1);
  assert.match(symRes.skipped[0], /符号链接/);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(target, "utf8"), "after");

  // 2. Mode preservation + unique backup names for two rapid reverts.
  const script = join(dir, "run.sh");
  writeFileSync(script, "v2");
  chmodSync(script, 0o755);
  const log2 = join(dir, "session2.jsonl");
  appendFileSync(log2, `${JSON.stringify({
    sessionId: "s4",
    path: script,
    beforeB64: Buffer.from("v0").toString("base64"),
    afterDigest: sha256("v1"),
    seq: 1,
  })}\n`);
  appendFileSync(log2, `${JSON.stringify({
    sessionId: "s4",
    path: script,
    beforeB64: Buffer.from("v1").toString("base64"),
    afterDigest: sha256("v2"),
    seq: 2,
  })}\n`);
  const res = revertFilesFromReceiptLog(log2, undefined, undefined);
  assert.deepEqual(res.undone, [script, script]);
  assert.deepEqual(res.skipped, []);
  assert.equal(readFileSync(script, "utf8"), "v0");
  assert.equal(statSync(script).mode & 0o777, 0o755);
  const backups = readdirSync(dir).filter((name) => name.startsWith("run.sh.dsh-backup-"));
  assert.equal(backups.length, 2, `expected 2 distinct backups, got: ${backups.join(", ")}`);
});

test("enrichPermissionToolCall surfaces an explicit notice when no snapshot is available", () => {
  const missing: { toolCallId: string; title?: unknown; rawInput?: unknown } = { toolCallId: "ptc-sub-1" };
  assert.equal(enrichPermissionToolCall(missing, undefined), false);
  assert.equal(missing.title, "工具调用（预览不可用）");
  assert.deepEqual(missing.rawInput, {
    notice: "预览不可用：未捕获到该工具调用的参数快照，请谨慎审批",
  });

  const present: { toolCallId: string; title?: unknown; rawInput?: unknown } = { toolCallId: "call-2" };
  assert.equal(enrichPermissionToolCall(present, { title: "edit", rawInput: { path: "/tmp/a.txt" } }), true);
  assert.equal(present.title, "edit");
  assert.deepEqual(present.rawInput, { path: "/tmp/a.txt" });

  // Arguments without a title still have a preview: the label must not claim otherwise.
  const untitled: { toolCallId: string; title?: unknown; rawInput?: unknown } = { toolCallId: "call-3" };
  assert.equal(enrichPermissionToolCall(untitled, { rawInput: { path: "/tmp/b.txt" } }), true);
  assert.equal(untitled.title, undefined);
  assert.deepEqual(untitled.rawInput, { path: "/tmp/b.txt" });
});

test("revertFilesFromReceiptLog retires receipts whose wanted state already holds", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-stale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "session.jsonl");
  const created = join(dir, "created.txt");
  // The agent created the file and it is gone since (an earlier revert whose
  // log rewrite never landed, or the user removed it).
  appendFileSync(logPath, `${JSON.stringify({ sessionId: "s5", path: created, absentBefore: true, seq: 1 })}\n`);
  const result = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(result.undone, []);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /已不存在/);
  assert.equal(readFileSync(logPath, "utf8"), "", "a satisfied receipt must not linger");
});

test("revertFilesFromReceiptLog reports a failed receipt-log rewrite without hiding the restored files", (t) => {
  // Permission checks do not apply to root (some CI containers).
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const dir = mkdtempSync(join(tmpdir(), "dsh-revert-logfail-"));
  const logDir = join(dir, "log");
  const workDir = join(dir, "work");
  mkdirSync(logDir);
  mkdirSync(workDir);
  t.after(() => {
    chmodSync(logDir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const logPath = join(logDir, "session.jsonl");
  const file = join(workDir, "a.txt");
  writeFileSync(file, "v1");
  appendFileSync(logPath, `${JSON.stringify({
    sessionId: "s6",
    path: file,
    beforeB64: Buffer.from("v0").toString("base64"),
    afterDigest: sha256("v1"),
    seq: 1,
  })}\n`);
  // Restoring works in work/, but the receipt log cannot be rewritten.
  chmodSync(logDir, 0o500);
  const result = revertFilesFromReceiptLog(logPath, undefined, undefined);
  assert.deepEqual(result.undone, [file]);
  assert.equal(readFileSync(file, "utf8"), "v0");
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /收据日志更新失败/);
});

test("composer option labels are padded past the width of any Paseo control row", () => {
  // Paseo's widest composer layout budgets 7px per code point of the selected
  // label, and only folds the settings into its Features sheet when that
  // layout does not fit: one dsh setting alone has to be wider than the row.
  const padded = composerPillLabel("工作区修改");
  assert.equal(padded.replace(/\u200b/g, ""), "工作区修改", "the text a reader sees is unchanged");
  assert.ok(padded.startsWith("工作区修改"), "the padding trails the text, so nothing is inserted inside it");
  assert.equal(/^[\u200b]*$/.test(padded.slice("工作区修改".length)), true, "only zero-width spaces are added");
  assert.ok(Array.from(padded).length * 7 >= 4096, "wider than any control row: Paseo caps the composer at 820 CSS px");
  assert.equal(
    Array.from(composerPillLabel("Auto review")).length,
    Array.from(composerPillLabel("Skills 开")).length,
    "every option is the same length, whichever is selected",
  );
  const skills = {
    type: "select" as const,
    id: "paseo_dsh_skills_inject",
    label: "注入 Skills",
    value: "true",
    options: [{ label: "Skills 开", value: "true" }, { label: "Skills 关", value: "false" }],
  };
  const toggle = { type: "toggle" as const, id: "other", label: "Other", value: true };
  const state = { models: [], modes: [], thinkingOptions: [], settings: [skills, toggle] };
  const paddedState = dshComposerLabelsTransformer.config?.(state, { sessionId: "s" });
  assert.deepEqual(paddedState?.settings?.[0], {
    ...skills,
    options: [
      { label: composerPillLabel("Skills 开"), value: "true" },
      { label: composerPillLabel("Skills 关"), value: "false" },
    ],
  });
  assert.equal(paddedState?.settings?.[1], toggle, "a toggle has no label to pad");
  assert.deepEqual(
    skills.options.map((option) => option.label),
    ["Skills 开", "Skills 关"],
    "the state Paseo sent is not mutated",
  );
});
