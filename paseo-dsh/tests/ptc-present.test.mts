import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { createDshConnector } from "../server/dsh-acp.ts";
import {
  DSH_PTC_CALL_METHOD,
  DSH_PTC_RESULT_METHOD,
  dshPtcTimelineUpdates,
} from "../server/ptc-present.ts";
import {
  DSH_TOOL_CALL_METHOD,
  DSH_TOOL_RESULT_METHOD,
  dshToolDetail,
  dshToolTimelineUpdates,
} from "../server/tool-present.ts";
import { dshImageObjectPath, loadDshImage } from "../server/dsh-images.ts";
import { dshImageItemDataSchema } from "../shared/dsh-images.ts";

// PTC sub-call presentation: the connector mirrors dsh's internal
// tool/ptc-dispatch events out of the spawned process and re-emits them as
// vendor notifications; the transformer maps each onto a native Paseo
// timeline row (Shell / Edit / todo, like the ZCode provider). Standard tool
// calls take the same route off the ACP wire, images included.

const testsDir = dirname(fileURLToPath(import.meta.url));
const mockAgent = join(testsDir, "mock-dsh-agent.cjs");
const noLog = () => undefined;

const home = mkdtempSync(join(tmpdir(), "dsh-ptc-test-"));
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
`);
for (const preset of ["standard", "ptc", "minimal", "cordis"]) {
  writeFileSync(join(presetPatchRoot, `${preset}.patch.yml`), `# ${preset}\n`);
}
process.env.DSH_BIN = mockAgent;
process.env.DSH_NODE_PATH = process.execPath;
process.env.PASEO_HOME = home;
process.env.DSH_HOME = home;
process.env.DSH_WEB_PRESET_ROOT = presetPatchRoot;
process.env.DSH_WEB_PROFILE_ROOT = webProfileRoot;
process.env.DSH_ACP_PROFILE_ROOT = acpProfileRoot;
test.after(() => rmSync(home, { recursive: true, force: true }));

type PtcNotification = { method: string; params: Record<string, unknown> };

async function openConnection(mode = "ptc") {
  const ptcNotifications: PtcNotification[] = [];
  const toolNotifications: PtcNotification[] = [];
  const sessionUpdates: Array<Record<string, unknown>> = [];
  const stream = await createDshConnector(noLog, () => ({ cwd: "/tmp", mode }))();
  // Paseo's adapter diverts non-ACP notification methods to the plugin's
  // transformers before the SDK connection; mirror that routing here so the
  // SDK never observes dsh/* messages, and keep them for assertions.
  const readable = stream.readable.pipeThrough(
    new TransformStream<AcpStreamMessage, AcpStreamMessage>({
      transform(message, controller) {
        if ("method" in message && !("id" in message)) {
          if (message.method.startsWith("dsh/ptc/")) {
            ptcNotifications.push({
              method: message.method,
              params: (message.params ?? {}) as Record<string, unknown>,
            });
            return;
          }
          if (message.method.startsWith("dsh/tool/")) {
            toolNotifications.push({
              method: message.method,
              params: (message.params ?? {}) as Record<string, unknown>,
            });
            return;
          }
        }
        controller.enqueue(message);
      },
    }),
  );
  const client = {
    requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    sessionUpdate: (notification: Record<string, unknown>) => {
      sessionUpdates.push(notification);
    },
  };
  const connection = new ClientSideConnection(
    () => client as never,
    { writable: stream.writable, readable } as never,
  );
  return { stream, connection, ptcNotifications, toolNotifications, sessionUpdates };
}

