/**
 * Which repository a workspace panel shows. Every RPC of the panel targets
 * one path; the rule that picks it lives here so it stays testable.
 */

import type { ReposResult } from "../shared/types";

/** What the daemon reported about the workspace folder: a result, "failed", or null while the answer is pending. */
export type RepoDiscovery = ReposResult | "failed" | null;

/**
 * The path every RPC of the panel targets. A workspace inside a repository —
 * or one the daemon could not inspect — is its own directory, as it always
 * was. A folder of repositories offers them one at a time: the one the user
 * picked while it is still there, otherwise the first.
 */
export function resolveRepoPath(
  directory: string | null | undefined,
  discovery: RepoDiscovery,
  picked: string | null,
): string | null {
  if (!directory || discovery === null) return null;
  const repos = discovery !== "failed" && discovery.ok ? discovery.repos : [];
  return repos.find((repo) => repo.path === picked)?.path ?? repos[0]?.path ?? directory;
}
