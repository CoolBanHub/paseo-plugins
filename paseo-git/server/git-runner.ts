import { execCommand } from "@getpaseo/plugin/server";

/**
 * Default environment variables applied to every git invocation:
 * - `LC_ALL=C` keeps git's human-readable messages stable;
 * - `GIT_OPTIONAL_LOCKS=0` avoids touching the index during read-only commands;
 * - `GIT_EDITOR=true` / `GIT_SEQUENCE_EDITOR=true` keep merge/rebase/cherry-pick
 *   continues non-interactive when the daemon runs without a TTY (otherwise git
 *   tries to launch vi and fails).
 */
export const DEFAULT_GIT_ENV: Readonly<Record<string, string>> = {
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
};

/**
 * Compose the child-process environment for git. `DEFAULT_GIT_ENV` overrides
 * interactive daemon defaults while `extraEnv` (proxy vars or explicit caller
 * overrides) wins over everything.
 */
export function buildGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  return { ...baseEnv, ...DEFAULT_GIT_ENV, ...extraEnv };
}

/**
 * Thin wrapper over the SDK process helper. `extraEnv` carries the proxy
 * variables derived from the plugin's proxy settings and wins over the daemon
 * environment and built-in defaults.
 */
export async function runGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = 15_000,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<string> {
  const { stdout } = await execCommand("git", [...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: buildGitEnv(process.env, extraEnv),
  });
  return stdout;
}
