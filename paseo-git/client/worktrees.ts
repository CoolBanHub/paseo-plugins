/**
 * What the panel says of a worktree, as plain functions of the entry
 * gitWorktrees returned: its row, and the dialog its row opens. The wording
 * lives here so it stays testable; the views only render it.
 */

// The extension is explicit: the tests load this file straight into Node.
import { basename } from "./format.ts";
import type { WorktreeBase, WorktreeEntry, WorktreeStatus } from "../shared/types";

/** A commit git can be asked for: a full id that is not an unborn HEAD's forty zeros. */
const hasCommit = (head: string): boolean => /^[0-9a-f]{40}$/.test(head) && !/^0+$/.test(head);

/** Where a worktree is checked out: its branch, the commit it stands detached at, or that it has no commit yet. */
export function branchLabel(entry: Pick<WorktreeEntry, "branch" | "head">): string {
  if (entry.branch) return entry.branch.replace(/^refs\/heads\//, "");
  return hasCommit(entry.head) ? `分离 ${entry.head.slice(0, 8)}` : "还没有提交";
}

/**
 * The name of a worktree's row for assistive technology. A name stands in
 * for what the control shows, so it says all of it: where the worktree is
 * checked out, how it stands against the main one, what it has not
 * committed, and its newest commit.
 */
export function rowLabel(entry: WorktreeEntry): string {
  return [`worktree ${basename(entry.path)}`, branchLabel(entry), baseText(entry.base), changesText(entry), entry.latest ? `最新提交 ${entry.latest.subject}` : null]
    .filter(Boolean)
    .join("，");
}

/** The main worktree by its branch; 「主 worktree」 when it is detached or bare. */
const mainName = (base: WorktreeBase | null | undefined): string => base?.branch ?? "主 worktree";

/** Changes a worktree has not committed: staged, unstaged and untracked alike, counted as the status header counts them. */
export function changeCount(status: WorktreeStatus): number {
  return status.staged + status.unstaged + status.untracked;
}

/**
 * A worktree's uncommitted changes for its row: null when there are none. A
 * worktree whose folder cannot be read says so instead — gone from the disk,
 * or unreadable for another reason — and one the daemon did not read at all
 * (it is still on the previous bundle) says nothing.
 */
export function changesText(entry: Pick<WorktreeEntry, "status" | "prunable">): string | null {
  const { status, prunable } = entry;
  if (status === undefined) return null;
  if (status === null) return prunable ? "目录已不存在" : "读不到改动";
  const count = changeCount(status);
  return count > 0 ? `${count} 处改动未提交` : null;
}

/**
 * How a worktree stands against the main one: the commits it holds that the
 * main one lacks, and the reverse. Null when they hold the same commits, and
 * when there is nothing to compare (either HEAD unborn) or nothing was read.
 */
export function baseText(base: WorktreeBase | null | undefined): string | null {
  if (!base) return null;
  // A branch is named with a space before it; 「主 worktree」 joins the verb as one phrase.
  const name = base.branch ? ` ${base.branch}` : "主 worktree";
  if (base.ahead > 0 && base.behind > 0) return `领先${name} ${base.ahead} 个提交，落后 ${base.behind} 个`;
  if (base.ahead > 0) return `领先${name} ${base.ahead} 个提交`;
  if (base.behind > 0) return `落后${name} ${base.behind} 个提交`;
  return null;
}

/**
 * Why a worktree's list of its own commits is empty: the main worktree
 * already has them all, and may hold more that this one lacks.
 */
export function caughtUpText(base: WorktreeBase | null | undefined): string {
  const behind = base?.behind ?? 0;
  const caughtUp = `${mainName(base)} 上已经有这里的全部提交`;
  return behind > 0 ? `${caughtUp}，另有 ${behind} 个提交这里还没有` : caughtUp;
}

/**
 * How the worktree's branch stands against its upstream, as its own status
 * reports it; null without an upstream. The commits to push come first, as
 * in the integrate dialog.
 */
export function upstreamText(status: WorktreeStatus | null | undefined): string | null {
  const { upstream, ahead, behind } = status ?? {};
  if (!upstream || ahead === null || ahead === undefined || behind === null || behind === undefined) return null;
  if (ahead === 0 && behind === 0) return `与 ${upstream} 一致`;
  return [ahead > 0 ? `领先 ${upstream} ${ahead} 个` : "", behind > 0 ? `落后 ${upstream} ${behind} 个` : ""].filter(Boolean).join("、");
}

/**
 * The commits a worktree holds that the main one lacks, as git.log takes a
 * ref: the two HEADs by hash, so a name shared with a tag cannot send the
 * list elsewhere. Null when this worktree has no commit to list; its whole
 * history when the main one has none to measure from.
 */
export function commitsAhead(mainHead: string, head: string): string | null {
  if (!hasCommit(head)) return null;
  return hasCommit(mainHead) ? `${mainHead}..${head}` : head;
}
