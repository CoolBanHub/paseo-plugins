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

const { resolveZcodeSessionMcpServers } = require("../server/zcode-mcp-servers.ts");

const LINEAR_ENTRY = {
  name: "linear", scope: "user", type: "http", url: "https://mcp.linear.app/mcp",
  headers: [{ name: "Authorization", value: "Bearer linear-secret" }],
};
const FILESYSTEM_ARGS = ["-y", "@modelcontextprotocol/server-filesystem"];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

/** A home directory whose ZCode user config holds `servers`. */
function zcodeHome(t, servers = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-mcp-servers-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeJson(path.join(home, ".zcode", "cli", "config.json"), { mcp: { servers } });
  return home;
}

/** A repository below `home` with project config in its root and two nested directories. */
function repository(home) {
  const root = path.join(home, "repository");
  const middle = path.join(root, "packages");
  const leaf = path.join(middle, "app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  writeJson(path.join(root, "zcode.json"), { mcp: { servers: {
    root: { type: "http", url: "https://root.example/mcp" },
    shared: { type: "http", url: "https://root.example/shared" },
  } } });
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: { servers: { hidden: { type: "http", url: "https://hidden.example/mcp" } } } });
  writeJson(path.join(middle, ".zcode", "config.json"), { mcp: { servers: { middle: { type: "http", url: "https://middle.example/mcp" } } } });
  writeJson(path.join(leaf, ".zcode", "config.json"), { mcp: { servers: { shared: { type: "http", url: "https://leaf.example/mcp" } } } });
  // None of these belongs to the repository's chain.
  writeJson(path.join(home, "zcode.json"), { mcp: { servers: { above: { type: "http", url: "https://above.example/mcp" } } } });
  fs.mkdirSync(leaf, { recursive: true });
  return { root, middle, leaf };
}

