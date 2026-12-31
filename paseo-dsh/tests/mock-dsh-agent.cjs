// Minimal fake dsh ACP agent for connector tests. Speaks newline-delimited
// JSON-RPC on stdio and mimics the parts of dsh's ACP surface the connector
// compensates for: no loadSession capability, session/load rejected,
// session/resume supported. PTC prompts also append the same JSONL mirror
// records the connector's in-dsh bridge plugin writes for PTC sub-calls, a
// prompt containing "ask question" blocks on ask_user_question the way real
// dsh does, a prompt containing "image tool" answers with a read_image call
// that returns an image inline, one containing "with an image" has its PTC
// program read an image, and every message prompt appends the bridge's
// prompt echo.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

// A 1x1 opaque PNG; its digest is what dsh's store would file it under.
const MOCK_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const MOCK_PNG_ID = "sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640";

const rl = readline.createInterface({ input: process.stdin });
let nextId = 1;
const created = [];

// Reproduce the bridge plugin's startup catalog. DSH_MOCK_AGENT_TEAM=1
// stands for a dsh whose profile provides Agent Teams; unset, no catalog is
// written at all and the connector falls back to its built-in presets.
const catalogFile = process.env.DSH_PERMISSION_CATALOG_FILE;
if (catalogFile && process.env.DSH_MOCK_AGENT_TEAM) {
  fs.writeFileSync(catalogFile, JSON.stringify({
    options: [{ value: "read-only", name: "Read only" }, { value: "workspace-write", name: "Workspace" }],
    defaultPreset: "workspace-write",
    agentTeam: { available: true, sessions: {} },
  }));
}

// Reproduce the bridge plugin publishing a session's skills as it creates the
// session's agent, for the connector to read with the session's open response.
// DSH_MOCK_AGENT_SKILLS=1 stands for a dsh with a Skill tool, and =bare for one
// without. The session starts as DSH_SKILLS_INJECT says, and the switched-off
// list DSH_SKILLS_FILE names is applied.
const skillsCatalogFile = process.env.DSH_SKILLS_CATALOG_FILE;
const MOCK_SKILLS = [
  { name: "lark-doc", description: "Docs.", source: "user-agents", path: "/home/u/.agents/skills/lark-doc/SKILL.md" },
  { name: "lark-mail", description: "Mail.", source: "user-agents", path: "/home/u/.agents/skills/lark-mail/SKILL.md" },
];
function publishSkills(sessionId) {
  const mode = process.env.DSH_MOCK_AGENT_SKILLS;
  if (!skillsCatalogFile || !mode || !sessionId) return;
  let disabled = [];
  try {
    const list = JSON.parse(fs.readFileSync(process.env.DSH_SKILLS_FILE, "utf8"));
    if (list && Array.isArray(list.disabled)) disabled = list.disabled;
  } catch {
    // No list yet: nothing is switched off.
  }
  const skills = mode === "bare" ? [] : MOCK_SKILLS.map((skill) => ({
    ...skill,
    modelInvocable: !disabled.includes(skill.name),
    userInvocable: !disabled.includes(skill.name),
  }));
  const file = `${skillsCatalogFile}.tmp`;
  fs.writeFileSync(file, JSON.stringify({
    sessions: {
      [sessionId]: { available: mode !== "bare", injected: process.env.DSH_SKILLS_INJECT !== "false", skills },
    },
  }));
  fs.renameSync(file, skillsCatalogFile);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// Reproduce the bridge plugin's PTC mirror: one started + finished sub-call
// pair per tool, mirroring a real run_code program's dispatches. With
// `withImage`, the program also reads an image.
function mirrorPtcDispatches(sessionId, { withImage = false } = {}) {
  const file = process.env.DSH_PTC_EVENT_FILE;
  if (!file || !sessionId) return;
  const dispatches = [
    {
      name: "bash",
      arguments: { command: "ls -la", description: "List repo root" },
      isError: false,
      content: [{ type: "text", text: "file-a\nfile-b" }],
    },
    {
      name: "edit",
      arguments: { file_path: "/tmp/src/a.ts", old_string: "x", new_string: "y" },
      isError: true,
      content: [{ type: "text", text: "edit failed: no match" }],
    },
    {
      name: "todo_write",
      arguments: {
        todos: [
          { content: "scan the repo", status: "completed" },
          { content: "fix the bug", status: "in_progress" },
        ],
      },
      isError: false,
      content: [],
    },
  ];
  if (withImage) {
    dispatches.push({
      name: "read_image",
      // The model asked for the file by a relative name, as models do.
      arguments: { file_path: "shots/a.png" },
      isError: false,
      content: [
        { type: "text", text: "<path>/tmp/shots/a.png</path>" },
        // The image as dsh's own events carry it: by attachment, never by bytes.
        {
          type: "image",
          attachment: { attachmentId: MOCK_PNG_ID, mediaType: "image/png", bytes: 69, width: 1, height: 1, name: "a.png" },
        },
      ],
    });
  }
  dispatches.forEach((dispatch, index) => {
    const subCallId = `call-ptc-1:ptc:${index + 1}`;
    const write = (kind, extra) =>
      fs.appendFileSync(file, `${JSON.stringify({ kind, sessionId, data: { rootCallId: "call-ptc-1", subCallId, ...dispatch, ...extra } })}\n`);
    write("call");
    write("result");
  });
}

// Reproduce the bridge plugin's ask_user_question round trip: the question is
// appended to the event sidecar (numbered like every bridge record) and the
// prompt only settles once the connector has written the answer file. Like
// real dsh questions, this one carries no `detail`.
let eventSeq = 0;
let pendingQuestion = null;
function settlePendingQuestion(stopReason) {
  const pending = pendingQuestion;
  if (!pending) return;
  pendingQuestion = null;
  clearTimeout(pending.timer);
  clearInterval(pending.poll);
  const text = pending.answers ? JSON.stringify(pending.answers) : "cancelled";
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: pending.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-ask-1",
        status: stopReason === "end_turn" ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text } }],
      },
    },
  });
  pending.respond({ stopReason });
}
function askQuestion(sessionId, respond) {
  const requestId = `q-mock-${nextId++}`;
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-ask-1",
        title: "ask_user_question",
        kind: "other",
        status: "in_progress",
        rawInput: { questions: [{ id: "confirm", header: "Confirm", question: "Proceed?" }] },
      },
    },
  });
  const eventFile = process.env.DSH_EVENT_FILE;
  if (eventFile) {
    fs.appendFileSync(eventFile, `${JSON.stringify({
      n: ++eventSeq,
      kind: "question",
      sessionId,
      data: {
        requestId,
        questions: [{
          id: "confirm",
          header: "Confirm",
          question: "Proceed?",
          options: [{ label: "Yes" }, { label: "No" }],
        }],
      },
    })}\n`);
  }
  const answerFile = path.join(process.env.DSH_BRIDGE_RESPONSE_DIR ?? ".", `${requestId}.json`);
  const pending = { sessionId, respond, answers: null, timer: null, poll: null };
  pendingQuestion = pending;
  // Never leave a test process waiting on an answer that never comes.
  pending.timer = setTimeout(() => settlePendingQuestion("cancelled"), 20_000);
  pending.poll = setInterval(() => {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(answerFile, "utf8"));
    } catch {
      return;
    }
    clearInterval(pending.poll);
    fs.rmSync(answerFile, { force: true });
    pending.answers = parsed.answers;
    settlePendingQuestion("end_turn");
  }, 25);
}

