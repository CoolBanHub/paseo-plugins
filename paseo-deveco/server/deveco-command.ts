import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

export interface DevecoLaunch {
  /** Executable Paseo starts. */
  command: string;
  /** Arguments placed before the `acp` subcommand. */
  args: string[];
}

export interface ResolveDevecoOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  /** Last-resort Node executable, when the daemon itself runs on Node. */
  execPath?: string;
}

interface ResolveContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  execPath: string;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function nodeNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["node.exe", "node"] : ["node"];
}

function devecoNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["deveco.cmd", "deveco.exe", "deveco.bat", "deveco"] : ["deveco"];
}

function pathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(platform === "win32" ? ";" : delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

function versionOf(name: string): number[] {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(name);
  return match ? match[1].split(".").map((part) => Number.parseInt(part, 10)) : [];
}

function compareVersionsDesc(left: string, right: string): number {
  const a = versionOf(left);
  const b = versionOf(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return right.localeCompare(left);
}

function readDirectory(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function nvmVersionDirectories(home: string): string[] {
  return readDirectory(join(home, ".nvm", "versions", "node")).sort(compareVersionsDesc);
}

function findInDirectory(directory: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const candidate = join(directory, name);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * A `deveco` installed from npm is a small Node wrapper next to a compiled
 * platform binary. Start the platform binary itself when it is there, so the
 * daemon does not need a Node executable on its PATH to run sessions.
 */
function platformPackageNames(platform: NodeJS.Platform, arch: string): string[] {
  const platformName =
    platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform;
  const archName = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : arch;
  const base = `deveco-code-${platformName}-${archName}`;
  if (archName !== "x64") return [base];
  return [base, `${base}-baseline`];
}

function findPlatformBinary(wrapperPath: string, context: ResolveContext): string | undefined {
  const wrapperDir = dirname(wrapperPath);
  const cached = join(wrapperDir, ".deveco");
  if (isFile(cached)) return realpath(cached);

  const binName = context.platform === "win32" ? "deveco.exe" : "deveco";
  const packages = platformPackageNames(context.platform, context.arch);
  let current = wrapperDir;
  for (let depth = 0; depth < 16; depth += 1) {
    for (const pkg of packages) {
      const candidates = [
        join(current, "node_modules", "@deveco", pkg, "bin", binName),
        join(
          current,
          "node_modules",
          "@deveco",
          "deveco-code",
          "node_modules",
          "@deveco",
          pkg,
          "bin",
          binName,
        ),
      ];
      for (const candidate of candidates) {
        if (isFile(candidate)) return realpath(candidate);
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function isNodeScript(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(256);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, length).toString("utf8");
    return /^#![^\n]*\bnode(?:js)?\b/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function resolveNodePath(context: ResolveContext): string | undefined {
  const fromEnv = context.env.DEVECO_NODE_PATH;
  if (fromEnv && isFile(fromEnv)) return fromEnv;

  const names = nodeNames(context.platform);
  for (const directory of pathDirs(context.env, context.platform)) {
    const found = findInDirectory(directory, names);
    if (found) return found;
  }

  for (const version of nvmVersionDirectories(context.home)) {
    const nodeHome = join(context.home, ".nvm", "versions", "node", version);
    const directories = context.platform === "win32" ? [nodeHome] : [join(nodeHome, "bin")];
    for (const directory of directories) {
      const found = findInDirectory(directory, names);
      if (found) return found;
    }
  }

  const common =
    context.platform === "win32"
      ? [context.env.NVM_HOME ?? join(context.home, "AppData", "Roaming", "nvm")]
      : [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(context.home, ".local", "bin"),
          join(context.home, ".volta", "bin"),
          join(context.home, ".bun", "bin"),
          join(context.home, ".npm-global", "bin"),
        ];
  for (const directory of common) {
    const found = findInDirectory(directory, names);
    if (found) return found;
  }

  const own = context.execPath;
  if (own) {
    const name = basename(own).toLowerCase();
    if ((name === "node" || name === "node.exe") && isFile(own)) return own;
  }
  return undefined;
}

function devecoCandidates(context: ResolveContext): string[] {
  const candidates: string[] = [];
  for (const variable of [context.env.DEVECO_BIN, context.env.DEVECO_BIN_PATH]) {
    if (variable && isFile(variable)) candidates.push(variable);
  }
  for (const directory of pathDirs(context.env, context.platform)) {
    const found = findInDirectory(directory, devecoNames(context.platform));
    if (found) candidates.push(found);
  }
  for (const version of nvmVersionDirectories(context.home)) {
    const nodeHome = join(context.home, ".nvm", "versions", "node", version);
    const options =
      context.platform === "win32"
        ? [
            join(nodeHome, "deveco.cmd"),
            join(nodeHome, "node_modules", "@deveco", "deveco-code", "bin", "deveco.cmd"),
          ]
        : [
            join(nodeHome, "bin", "deveco"),
            join(nodeHome, "lib", "node_modules", "@deveco", "deveco-code", "bin", "deveco"),
          ];
    for (const option of options) {
      if (isFile(option)) candidates.push(option);
    }
  }
  const common =
    context.platform === "win32"
      ? [
          join(
            context.env.APPDATA ?? join(context.home, "AppData", "Roaming"),
            "npm",
            "deveco.cmd",
          ),
        ]
      : [
          join(context.home, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(context.home, ".volta", "bin"),
          join(context.home, ".bun", "bin"),
          join(context.home, ".npm-global", "bin"),
        ];
  for (const directory of common) {
    const found = findInDirectory(directory, devecoNames(context.platform));
    if (found) candidates.push(found);
  }
  return [...new Set(candidates)];
}

/**
 * Work out how to start the DevEco Code CLI for this daemon.
 *
 * Resolution order: DEVECO_BIN, DEVECO_BIN_PATH, `deveco` on PATH, the newest
 * nvm-managed Node prefix, then common npm/Homebrew locations. A Node wrapper
 * is resolved to the compiled platform binary beside it when possible, and
 * otherwise run through a real Node executable (`DEVECO_NODE_PATH`, PATH, nvm,
 * Homebrew).
 */
export function resolveDevecoLaunch(options: ResolveDevecoOptions = {}): DevecoLaunch | undefined {
  const context: ResolveContext = {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    home: options.home ?? homedir(),
    execPath: options.execPath ?? process.execPath,
  };

  for (const candidate of devecoCandidates(context)) {
    const real = realpath(candidate);
    if (!isFile(real)) continue;
    const binary = findPlatformBinary(real, context);
    if (binary) return { command: binary, args: [] };
    if (context.platform !== "win32" && isNodeScript(real)) {
      const node = resolveNodePath(context);
      if (node) return { command: node, args: [real] };
    }
    return { command: real, args: [] };
  }
  return undefined;
}

/** The complete launch command including the ACP subcommand. */
export function resolveDevecoCommand(
  options: ResolveDevecoOptions = {},
): readonly [string, ...string[]] | undefined {
  const launch = resolveDevecoLaunch(options);
  return launch ? [launch.command, ...launch.args, "acp"] : undefined;
}
