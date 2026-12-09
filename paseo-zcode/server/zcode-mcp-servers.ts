import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";

/** One entry of the app-server's per-session `mcpServers` parameter. */
export type ZcodeSessionMcpServer = Record<string, unknown>;

type JsonRecord = Record<string, unknown>;
type ConfigScope = "user" | "workspace";

interface ConfigSource {
  path: string;
  scope: ConfigScope;
  /** Read instead of `path` when `path` defines no MCP server. */
  legacy?: string;
}

/** The server fields the two entry builders read, whatever file or caller they came from. */
interface ServerFields {
  type?: unknown;
  command?: unknown;
  cwd?: unknown;
  args?: unknown;
  env?: unknown;
  url?: unknown;
  headers?: unknown;
  oauth?: unknown;
}

const FILESYSTEM_SERVER_PACKAGE = "@modelcontextprotocol/server-filesystem";
const ISOLATION = new Set(["session", "workspace"]);
const PROTOCOL_VERSION = new Set(["auto", "legacy", "2026-07-28"]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The directories ZCode reads project config from: the working directory up to the one holding `.git`. */
function projectDirectories(workingDirectory: string): string[] {
  const directories: string[] = [];
  let directory = resolve(workingDirectory);
  for (;;) {
    directories.push(directory);
    if (existsSync(join(directory, ".git"))) return directories.reverse();
    const parent = dirname(directory);
    if (parent === directory) return [resolve(workingDirectory)];
    directory = parent;
  }
}

/**
 * The config files ZCode reads MCP servers and skill overrides from for a
 * working directory, weakest first: `zcode.json` and `.zcode/config.json`
 * from the repository root down to the working directory, then the user
 * config.
 */
export function configSources(workingDirectory: string, home: string): ConfigSource[] {
  const sources = new Map<string, ConfigSource>();
  const add = (source: ConfigSource) => {
    if (!sources.has(resolve(source.path))) sources.set(resolve(source.path), source);
  };
  const working = resolve(workingDirectory);
  for (const directory of projectDirectories(working)) {
    add({ path: join(directory, "zcode.json"), scope: "workspace" });
    add({
      path: join(directory, ".zcode", "config.json"),
      scope: "workspace",
      ...(directory === working ? { legacy: join(directory, ".agents", "mcp.json") } : {}),
    });
  }
  add({ path: join(home, ".zcode", "cli", "config.json"), scope: "user", legacy: join(home, ".agents", "mcp.json") });
  return [...sources.values()];
}

/** A project config's base directory: the project itself, not its `.zcode` folder. */
function baseDirectory(path: string): string {
  const directory = dirname(path);
  return basename(directory) === ".zcode" ? dirname(directory) : directory;
}

export function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // ZCode loads nothing from a config file it cannot parse.
    return undefined;
  }
}

/** The servers of a config file: `mcp.servers`, or `mcpServers` in a legacy `.agents/mcp.json`. */
function serversOf(path: string, key: "mcp" | "mcpServers"): JsonRecord {
  const file = readJsonFile(path);
  const section = isRecord(file) ? file[key] : undefined;
  const servers = key === "mcp" && isRecord(section) ? section.servers : section;
  return isRecord(servers) ? servers : {};
}

/** The older keys and the missing `type` ZCode accepts in a configured server. */
function normalizeConfiguredServer(raw: unknown): JsonRecord {
  const server = { ...(isRecord(raw) ? raw : {}) };
  if (!("env" in server) && "environment" in server) server.env = server.environment;
  delete server.environment;
  if (typeof server.enable === "boolean" || typeof server.enabled === "boolean") {
    server.enabled = server.enable === false ? false : (server.enabled ?? true);
  }
  delete server.enable;
  delete server.timeout;
  delete server.startup_timeout_sec;
  if (server.type === "remote") server.type = "http";
  else if (typeof server.type !== "string") {
    if (typeof server.command === "string" && server.command.trim().length > 0) server.type = "stdio";
    else if (typeof server.url === "string" && server.url.trim().length > 0) server.type = "http";
  }
  if ((server.type === "http" || server.type === "sse") && server.headers === undefined && server.http_headers !== undefined) {
    server.headers = server.http_headers;
  }
  delete server.http_headers;
  return server;
}

/** A project config's stdio server runs in the project unless it names a directory of its own. */
function againstBase(server: JsonRecord, base: string): JsonRecord {
  if (server.type !== "stdio") return server;
  const cwd = typeof server.cwd === "string" ? server.cwd : ".";
  return { ...server, cwd: isAbsolute(cwd) ? cwd : resolve(base, cwd) };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function nameValueList(value: unknown): Array<{ name: string; value: string }> {
  if (!isRecord(value)) return [];
  return Object.entries(value)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([name, item]) => ({ name, value: item }));
}

/** The optional settings a configured server and the protocol entry share. */
function sharedOptions(server: JsonRecord): JsonRecord {
  const options: JsonRecord = {};
  if (typeof server.isolation === "string" && ISOLATION.has(server.isolation)) options.isolation = server.isolation;
  if (typeof server.protocolVersion === "string" && PROTOCOL_VERSION.has(server.protocolVersion)) {
    options.protocolVersion = server.protocolVersion;
  }
  if (typeof server.alwaysLoad === "boolean") options.alwaysLoad = server.alwaysLoad;
  if (typeof server.timeoutMs === "number" && Number.isInteger(server.timeoutMs) && server.timeoutMs > 0) {
    options.timeoutMs = server.timeoutMs;
  }
  return options;
}