async function waitForPtcRecords(notifications: PtcNotification[], count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (notifications.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Paseo's adapter reads a vendor notification's params as JSON, and a single
 * property left `undefined` makes it drop the whole notification: the tool's
 * settled row never arrives. The connector is checked against that rule here,
 * because the SDK's own check only runs in the composed provider.
 */
function assertJsonParams(notifications: readonly PtcNotification[]): void {
  for (const notification of notifications) {
    assert.doesNotThrow(() => z.json().parse(notification.params), `${notification.method} params are JSON`);
  }
}

test("PTC sub-calls reach Paseo as detailed timeline rows", async () => {
  const conn = await openConnection();
  try {
    await conn.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    // The bridge plugin mounted into every dsh spawn must carry the PTC tap.
    const bridgeSource = readFileSync(
      join(home, "plugin-data", "dsh", "agent-presets", "agent-preset-bridge.js"),
      "utf8",
    );
    assert.match(bridgeSource, /DSH_PTC_EVENT_FILE/);
    assert.match(bridgeSource, /tool\/ptc-dispatch/);
    assert.match(bridgeSource, /user-questions\/request/);
    assert.match(bridgeSource, /llm\/retry/);
    assert.match(bridgeSource, /compaction\/start/);
    assert.match(bridgeSource, /job\/registered/);
    assert.match(bridgeSource, /subagent\/start/);
    assert.match(bridgeSource, /commands\.execute/);

    const session = await conn.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    await conn.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Run the program" }],
    });
    await waitForPtcRecords(conn.ptcNotifications, 6);
    // Give any erroneous fallback a chance to arrive before asserting.
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The aggregate run_code row never reaches Paseo: the mirrored sub-call
    // rows replace it, and no dispatch-free fallback duplicates them.
    const aggregateUpdates = conn.sessionUpdates.filter((notification) => {
      const update = notification.update as { sessionUpdate?: string; toolCallId?: string } | undefined;
      return update?.sessionUpdate?.startsWith("tool_call") && update.toolCallId === "call-ptc-1";
    });
    assert.equal(aggregateUpdates.length, 0, "aggregate run_code tool updates are suppressed");
    assert.equal(
      conn.ptcNotifications.filter((notification) => notification.params.name === "run_code").length,
      0,
      "no fallback row while the program dispatched tools",
    );

    // Each dispatched sub-call is announced, then settled, in dispatch order.
    assert.deepEqual(
      conn.ptcNotifications.map((notification) => notification.method),
      [
        DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD,
        DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD,
        DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD,
      ],
    );
    const bashCall = conn.ptcNotifications[0].params;
    assert.equal(bashCall.name, "bash");
    assert.deepEqual(bashCall.arguments, { command: "ls -la", description: "List repo root" });
    const bashResult = conn.ptcNotifications[1].params;
    assert.equal(bashResult.isError, false);
    assert.equal(bashResult.output, "file-a\nfile-b");

    // The transformer maps the mirrored records onto native rows: bash gets
    // a Shell card, the failed edit keeps its error text, and todo_write
    // also refreshes the native todo list.
    const items = conn.ptcNotifications
      .flatMap((notification) =>
        dshPtcTimelineUpdates(notification.method, notification.params, "paseo-session") ?? [])
      .filter((update) => update.type === "timeline")
      .map((update) => update.item);
    const toolItems = items.filter((item) => item.type === "tool_call");
    const bashRows = toolItems.filter((item) => item.name === "bash");
    assert.equal(bashRows.length, 2, "bash is announced running, then settled");
    assert.equal(bashRows[0].status, "running");
    assert.deepEqual(
      bashRows[1].detail,
      { type: "shell", command: "ls -la", output: "file-a\nfile-b" },
      "settled bash dispatch renders as a Shell row with its command and output",
    );
    const editRows = toolItems.filter((item) => item.name === "edit");
    const settledEdit = editRows.at(-1);
    assert.equal(settledEdit?.status, "failed");
    assert.equal(settledEdit?.error, "edit failed: no match");
    assert.deepEqual(
      settledEdit?.detail,
      { type: "edit", filePath: "/tmp/src/a.ts", oldString: "x", newString: "y" },
    );
    const todo = items.find((item) => item.type === "todo");
    assert.deepEqual(
      todo && todo.type === "todo" && todo.items.map(({ text, status }) => ({ text, status })),
      [
        { text: "scan the repo", status: "completed" },
        { text: "fix the bug", status: "in_progress" },
      ],
      "todo_write refreshes the native todo list",
    );
  } finally {
    await conn.stream.writable.close();
  }
  // The sidecar is removed when the agent process exits (or at the close
  // deadline), mirroring the probe-cleanup lifecycle.
  const dataDir = join(home, "plugin-data", "dsh");
  const deadline = Date.now() + 7_000;
  let leftovers = readdirSync(dataDir).filter((file) => file.startsWith("ptc-events-"));
  while (leftovers.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    leftovers = readdirSync(dataDir).filter((file) => file.startsWith("ptc-events-"));
  }
  assert.equal(leftovers.length, 0, "ptc mirror sidecar removed after the connection closes");
});