// The connector closing stdin ends this agent; never linger on a question's timers.
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  // A prompt blocked on a question ends as cancelled, like real dsh.
  if (message.method === "session/cancel") {
    settlePendingQuestion("cancelled");
    return;
  }
  if (message.id === undefined || message.id === null) return;
  const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  const fail = (message_text) =>
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: message_text } });
  switch (message.method) {
    case "initialize":
      respond({
        protocolVersion: 1,
        agentInfo: {
          name: "mock-dsh",
          version: `${process.env.DSH_AGENT_PRESET ?? "unset"}|${process.argv.slice(2).join(" ")}`,
          _meta: { paseoAgentId: process.env.PASEO_AGENT_ID ?? null },
        },
        agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: [],
      });
      // Like real dsh: stream a tool_call update, then a minimal
      // session/request_permission carrying only {toolCallId}.
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "any",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-perm-1",
              title: "write",
              kind: "other",
              status: "in_progress",
              rawInput: { file_path: "/tmp/outside.txt", content: "hi" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: "perm-req-1",
          method: "session/request_permission",
          params: {
            sessionId: "any",
            toolCall: { toolCallId: "call-perm-1" },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      }, 30);
      break;
    case "session/new": {
      const sessionId = `mock-${nextId++}`;
      created.push(sessionId);
      publishSkills(sessionId);
      respond({
        sessionId,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m",
            options: [{ value: "m", name: "M" }],
          },
          {
            // Includes dsh's empty-string "Provider default" entry that the
            // connector must strip for Paseo's thinking-option schema.
            id: "reasoning_effort",
            name: "Reasoning effort",
            category: "thought_level",
            type: "select",
            currentValue: "",
            options: [
              { value: "", name: "Provider default" },
              { value: "off", name: "Off" },
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
          },
        ],
      });
      break;
    }
    case "session/load":
      fail("Method not found: session/load");
      break;
    case "session/resume":
      publishSkills(message.params?.sessionId);
      respond({
        configOptions: [
          {
            id: "reasoning_effort",
            category: "thought_level",
            currentValue: "",
            options: [
              { value: "", name: "Provider default" },
              { value: "off", name: "Off" },
            ],
          },
        ],
      });
      break;
    case "session/prompt": {
      const prompt = Array.isArray(message.params?.prompt)
        ? message.params.prompt.map((part) => part.text ?? "").join("\n")
        : "";
      // Reproduce the bridge plugin's prompt echo: a submitted message gets
      // the dsh message id a later rewind targets.
      const eventFile = process.env.DSH_EVENT_FILE;
      if (eventFile && !prompt.startsWith("/")) {
        fs.appendFileSync(eventFile, `${JSON.stringify({
          n: ++eventSeq,
          kind: "prompt-echo",
          sessionId: message.params?.sessionId,
          data: { messageId: `user-mock-${nextId++}`, seq: 14, text: prompt },
        })}\n`);
      }
      if (prompt.includes("ask question")) {
        askQuestion(message.params?.sessionId, respond);
        break;
      }
      if (prompt.includes("image tool")) {
        // dsh's read_image: a text envelope, then the image itself inline.
        const sessionId = message.params?.sessionId;
        const emit = (update) => send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update },
        });
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "call-std-image",
          title: "read_image",
          kind: "other",
          status: "in_progress",
          // The model asked for the file by a relative name, as models do.
          rawInput: { file_path: "a.png" },
        });
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-std-image",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "<path>/tmp/a.png</path>\n<type>image</type>\n<content>\nimage/png image, 1x1 px, 69 bytes\n</content>",
              },
            },
            { type: "content", content: { type: "image", data: MOCK_PNG, mimeType: "image/png" } },
          ],
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: prompt } },
          },
        });
        respond({ stopReason: "end_turn" });
        break;
      }
      const dispatchesTools = !prompt.includes("no dispatch");
      const standardTools = prompt.includes("standard tools");
      if (dispatchesTools && !standardTools) {
        mirrorPtcDispatches(message.params?.sessionId, { withImage: prompt.includes("with an image") });
      }
      if (standardTools) {
        const sessionId = message.params?.sessionId;
        const emit = (update) => send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update },
        });
        // Standard dsh tool lifecycle: title is the bare tool name,
        // kind is always "other", and output arrives in ACP content blocks.
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "call-std-bash",
          title: "bash",
          kind: "other",
          status: "in_progress",
          rawInput: { command: "ls -la", description: "List files" },
        });
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-std-bash",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "file-a\nfile-b" } }],
        });
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "call-std-edit",
          title: "edit",
          kind: "other",
          status: "in_progress",
          rawInput: { file_path: "/tmp/src/a.ts", old_string: "x", new_string: "y" },
        });
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-std-edit",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "edit failed: no match" } }],
        });
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "call-std-todo",
          title: "todo_write",
          kind: "other",
          status: "in_progress",
          rawInput: {
            todos: [
              { content: "scan the repo", status: "completed" },
              { content: "fix the bug", status: "in_progress" },
            ],
          },
        });
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-std-todo",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Updated todo list" } }],
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: prompt } },
          },
        });
        respond({ stopReason: "end_turn" });
        break;
      }
      // Like real dsh PTC: one aggregate run_code tool call wraps the
      // program; only the title says "run_code", and the settle update
      // carries nested content blocks.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-ptc-1",
            title: "run_code",
            kind: "other",
            status: "in_progress",
            rawInput: {
              code: "const r = await tools.bash({ command: 'ls -la' });\nconsole.log(r);",
              description: dispatchesTools ? "List repo root" : "Compute without tools",
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-ptc-1",
            status: "completed",
            content: [{
              type: "content",
              content: { type: "text", text: dispatchesTools ? "file-a\nfile-b" : "computed offline" },
            }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-perm-1",
            status: "failed",
            content: [],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: prompt },
          },
        },
      });
      respond({ stopReason: "end_turn" });
      break;
    }
    case "session/set_mode":
      respond({});
      break;
    case "session/set_config_option":
      respond({
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: message.params?.value ?? "m",
            options: [{ value: "m", name: "M" }],
          },
          {
            id: "reasoning_effort",
            name: "Reasoning effort",
            category: "thought_level",
            type: "select",
            currentValue: "off",
            options: [{ value: "off", name: "Off" }],
          },
        ],
      });
      break;
    case "session/list":
      respond({
        sessions: [
          ...created.map((sessionId) => ({ sessionId, cwd: "/tmp" })),
          { sessionId: "legacy-probe", cwd: "/tmp" },
        ],
      });
      break;
    case "session/close":
      respond({});
      break;
    default:
      fail(`Method not found: ${message.method}`);
  }
});