/** The OAuth fields the protocol accepts, or undefined when the config names no usable flow. */
function oauthOf(value: unknown): JsonRecord | undefined {
  if (!isRecord(value) || (value.type !== "client_credentials" && value.type !== "authorization_code")) return undefined;
  const text = (key: string) => (typeof value[key] === "string" && value[key] ? { [key]: value[key] } : {});
  const clientId = text("clientId");
  const clientSecret = text("clientSecret");
  if (value.type === "client_credentials" && (!clientId.clientId || !clientSecret.clientSecret)) return undefined;
  return { type: value.type, ...clientId, ...clientSecret, ...text("clientName"), ...text("scope"), ...text("redirectPath") };
}

function stdioEntry(base: JsonRecord, server: ServerFields): ZcodeSessionMcpServer | undefined {
  if (typeof server.command !== "string" || !server.command) return undefined;
  return {
    ...base,
    command: server.command,
    ...(typeof server.cwd === "string" && server.cwd ? { cwd: server.cwd } : {}),
    args: stringList(server.args),
    env: nameValueList(server.env),
  };
}

function remoteEntry(base: JsonRecord, server: ServerFields): ZcodeSessionMcpServer | undefined {
  if ((server.type !== "http" && server.type !== "sse") || typeof server.url !== "string" || !server.url) return undefined;
  const oauth = oauthOf(server.oauth);
  return { ...base, type: server.type, url: server.url, headers: nameValueList(server.headers), ...(oauth ? { oauth } : {}) };
}

/**
 * A server ZCode loaded from config, in the shape of the protocol. Only fields
 * the protocol accepts are carried over: one unknown key and the app-server
 * rejects the whole session.
 */
function configuredEntry(name: string, scope: ConfigScope, server: JsonRecord): ZcodeSessionMcpServer | undefined {
  const base = { name, scope, ...sharedOptions(server) };
  return server.type === "stdio" ? stdioEntry(base, server) : remoteEntry(base, server);
}

/** A server Paseo supplies. It carries no scope: a scope names the ZCode config file a server came from. */
function paseoEntry(name: string, server: ProviderMcpServerConfig): ZcodeSessionMcpServer | undefined {
  const base = { name, ...(server.alwaysLoad === undefined ? {} : { alwaysLoad: server.alwaysLoad }) };
  return server.type === "stdio" ? stdioEntry(base, server) : remoteEntry(base, server);
}

/**
 * ZCode adds the working directory to a `filesystem` stdio server that lists
 * none, but only among servers it loaded itself.
 */
function withFilesystemWorkingDirectory(servers: Map<string, ZcodeSessionMcpServer | undefined>, workingDirectory: string): void {
  const filesystem = servers.get("filesystem");
  if (!filesystem || !Array.isArray(filesystem.args)) return;
  const args = stringList(filesystem.args);
  if (!args.some((arg) => arg.includes(FILESYSTEM_SERVER_PACKAGE))) return;
  let directory = false;
  try {
    directory = statSync(workingDirectory).isDirectory();
  } catch {
    // A working directory that cannot be reached adds nothing.
  }
  if (!directory) return;
  const key = (value: string) => {
    const normalized = value.trim().replace(/[\\/]+$/, "");
    return platform() === "win32" ? normalized.toLowerCase() : normalized;
  };
  if (!args.some((arg) => key(arg) === key(workingDirectory))) filesystem.args = [...args, workingDirectory];
}

/**
 * The `mcpServers` of a ZCode session, or undefined when Paseo supplies none.
 *
 * The app-server takes a session's servers as a replacement for the ones its
 * config files define, so the list keeps those and lets Paseo's override them
 * by name. Paseo's `paseo` server carries the agent's identity in its URL;
 * loaded from ZCode's own config instead, it has none and the daemon treats
 * every call as a top-level one: a subagent never reports back to the agent
 * that created it.
 */
export function resolveZcodeSessionMcpServers(input: {
  paseo: Readonly<Record<string, ProviderMcpServerConfig>>;
  cwd: string;
  homeDir?: string;
  warn?: (message: string, detail?: Record<string, unknown>) => void;
}): ZcodeSessionMcpServer[] | undefined {
  const paseo = Object.entries(input.paseo ?? {});
  // Nothing of Paseo's to add: the app-server loads its own config as it always did.
  if (paseo.length === 0) return undefined;

  const warn = input.warn ?? (() => {});
  const workingDirectory = resolve(input.cwd);
  // Later files and then Paseo override by name; undefined keeps a server ZCode would leave off.
  const servers = new Map<string, ZcodeSessionMcpServer | undefined>();
  for (const source of configSources(workingDirectory, input.homeDir ?? homedir())) {
    const configured = serversOf(source.path, "mcp");
    // A config file without MCP servers falls back to the older `.agents/mcp.json` beside it.
    const legacy = source.legacy && Object.keys(configured).length === 0 ? source.legacy : undefined;
    const file = legacy ?? source.path;
    for (const [name, raw] of Object.entries(legacy ? serversOf(legacy, "mcpServers") : configured)) {
      let server = normalizeConfiguredServer(raw);
      if (source.scope === "workspace") server = againstBase(server, baseDirectory(source.path));
      const entry = server.enabled === false ? undefined : configuredEntry(name, source.scope, server);
      servers.set(name, entry);
      if (server.enabled !== false && !entry) {
        warn("ZCode MCP server left out: a type ZCode does not know, or no command or url", { server: name, config: file });
      }
    }
  }
  for (const [name, server] of paseo) {
    const entry = paseoEntry(name, server);
    servers.set(name, entry);
    if (!entry) warn("Paseo MCP server left out: no command or url", { server: name });
  }
  withFilesystemWorkingDirectory(servers, workingDirectory);
  return [...servers.values()].filter((server): server is ZcodeSessionMcpServer => server !== undefined);
}
