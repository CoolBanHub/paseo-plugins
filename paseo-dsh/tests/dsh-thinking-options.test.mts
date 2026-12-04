import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderEvent,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.ts";

// dsh lists reasoning efforts per model: a `thought_level` option holds only
// the efforts of the model selected at the time, models without declared
// efforts have no such option, and the models that do start with an
// empty-valued "Provider default" entry. Paseo draws the composer's effort
// list from the catalog entry of the selected model, so discovery must read
// each model's own list instead of handing the default model's to all.

const noLog = () => undefined;

const DEEPSEEK = '["bai","deepseek-v4.1-flash"]';
const HY4 = '["bai","hy4-preview"]';
const QWEN4 = '["qwen4","qwen4"]';

// A fake dsh ACP agent whose reasoning-effort option follows the selected
// model. Values are the JSON-encoded [provider, model] pairs real dsh uses.
const mockAgentSource = `
const readline = require("node:readline");

const MODELS = {
  '["bai","deepseek-v4.1-flash"]': {
    name: "deepseek-v4.1-flash",
    efforts: [["", "Provider default"], ["off", "Off"], ["low", "Low"], ["high", "High"], ["max", "Max"]],
  },
  '["bai","hy4-preview"]': { name: "hy4-preview", efforts: null },
  '["qwen4","qwen4"]': {
    name: "qwen4",
    efforts: [["", "Provider default"], ["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]],
  },
};
const DEFAULT_MODEL = '["bai","deepseek-v4.1-flash"]';
const sessions = new Map();
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

function configOptions(session) {
  const options = [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: session.model,
    options: Object.entries(MODELS).map(([value, entry]) => ({ value, name: entry.name })),
  }];
  if (MODELS[session.model].efforts) {
    options.push({
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: session.effort,
      options: MODELS[session.model].efforts.map(([value, name]) => ({ value, name })),
    });
  }
  return options;
}

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined || message.id === null) return;
  const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  const fail = (text) => send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: text } });
  switch (message.method) {
    case "initialize":
      respond({
        protocolVersion: 1,
        agentInfo: { name: "mock-dsh", version: "test" },
        agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: [],
      });
      break;
    case "session/new": {
      const sessionId = "mock-" + (sessions.size + 1);
      sessions.set(sessionId, { model: DEFAULT_MODEL, effort: "" });
      respond({ sessionId, configOptions: configOptions(sessions.get(sessionId)) });
      break;
    }
    case "session/set_config_option": {
      const session = sessions.get(message.params?.sessionId);
      if (!session) { fail("unknown session"); break; }
      if (message.params?.configId === "model") {
        const model = MODELS[message.params?.value];
        if (!model) { fail("unknown model: " + message.params?.value); break; }
        session.model = message.params.value;
        // Like dsh: an effort the new model does not list falls back to its default.
        if (!model.efforts?.some(([value]) => value === session.effort)) session.effort = "";
      } else if (message.params?.configId === "reasoning_effort") {
        const model = MODELS[session.model];
        if (!model.efforts?.some(([value]) => value === message.params?.value)) {
          fail("Invalid params: unknown reasoning effort for " + model.name + ": " + message.params?.value);
          break;
        }
        session.effort = message.params.value;
      } else { fail("unknown config option: " + message.params?.configId); break; }
      respond({ configOptions: configOptions(session) });
      break;
    }
    case "session/close":
      respond({});
      break;
    case "session/list":
      respond({ sessions: [...sessions.keys()].map((sessionId) => ({ sessionId, cwd: "/tmp" })) });
      break;
    default:
      fail("Method not found: " + message.method);
  }
});

// The connector closing stdin ends this agent.
rl.on("close", () => process.exit(0));
`;

const home = mkdtempSync(join(tmpdir(), "dsh-thinking-test-"));
const presetPatchRoot = join(home, "web-presets");
const webProfileRoot = join(home, "profiles", "web");
const acpProfileRoot = join(home, "profiles", "acp");
for (const dir of [presetPatchRoot, webProfileRoot, acpProfileRoot]) mkdirSync(dir, { recursive: true });
const providerPatch = `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
        apiKeyEnv: BAI_API_KEY
`;
writeFileSync(join(acpProfileRoot, "cordis.patch.yml"), providerPatch);
writeFileSync(join(webProfileRoot, "cordis.patch.yml"), `${providerPatch}        models:
          - id: deepseek-v4.1-flash
`);
for (const preset of ["standard", "ptc", "minimal", "cordis"]) {
  writeFileSync(join(presetPatchRoot, `${preset}.patch.yml`), `# ${preset}\n`);
}
const mockAgent = join(home, "mock-dsh-models-agent.cjs");
writeFileSync(mockAgent, mockAgentSource);
process.env.DSH_BIN = mockAgent;
process.env.DSH_NODE_PATH = process.execPath;
process.env.PASEO_HOME = home;
process.env.DSH_HOME = home;
process.env.DSH_WEB_PRESET_ROOT = presetPatchRoot;
process.env.DSH_WEB_PROFILE_ROOT = webProfileRoot;
process.env.DSH_ACP_PROFILE_ROOT = acpProfileRoot;
test.after(() => rmSync(home, { recursive: true, force: true }));