test("a PTC sub-call's image leaves the wire as dsh's reference, its file resolved against the session's directory", async () => {
  const attachmentId = "sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640";
  const conn = await openConnection();
  try {
    await conn.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const session = await conn.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    await conn.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Run the program with an image" }],
    });
    await waitForPtcRecords(conn.ptcNotifications, 8);

    // Every record stays JSON through and through, the image's included: a
    // property left `undefined` on any of them would cost a sub-call its row.
    assertJsonParams(conn.ptcNotifications);
    assert.deepEqual(
      conn.ptcNotifications.map((notification) => notification.method),
      [DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD, DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD,
        DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD, DSH_PTC_CALL_METHOD, DSH_PTC_RESULT_METHOD],
    );
    // A sub-call that names no file carries no `file` at all.
    assert.equal("file" in conn.ptcNotifications[1].params, false);
    const result = conn.ptcNotifications[7].params;
    assert.equal(result.name, "read_image");
    // dsh's own record names the image by attachment and says its size; the
    // connector adds the file, resolved against the session's working directory.
    assert.deepEqual(result.images, [{ attachmentId, width: 1, height: 1 }]);
    assert.equal(result.file, "/tmp/shots/a.png");

    const items = conn.ptcNotifications
      .flatMap((notification) =>
        dshPtcTimelineUpdates(notification.method, notification.params, "paseo-session") ?? [])
      .filter((update) => update.type === "timeline")
      .map((update) => update.item);
    // The sub-call's running row, its settled row, then its image.
    assert.deepEqual(items.slice(-3).map((item) => item.type), ["tool_call", "tool_call", "plugin"]);
    const row = items.at(-1);
    if (row?.type !== "plugin") throw new Error("expected the image row");
    assert.equal(row.id, "call-ptc-1:ptc:4:image:0");
    assert.deepEqual(dshImageItemDataSchema.parse(row.data), {
      callId: "call-ptc-1:ptc:4",
      tool: "read_image",
      image: { attachmentId, path: "/tmp/shots/a.png", width: 1, height: 1 },
    });
  } finally {
    await conn.stream.writable.close();
  }
});

test("standard dsh tool calls render as structured timeline rows", async () => {
  const conn = await openConnection("standard");
  try {
    await conn.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const session = await conn.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    await conn.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "use standard tools" }],
    });
    await waitForPtcRecords(conn.toolNotifications, 6);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const ids = new Set(["call-std-bash", "call-std-edit", "call-std-todo"]);
    const notifications = conn.toolNotifications.filter((notification) => ids.has(String(notification.params.callId)));
    assert.deepEqual(
      notifications.map((notification) => notification.method),
      [
        DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD,
        DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD,
        DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD,
      ],
      "each standard tool update is re-emitted through the vendor channel",
    );
    // None of these tools names a file: a result's file is left out, not sent
    // as `undefined`, or Paseo would drop every one of these notifications.
    assertJsonParams(notifications);
    assert.equal("file" in notifications[1].params, false, "a tool that read no file names none");

    // The connector drops the generic ACP tool rows, so Paseo never sees an
    // opaque "unknown" card for these calls.
    const leaked = conn.sessionUpdates.filter((notification) => {
      const update = notification.update as { sessionUpdate?: string; toolCallId?: string } | undefined;
      return update?.sessionUpdate?.startsWith("tool_call") && typeof update.toolCallId === "string" && ids.has(update.toolCallId);
    });
    assert.equal(leaked.length, 0, "generic ACP tool rows are suppressed");

    const items = notifications
      .flatMap((notification) =>
        dshToolTimelineUpdates(notification.method, notification.params, "paseo-standard") ?? [])
      .filter((update) => update.type === "timeline")
      .map((update) => update.item);
    const bashRows = items.filter((item) => item.type === "tool_call" && item.name === "bash");
    assert.equal(bashRows.length, 2, "bash is announced running, then settled");
    assert.equal(bashRows[0].type === "tool_call" && bashRows[0].status, "running");
    assert.deepEqual(
      bashRows[1].type === "tool_call" && bashRows[1].detail,
      { type: "shell", command: "ls -la", output: "file-a\nfile-b" },
      "the bash row carries its command and ACP content output",
    );
    const editRow = items.filter((item) => item.type === "tool_call" && item.name === "edit").at(-1);
    assert.equal(editRow?.type === "tool_call" && editRow.status, "failed");
    assert.equal(editRow?.type === "tool_call" && editRow.error, "edit failed: no match");
    assert.deepEqual(
      editRow?.type === "tool_call" && editRow.detail,
      { type: "edit", filePath: "/tmp/src/a.ts", oldString: "x", newString: "y" },
      "edit rows get a structured diff detail",
    );
    const todo = items.find((item) => item.type === "todo");
    assert.deepEqual(
      todo && todo.type === "todo" && todo.items.map(({ text, status }) => ({ text, status })),
      [
        { text: "scan the repo", status: "completed" },
        { text: "fix the bug", status: "in_progress" },
      ],
      "todo_write renders the native todo list",
    );
    assert.equal(
      items.filter((item) => item.type === "tool_call" && item.name === "todo_write").length,
      0,
      "a successful todo_write does not add a redundant tool row",
    );
  } finally {
    await conn.stream.writable.close();
  }
});

