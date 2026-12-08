/**
 * Repository discovery for a workspace opened on a folder that merely holds
 * repositories (e.g. `games/{baby-sit,game-worker}`). git resolves upwards
 * only, so the panel has to look downwards itself. This module is the cheap
 * half — a `.git` probe decides which folders are candidates; git confirms
 * them in `gitRepos`.
 */

import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * `<workspace>/a/.git` and `<workspace>/a/b/.git` are probed; deeper nesting
 * is a project tree, not a folder of repositories.
 */
export const DISCOVERY_MAX_DEPTH = 2;

/** Keeps the picker usable and bounds the git processes spent on confirming candidates. */
export const DISCOVERY_MAX_REPOS = 50;

/** Dependency trees keep the `.git` of git dependencies; these are not the workspace's repositories. */
const SKIP_DIRS = new Set(["node_modules"]);

export interface RepositoryScan {
  /** Working-tree folders holding a `.git` entry, sorted by path, at most DISCOVERY_MAX_REPOS. */
  dirs: string[];
  /** More were found than are listed. */
  truncated: boolean;
}

async function hasGitEntry(dir: string): Promise<boolean> {
  try {
    // stat follows symlinks, so a linked checkout and a linked `.git` both count.
    await stat(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Find folders with a `.git` entry: the directory of an ordinary repository
 * or the gitdir pointer file of a worktree or submodule. A repository found
 * is not descended into — checkouts nested inside it belong to it, not to
 * the workspace. Symbolic links are probed but never walked, which keeps
 * link cycles harmless.
 */
export async function scanRepositoryDirs(workspaceDir: string): Promise<RepositoryScan> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable or gone meanwhile: nothing to offer there
    }
    const folders = entries.filter(
      (entry) =>
        !entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()),
    );
    await Promise.all(
      folders.map(async (entry) => {
        const child = join(dir, entry.name);
        if (await hasGitEntry(child)) {
          found.push(child);
        } else if (entry.isDirectory() && depth < DISCOVERY_MAX_DEPTH) {
          await walk(child, depth + 1);
        }
      }),
    );
  };
  await walk(workspaceDir, 1);
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { dirs: found.slice(0, DISCOVERY_MAX_REPOS), truncated: found.length > DISCOVERY_MAX_REPOS };
}

/** A repository's path below the workspace folder, "/"-separated, as the picker labels it. */
export function repositoryName(workspaceDir: string, dir: string): string {
  return relative(workspaceDir, dir).split(sep).join("/");
}