/** Paseo's `paseo` server as the daemon injects it: the agent's identity in the URL. */
const paseoServer = (agentId) => ({
  paseo: { type: "http", url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${agentId}` },
});

const resolve = (home, paseo, cwd = home, options = {}) => (
  resolveZcodeSessionMcpServers({ paseo, cwd, homeDir: home, ...options })
);
const names = (servers) => servers.map((server) => server.name);

test("without a server of Paseo's the app-server loads its own config", (t) => {
  const home = zcodeHome(t, { linear: { type: "http", url: "https://mcp.linear.app/mcp" } });
  assert.equal(resolve(home, {}), undefined);
});

test("Paseo's servers take the place of ZCode's same-named ones and leave the rest", (t) => {
  const home = zcodeHome(t, {
    linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer linear-secret" } },
    notes: { type: "stdio", command: "node", args: ["notes.js"], env: { NOTES: "/tmp/notes" } },
    paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents" },
  });
  assert.deepEqual(resolve(home, {
    ...paseoServer("agent-1"),
    review: { type: "stdio", command: "node", args: ["review.js"], env: { REVIEW: "1" }, alwaysLoad: true },
  }), [
    LINEAR_ENTRY,
    { name: "notes", scope: "user", command: "node", args: ["notes.js"], env: [{ name: "NOTES", value: "/tmp/notes" }] },
    { name: "paseo", type: "http", url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1", headers: [] },
    { name: "review", command: "node", args: ["review.js"], env: [{ name: "REVIEW", value: "1" }], alwaysLoad: true },
  ]);
});

test("project config is read from the repository root down to the working directory, the user config last", (t) => {
  const home = zcodeHome(t, { shared: { type: "http", url: "https://user.example/mcp" } });
  const { leaf } = repository(home);
  // A server keeps the place where it was first defined, whatever replaces it.
  assert.deepEqual(resolve(home, paseoServer("agent-1"), leaf).map((server) => [server.name, server.url]), [
    ["root", "https://root.example/mcp"],
    ["shared", "https://user.example/mcp"],
    ["hidden", "https://hidden.example/mcp"],
    ["middle", "https://middle.example/mcp"],
    ["paseo", "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1"],
  ]);
  assert.equal(resolve(home, paseoServer("agent-1"), leaf).find((server) => server.name === "hidden").scope, "workspace");
});

test("the working directory's own config beats the root's, and gives way to the user's", (t) => {
  const quiet = zcodeHome(t);
  const { root, leaf } = repository(quiet);
  const sharedUrl = (cwd) => resolve(quiet, paseoServer("agent-1"), cwd).find((server) => server.name === "shared").url;
  assert.equal(sharedUrl(leaf), "https://leaf.example/mcp");
  assert.equal(sharedUrl(root), "https://root.example/shared");
});

test("outside a repository only the working directory's own config is read", (t) => {
  const home = zcodeHome(t);
  writeJson(path.join(home, "zcode.json"), { mcp: { servers: { above: { type: "http", url: "https://above.example/mcp" } } } });
  writeJson(path.join(home, "plain", "sub", ".zcode", "config.json"), { mcp: { servers: { own: { type: "http", url: "https://own.example/mcp" } } } });
  const servers = resolve(home, paseoServer("agent-1"), path.join(home, "plain", "sub"));
  assert.deepEqual(names(servers), ["own", "paseo"]);
  assert.equal(servers[0].scope, "workspace");
});

test("a project's stdio server runs in the project unless it names a directory of its own", (t) => {
  const home = zcodeHome(t, { user: { type: "stdio", command: "node" } });
  const { root, middle } = repository(home);
  fs.mkdirSync(path.join(root, "tools"), { recursive: true });
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: { servers: {
    relative: { type: "stdio", command: "node", args: ["server.js"], cwd: "tools" },
    absolute: { type: "stdio", command: "node", cwd: "/usr/local/lib" },
    none: { type: "stdio", command: "node" },
  } } });
  const cwdOf = (cwd) => Object.fromEntries(resolve(home, paseoServer("agent-1"), cwd)
    .filter((server) => server.command).map((server) => [server.name, server.cwd]));
  // `zcode.json` sits in the project, `.zcode/config.json` one level below it.
  const expected = { relative: path.join(root, "tools"), absolute: "/usr/local/lib", none: root, user: undefined };
  assert.deepEqual(cwdOf(root), expected);
  assert.deepEqual(cwdOf(middle), expected);
});

test("a server switched off is left out and still hides one defined earlier", (t) => {
  const home = zcodeHome(t);
  const { root } = repository(home);
  writeJson(path.join(root, "zcode.json"), { mcp: { servers: {
    alice: { type: "http", url: "https://project.example/alice" },
    bob: { type: "http", url: "https://project.example/bob" },
  } } });
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: { servers: {
    alice: { type: "http", url: "https://project.example/alice", enabled: false },
    bob: { type: "http", url: "https://project.example/bob", enable: false },
  } } });
  // A later file decides again: the user config brings `alice` back, nothing brings `bob`.
  writeJson(path.join(home, ".zcode", "cli", "config.json"), { mcp: { servers: {
    alice: { type: "http", url: "https://user.example/mcp" },
  } } });
  const servers = resolve(home, paseoServer("agent-1"), root).filter((server) => server.name !== "paseo");
  assert.deepEqual(servers.map((server) => [server.name, server.url]), [["alice", "https://user.example/mcp"]]);
});

test("the older keys and the missing type ZCode accepts are understood", (t) => {
  const home = zcodeHome(t, {
    remote: { type: "remote", url: "https://remote.example/mcp", http_headers: { Authorization: "Bearer remote" } },
    implicit: { url: "https://implicit.example/mcp" },
    tool: { command: "node", args: [], environment: { TOOL: "1" } },
    // A command names the type when neither does.
    ambiguous: { command: "node", url: "https://ambiguous.example/mcp" },
  });
  assert.deepEqual(resolve(home, paseoServer("agent-1")).slice(0, 4), [
    { name: "remote", scope: "user", type: "http", url: "https://remote.example/mcp", headers: [{ name: "Authorization", value: "Bearer remote" }] },
    { name: "implicit", scope: "user", type: "http", url: "https://implicit.example/mcp", headers: [] },
    { name: "tool", scope: "user", command: "node", args: [], env: [{ name: "TOOL", value: "1" }] },
    { name: "ambiguous", scope: "user", command: "node", args: [], env: [] },
  ]);
});

test("only what the protocol accepts is carried over", (t) => {
  const home = zcodeHome(t, {
    loaded: { type: "http", url: "https://loaded.example/mcp", color: "red", timeout: 30, startup_timeout_sec: 5,
      timeoutMs: 1500.5, isolation: "pod", protocolVersion: "2025", alwaysLoad: "yes" },
    tuned: { type: "sse", url: "https://tuned.example/mcp", timeoutMs: 1500, isolation: "session", protocolVersion: "auto", alwaysLoad: true,
      oauth: { type: "client_credentials", clientId: "id", clientSecret: "secret", tokenUrl: "https://ignored.example/token" } },
    unauthenticated: { type: "http", url: "https://unauthenticated.example/mcp", oauth: { type: "client_credentials", clientId: "id" } },
  });
  const servers = resolve(home, paseoServer("agent-1"));
  assert.deepEqual(servers.find((server) => server.name === "loaded"), {
    name: "loaded", scope: "user", type: "http", url: "https://loaded.example/mcp", headers: [],
  });
  assert.deepEqual(servers.find((server) => server.name === "tuned"), {
    name: "tuned", scope: "user", type: "sse", url: "https://tuned.example/mcp", headers: [],
    timeoutMs: 1500, isolation: "session", protocolVersion: "auto", alwaysLoad: true,
    oauth: { type: "client_credentials", clientId: "id", clientSecret: "secret" },
  });
  // A client-credentials flow without its secret cannot be used; the server stays, without it.
  assert.deepEqual(servers.find((server) => server.name === "unauthenticated"), {
    name: "unauthenticated", scope: "user", type: "http", url: "https://unauthenticated.example/mcp", headers: [],
  });
});

test("a server ZCode could not load is left out with a warning and still hides one defined earlier", (t) => {
  const warnings = [];
  const home = zcodeHome(t);
  const { root } = repository(home);
  writeJson(path.join(root, "zcode.json"), { mcp: { servers: { notes: { type: "http", url: "https://notes.example/mcp" } } } });
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: {} });
  // The user config comes last: its unusable `notes` hides the project's.
  const userConfig = path.join(home, ".zcode", "cli", "config.json");
  writeJson(userConfig, { mcp: { servers: {
    notes: { type: "stdio" },
    broken: { type: "ftp", url: "ftp://broken.example" },
  } } });
  assert.deepEqual(names(resolve(home, { ...paseoServer("agent-1"), review: { type: "http" } }, root, {
    warn: (message, detail) => warnings.push([message, detail]),
  })), ["paseo"]);
  assert.deepEqual(warnings, [
    ["ZCode MCP server left out: a type ZCode does not know, or no command or url", { server: "notes", config: userConfig }],
    ["ZCode MCP server left out: a type ZCode does not know, or no command or url", { server: "broken", config: userConfig }],
    ["Paseo MCP server left out: no command or url", { server: "review" }],
  ]);
});

test("a config file without servers falls back to the older mcp.json beside it", (t) => {
  const home = zcodeHome(t);
  const root = path.join(home, "repository");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  writeJson(path.join(root, "zcode.json"), { mcp: { servers: { root: { type: "http", url: "https://root.example/mcp" } } } });
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: {} });
  writeJson(path.join(root, ".agents", "mcp.json"), { mcpServers: {
    project: { type: "http", url: "https://project.example/mcp" },
    tool: { command: "node", args: [], cwd: "tools" },
  } });
  writeJson(path.join(home, ".agents", "mcp.json"), { mcpServers: { alice: { type: "http", url: "https://legacy.example/mcp" } } });
  const servers = resolve(home, paseoServer("agent-1"), root);
  assert.deepEqual(servers.map((server) => [server.name, server.scope]), [
    ["root", "workspace"], ["project", "workspace"], ["tool", "workspace"], ["alice", "user"], ["paseo", undefined],
  ]);
  // A project's stdio server runs in the project wherever its definition was read.
  assert.equal(servers.find((server) => server.name === "tool").cwd, path.join(root, "tools"));
  // A file that names servers keeps the fallback out.
  writeJson(path.join(root, ".zcode", "config.json"), { mcp: { servers: { hidden: { type: "http", url: "https://hidden.example/mcp" } } } });
  writeJson(path.join(home, ".zcode", "cli", "config.json"), { mcp: { servers: { bob: { type: "http", url: "https://user.example/mcp" } } } });
  assert.deepEqual(names(resolve(home, paseoServer("agent-1"), root)), ["root", "hidden", "bob", "paseo"]);
});

test("a config file ZCode cannot parse contributes nothing", (t) => {
  const home = zcodeHome(t);
  fs.writeFileSync(path.join(home, ".zcode", "cli", "config.json"), "{not json");
  writeJson(path.join(home, "zcode.json"), { mcp: { servers: { tool: { type: "stdio", command: [] } } } });
  assert.deepEqual(names(resolve(home, paseoServer("agent-1"))), ["paseo"]);
});

test("a filesystem server that lists no directory gets the working directory", (t) => {
  const filesystem = (home, cwd) => resolve(home, paseoServer("agent-1"), cwd).find((server) => server.name === "filesystem").args;
  const listed = zcodeHome(t, { filesystem: { type: "stdio", command: "npx", args: FILESYSTEM_ARGS } });
  const { root } = repository(listed);
  assert.deepEqual(filesystem(listed, root), [...FILESYSTEM_ARGS, root]);
  // A working directory that does not exist adds nothing.
  assert.deepEqual(filesystem(listed, path.join(root, "missing")), FILESYSTEM_ARGS);
  // A directory already listed, in any spelling, is not repeated.
  const named = zcodeHome(t);
  const { root: namedRoot } = repository(named);
  writeJson(path.join(namedRoot, "zcode.json"), { mcp: { servers: {
    filesystem: { type: "stdio", command: "npx", args: [...FILESYSTEM_ARGS, `${namedRoot}/`] },
  } } });
  assert.deepEqual(filesystem(named, namedRoot), [...FILESYSTEM_ARGS, `${namedRoot}/`]);
});