test("a standard tool's image leaves the wire as dsh's reference and follows its row", async () => {
  // The 1x1 PNG the mock agent returns inline, and the digest dsh's store
  // files those bytes under.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const attachmentId = "sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640";
  const conn = await openConnection("standard");
  try {
    await conn.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const session = await conn.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    await conn.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "use the image tool" }],
    });
    await waitForPtcRecords(conn.toolNotifications, 2);

    assert.deepEqual(
      conn.toolNotifications.map((notification) => notification.method),
      [DSH_TOOL_CALL_METHOD, DSH_TOOL_RESULT_METHOD],
    );
    const result = conn.toolNotifications[1].params;
    // The tool's own row still gets the text dsh wrote beside the image.
    assert.match(String(result.output), /<type>image<\/type>/);
    // The bytes themselves never enter the timeline: the row names the image
    // by the digest of exactly what dsh sent, at the size those bytes declare.
    assert.deepEqual(result.images, [{ attachmentId, width: 1, height: 1 }]);
    // The model named the file relative to the session's working directory;
    // the connector resolves it, so the daemon can find the file again.
    assert.deepEqual(result.arguments, { file_path: "a.png" });
    assert.equal(result.file, "/tmp/a.png");
    assertJsonParams(conn.toolNotifications);

    const items = conn.toolNotifications
      .flatMap((notification) =>
        dshToolTimelineUpdates(notification.method, notification.params, "paseo-standard") ?? [])
      .filter((update) => update.type === "timeline")
      .map((update) => update.item);
    // The call's running row, its settled row, then the image.
    assert.deepEqual(items.map((item) => item.type), ["tool_call", "tool_call", "plugin"]);
    const row = items.at(-1);
    if (row?.type !== "plugin") throw new Error("expected the image row");
    assert.equal(row.id, "call-std-image:image:0");
    assert.deepEqual(dshImageItemDataSchema.parse(row.data), {
      callId: "call-std-image",
      tool: "read_image",
      image: { attachmentId, path: "/tmp/a.png", width: 1, height: 1 },
    });
  } finally {
    await conn.stream.writable.close();
  }

  // The daemon side files that reference under dsh's home, and reads the
  // same bytes back for the row.
  const object = dshImageObjectPath(attachmentId);
  mkdirSync(dirname(object), { recursive: true });
  writeFileSync(object, Buffer.from(png, "base64"));
  assert.deepEqual(
    await loadDshImage({ attachmentId }),
    { ok: true, error: null, dataUrl: `data:image/png;base64,${png}` },
  );
});

test("transformer ignores unrelated and malformed notifications", () => {
  assert.equal(dshPtcTimelineUpdates("session/update", {}, "session"), null);
  assert.equal(dshPtcTimelineUpdates(DSH_PTC_CALL_METHOD, { name: "bash" }, "session"), null);
  assert.equal(dshPtcTimelineUpdates(DSH_PTC_CALL_METHOD, "not-an-object", "session"), null);
});

test("a dispatch-free PTC program surfaces one fallback row", async () => {
  const conn = await openConnection();
  try {
    await conn.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const session = await conn.connection.newSession({
      cwd: "/tmp",
      mcpServers: [],
      _meta: { _paseo: {} },
    } as never);
    await conn.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Run the program with no dispatch" }],
    });
    await waitForPtcRecords(conn.ptcNotifications, 1);

    // With no mirrored sub-calls the suppressed aggregate still leaves one
    // settled row behind, labeled by the program's description and carrying
    // its printed output.
    assert.equal(
      conn.ptcNotifications.filter((notification) => notification.params.name === "run_code").length,
      1,
      "exactly one fallback notification for the dispatch-free program",
    );
    const fallback = conn.ptcNotifications.find((notification) => notification.params.name === "run_code");
    assert.equal(fallback?.method, DSH_PTC_RESULT_METHOD);
    assert.deepEqual(
      {
        subCallId: fallback?.params.subCallId,
        rootCallId: fallback?.params.rootCallId,
        isError: fallback?.params.isError,
        output: fallback?.params.output,
      },
      {
        subCallId: "call-ptc-1:program",
        rootCallId: "call-ptc-1",
        isError: false,
        output: "computed offline",
      },
    );
    const updates = dshPtcTimelineUpdates(fallback!.method, fallback!.params, "paseo-session") ?? [];
    const row = updates.find((update) => update.type === "timeline")?.item;
    assert.equal(row?.type, "tool_call");
    if (row?.type === "tool_call") {
      assert.equal(row.status, "completed");
      assert.deepEqual(
        row.detail,
        { type: "plain_text", label: "Compute without tools", text: "computed offline", icon: "square_terminal" },
        "the fallback row renders the program description with its output",
      );
    }

    const aggregateUpdates = conn.sessionUpdates.filter((notification) => {
      const update = notification.update as { sessionUpdate?: string; toolCallId?: string } | undefined;
      return update?.sessionUpdate?.startsWith("tool_call") && update.toolCallId === "call-ptc-1";
    });
    assert.equal(aggregateUpdates.length, 0, "the aggregate row stays suppressed");
  } finally {
    await conn.stream.writable.close();
  }
});