async function openProvider() {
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
  return { connection, events };
}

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

test("discovery hands Paseo each model's own reasoning efforts", async () => {
  const { connection, events } = await openProvider();
  try {
    await connection.send({ type: "catalog", requestId: "catalog-1" });
    const event = await until(
      () => events.find((candidate) => candidate.type === "catalog" && candidate.requestId === "catalog-1"),
      "the catalog",
    );
    assert.ok(event.type === "catalog");
    const models = new Map(event.catalog.models.map((model) => [model.id, model]));
    assert.deepEqual(
      [...models.keys()],
      [DEEPSEEK, HY4, QWEN4],
      "every model dsh lists is discovered",
    );

    // Each model carries the efforts dsh lists for it, not the default model's.
    assert.deepEqual(
      models.get(QWEN4)?.thinkingOptions?.map((option) => option.id),
      ["off", "low", "medium", "high"],
    );
    assert.deepEqual(
      models.get(QWEN4)?.thinkingOptions?.map((option) => option.label),
      ["Off", "Low", "Medium", "High"],
    );
    assert.deepEqual(
      models.get(DEEPSEEK)?.thinkingOptions?.map((option) => option.id),
      ["off", "low", "high", "max"],
    );

    // A model that declares no efforts gets an empty list of its own: an
    // absent list would make Paseo fall back to the catalog-wide one.
    assert.deepEqual(models.get(HY4)?.thinkingOptions, []);
    assert.equal(models.get(HY4)?.defaultThinkingOptionId, undefined);

    // dsh's "Provider default" has the empty-string value Paseo rejects;
    // it stays out, and the empty current effort is re-pointed at "off".
    const everyOption = event.catalog.models.flatMap((model) => model.thinkingOptions ?? []);
    assert.equal(everyOption.some((option) => option.id === ""), false);
    assert.equal(models.get(QWEN4)?.defaultThinkingOptionId, "off");
    assert.equal(models.get(DEEPSEEK)?.defaultThinkingOptionId, "off");
    assert.equal(event.catalog.defaultModel, DEEPSEEK);
  } finally {
    await connection.close();
  }
});

test("a session follows the selected model's reasoning efforts", async () => {
  const { connection, events } = await openProvider();
  const configEvents = () => events.filter((event): event is Extract<ProviderEvent, { type: "session.config" }> =>
    event.type === "session.config");
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agent-1",
      history: "skip",
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: false, mode: "standard" },
    });
    await until(() => events.find((event) => event.type === "session.ready"), "session.ready");
    assert.deepEqual(
      configEvents().at(-1)?.config.thinkingOptions.map((option) => option.id),
      ["off", "low", "high", "max"],
      "the session opens on the default model's efforts",
    );

    // Switching the model replaces the list with the new model's.
    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "agent-1",
      changes: { model: QWEN4 },
    });
    await until(
      () => events.find((event) => event.type === "request.completed" && event.requestId === "configure-1"),
      "the model switch",
    );
    assert.deepEqual(
      configEvents().at(-1)?.config.thinkingOptions.map((option) => option.id),
      ["off", "low", "medium", "high"],
    );
    assert.equal(configEvents().at(-1)?.config.model, QWEN4);

    // An effort of the old list is refused by dsh; one of the new list sticks.
    await connection.send({
      type: "session.configure",
      requestId: "configure-2",
      sessionId: "agent-1",
      changes: { thinkingOption: "max" },
    });
    const refused = await until(
      () => events.find((event) => event.type === "request.failed" && event.requestId === "configure-2"),
      "the refused effort",
    );
    assert.match(JSON.stringify(refused), /unknown reasoning effort for qwen4: max/);
    await connection.send({
      type: "session.configure",
      requestId: "configure-3",
      sessionId: "agent-1",
      changes: { thinkingOption: "medium" },
    });
    await until(
      () => events.find((event) => event.type === "request.completed" && event.requestId === "configure-3"),
      "the accepted effort",
    );
    assert.equal(configEvents().at(-1)?.config.thinkingOption, "medium");
    assert.deepEqual(
      configEvents().at(-1)?.config.thinkingOptions.map((option) => option.id),
      ["off", "low", "medium", "high"],
      "the accepted effort is one of the list the session shows",
    );
  } finally {
    await connection.close();
  }
});
