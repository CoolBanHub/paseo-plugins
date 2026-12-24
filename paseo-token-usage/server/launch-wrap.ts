import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import { launcherPath, tapPath } from "./paths.ts";
import type { TokenUsageProvider } from "../shared/usage";

/**
 * How a session's provider is started behind the tap.
 *
 * Paseo runs a provider it is told to wrap as `[...wrap, command, ...args]`,
 * so the wrap names the launcher, which runs the tap with Node and hands it
 * the command. Paseo is asked for the launch wrap through the session-open
 * hook; it only honours one for a provider whose snapshot says so, and refuses
 * the whole session otherwise, which is why that is checked first.
 */

export const SHELL_PATH = "/bin/sh";

/** Platforms where the launcher's `/bin/sh` exists. */
export function platformSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux";
}

export interface LaunchWrapParts {
  shellPath?: string;
  nodePath: string;
  launcher: string;
  tap: string;
  socketPath: string;
  provider: TokenUsageProvider;
  agentId: string;
}

/** What the session-open hook returns as `wrap`: the provider runs as the tap's child. */
export function buildLaunchWrap(parts: LaunchWrapParts): PluginLaunchWrap {
  return [
    parts.shellPath ?? SHELL_PATH,
    parts.launcher,
    parts.nodePath,
    parts.tap,
    parts.socketPath,
    parts.provider,
    parts.agentId,
  ];
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type TapCheck = { ok: true } | { ok: false; error: string };

export interface TapCheckOptions {
  shellPath?: string;
  nodePath: string;
  launcher: string;
  tap: string;
  timeoutMs?: number;
}

/**
 * The command behind the tap in the check: it says by its exit code whether
 * the variable reached it, passes its input through unchanged (`cat` keeps
 * what `$(…)` would trim), prints a marker, and leaves with a code of its own.
 */
const CHECK_COMMAND = [
  'if [ -n "${ELECTRON_RUN_AS_NODE+x}" ]; then exit 65; fi',
  "cat",
  "printf tap-ok",
  "exit 7",
].join("; ");

const CHECK_COMMAND_KEEPING_VARIABLE = CHECK_COMMAND.replace(
  'if [ -n "${ELECTRON_RUN_AS_NODE+x}" ]; then exit 65; fi',
  'if [ -z "${ELECTRON_RUN_AS_NODE+x}" ]; then exit 66; fi',
);

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Starts the launcher the way the wrap does, with the check's command behind
 * it. The launcher itself puts `--` in front of what Paseo was going to run.
 */
function runLauncher(options: TapCheckOptions, command: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  const shell = options.shellPath ?? SHELL_PATH;
  return new Promise((resolve, reject) => {
    const child = spawn(
      shell,
      [options.launcher, options.nodePath, options.tap, "-", "selftest", "selftest", shell, "-c", command],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("计数进程自检超时"));
    }, options.timeoutMs ?? 20_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end("ping\n");
  });
}

/** Whether a run came through as the command left it. The two exit codes are the command's own verdicts on the variable. */
function judged(result: RunResult): TapCheck {
  if (result.code === 65) return { ok: false, error: "启动器加的环境变量传给了被包住的命令" };
  if (result.code === 66) return { ok: false, error: "命令需要的环境变量被计数进程去掉了" };
  if (result.code !== 7 || result.stdout !== "ping\ntap-ok") {
    const detail = [result.code === null ? "没有退出码" : `退出码 ${result.code}`, result.stderr.trim()]
      .filter(Boolean)
      .join("，");
    return { ok: false, error: `命令的输出或退出码没有原样通过${detail ? `（${detail}）` : ""}` };
  }
  return { ok: true };
}

/**
 * Runs the tap once on this machine, the way Paseo will: behind the launcher,
 * and without the variable Paseo strips from what it starts. The command
 * behind must come through untouched, with its input, its output, its exit
 * code, and without the variable the launcher added for the tap. A second run
 * starts with the variable already set, the way a session Paseo runs on its
 * own Claude CLI does, and checks the tap leaves it on the command.
 *
 * A tap that fails here is never put in front of a session.
 */
export async function checkTap(options: TapCheckOptions): Promise<TapCheck> {
  if (!platformSupported()) return { ok: false, error: "Token 用量只在 macOS 和 Linux 上统计" };
  for (const path of [options.shellPath ?? SHELL_PATH, options.nodePath]) {
    if (!isExecutable(path)) return { ok: false, error: `无法运行 ${path}` };
  }
  for (const path of [options.launcher, options.tap]) {
    if (!existsSync(path)) return { ok: false, error: `找不到计数程序 ${path}` };
  }
  const base = { ...process.env } as NodeJS.ProcessEnv;
  // Paseo strips this from the environment of the processes it starts; the check starts the same way.
  delete base.ELECTRON_RUN_AS_NODE;
  try {
    const dropped = judged(await runLauncher(options, CHECK_COMMAND, base));
    if (!dropped.ok) return dropped;
    return judged(await runLauncher(options, CHECK_COMMAND_KEEPING_VARIABLE, { ...base, ELECTRON_RUN_AS_NODE: "1" }));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