test("dsh-specific tools get readable structured details", () => {
  const mcp = dshToolDetail("mcp__paseo__browser_navigate", { url: "https://example.com" });
  assert.equal(mcp.type, "plain_text");
  if (mcp.type === "plain_text") {
    assert.equal(mcp.label, "paseo · browser_navigate");
    assert.match(mcp.text ?? "", /example\.com/);
    assert.equal(mcp.icon, "wrench");
  }
  const present = dshToolDetail("present", { files: [{ path: "/tmp/a.docx" }, { path: "/tmp/b.xlsx" }] });
  assert.equal(
    present.type === "plain_text" && present.text,
    "/tmp/a.docx\n/tmp/b.xlsx",
  );
  const plan = dshToolDetail("exit_plan_mode", { plan: "# Plan\nDo the thing" });
  assert.equal(plan.type === "plain_text" && plan.text, "# Plan\nDo the thing");
  const workflow = dshToolDetail("workflow", { meta: { name: "release", description: "Ship it" } });
  assert.equal(workflow.type === "plain_text" && workflow.label, "release");
  const skill = dshToolDetail("skill", { name: "eino-agent" });
  assert.equal(skill.type === "plain_text" && skill.label, "Skill · eino-agent");
  const goal = dshToolDetail("create_goal", { objective: "Finish the migration" });
  assert.equal(goal.type === "plain_text" && goal.text, "Finish the migration");
});

test("Agent Teams tools and teammate controls get readable rows", () => {
  const row = (name: string, args: Record<string, unknown>) => {
    const detail = dshToolDetail(name, args);
    assert.equal(detail.type, "plain_text", name);
    return detail.type === "plain_text" ? detail : undefined;
  };
  const create = row("team_task_create", { subject: "审查差异", description: "检查 src/ 下的改动" });
  assert.equal(create?.label, "新建任务");
  assert.equal(create?.text, "审查差异\n检查 src/ 下的改动");

  const claim = row("team_task_update", { task_id: "task-2", expected_revision: 1, action: "claim" });
  assert.equal(claim?.label, "更新任务 · 认领");
  assert.equal(claim?.text, "task-2");
  const reassign = row("team_task_update", {
    task_id: "task-2",
    expected_revision: 3,
    action: "reassign",
    owner: "reviewer",
  });
  assert.equal(reassign?.label, "更新任务 · 改派");
  assert.equal(reassign?.text, "task-2 · 改派给 reviewer");
  const dependencies = row("team_task_update", {
    task_id: "task-3",
    expected_revision: 1,
    action: "set_dependencies",
    blocked_by: ["task-1", "task-2"],
  });
  assert.equal(dependencies?.text, "task-3 · 依赖 task-1、task-2");

  assert.equal(row("team_task_list", { status: "pending", unowned: true })?.text, "pending · 未分配");
  assert.equal(row("team_task_list", { owner: "reviewer", ready: true })?.text, "reviewer · 可认领");
  assert.equal(row("team_task_get", { task_id: "task-4" })?.label, "任务详情");

  assert.equal(row("send_message", { agent: "reviewer", message: "请先看登录页" })?.label, "发消息给 reviewer");
  assert.equal(row("list_agents", {})?.label, "队友列表");
  assert.equal(row("interrupt_agent", { agent: "reviewer/checker" })?.label, "中断 reviewer/checker");
  assert.equal(row("wait_agent", { timeout_ms: 45_000 })?.text, "最多等 45 秒");
  // The job tools keep their dsh names next to the renamed rows.
  assert.equal(row("job_output", { job_id: "job-1" })?.label, "job_output");
});
