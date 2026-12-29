/**
 * Plain data types shared by the daemon-side git operations and the panel
 * client. The client bundle cannot import from server/, so every type the
 * UI renders lives here.
 */

export interface RawError {
  ok: boolean;
  error: string | null;
}

export type GitRun = (args: readonly string[], cwd: string, timeoutMs?: number) => Promise<string>;

export interface RepoCandidate {
  /** Working-tree folder of the repository. */
  path: string;
  /** Path below the workspace folder, "/"-separated. */
  name: string;
}

export interface ReposResult extends RawError {
  /** Repositories nested in the workspace folder; empty when the workspace itself sits inside a repository. */
  repos: RepoCandidate[];
  /** More repositories exist than are listed. */
  truncated: boolean;
}

export interface StatusResult extends RawError {
  root: string | null;
  currentBranch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  head: string | null;
}

export interface BranchEntry {
  name: string;
  shortName: string;
  hash: string;
  subject: string;
  date: string;
}

export interface LocalBranchEntry extends BranchEntry {
  isCurrent: boolean;
  /** Upstream tracking ref short name (e.g. "origin/main"); null when unset. */
  upstream: string | null;
  /** Commits the branch has/lacks against its upstream (null without one). */
  ahead: number | null;
  behind: number | null;
}

export interface BranchesResult extends RawError {
  locals: LocalBranchEntry[];
  remotes: BranchEntry[];
}

export interface CommitSummary {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string;
  committerName: string;
  committerEmail: string;
  committerDate: string;
  refs: string[];
  subject: string;
  body: string;
}

export interface LogResult extends RawError {
  commits: CommitSummary[];
  hasMore: boolean;
}

export interface CommitFile {
  path: string;
  oldPath: string | null;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  status: string;
}

export interface CommitDetail extends RawError {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string;
  committerName: string;
  committerEmail: string;
  committerDate: string;
  subject: string;
  body: string;
  files: CommitFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface TagEntry {
  name: string;
  shortName: string;
  /** Tag object hash when annotated, otherwise the commit hash. */
  hash: string;
  /** The commit the tag ultimately points at (peeled for annotated tags). */
  commitHash: string;
  subject: string;
  date: string;
  annotated: boolean;
}

export interface TagsResult extends RawError {
  tags: TagEntry[];
  /**
   * The remote a tag deletion deletes from as well, read with the list the
   * panel shows (`gitTagList`); null when there is none to choose. The bare
   * tag list leaves it out.
   */
  remote?: string | null;
}

/** What `git status` says in a worktree: the changes it has not committed, and where its branch stands against its upstream. */
export interface WorktreeStatus {
  staged: number;
  unstaged: number;
  untracked: number;
  /** Upstream tracking ref short name (e.g. "origin/main"); null when unset. */
  upstream: string | null;
  /** Commits the branch has/lacks against its upstream (null without one). */
  ahead: number | null;
  behind: number | null;
}

/** Where a worktree's HEAD stands against the main worktree's: what it holds that the main one does not, and the reverse. */
export interface WorktreeBase {
  /** The main worktree's branch by its own name (e.g. "main"); null when it is detached or bare. */
  branch: string | null;
  /** Commits this worktree holds that the main one lacks. */
  ahead: number;
  /** Commits the main worktree holds that this one lacks. */
  behind: number;
}

/** The newest commit of a worktree. */
export interface WorktreeCommit {
  hash: string;
  shortHash: string;
  subject: string;
  /** Committer date, ISO 8601. */
  date: string;
}

export interface WorktreeEntry {
  path: string;
  /** HEAD commit; forty zeros while the HEAD is unborn. */
  head: string;
  /** Full branch ref; null for detached or bare worktrees. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  isMain: boolean;
  // What follows is read next to the entry by gitWorktrees, which always sets it. It is
  // optional because a daemon still on the previous bundle leaves it out, and the panel
  // then lists the worktree as it used to.
  /** git cannot find the worktree's folder any more, and `git worktree prune` would drop its record. */
  prunable?: boolean;
  /** The worktree the panel's own folder sits in, which need not be the main one. */
  isCurrent?: boolean;
  /** Null when the folder cannot be read (a prunable worktree, a bare repository). */
  status?: WorktreeStatus | null;
  /** Null when either HEAD is unborn, so there is nothing to compare. */
  base?: WorktreeBase | null;
  /** Null while the HEAD is unborn. */
  latest?: WorktreeCommit | null;
}

export interface WorktreesResult extends RawError {
  worktrees: WorktreeEntry[];
}

export interface ActionResult extends RawError {
  message: string | null;
}

/** How `git pull` integrates commits the remote holds that the branch lacks. */
export type PullStrategy = "ff-only" | "merge" | "rebase";

/**
 * How far a branch and its upstream have drifted, counted after the tracking
 * refs were refreshed — so `behind` is the remote's truth, not the panel's
 * possibly stale ↑/↓.
 */
export interface BranchGap {
  /** Upstream, short-named like `origin/main`. */
  upstream: string;
  /** Commits the remote holds that the branch lacks. */
  behind: number;
  /** Commits the branch holds that the remote lacks. */
  ahead: number;
  /** Whether a plain `git pull` rebases on this branch; the panel preselects that choice. */
  pullRebase: boolean;
}

/** How a push came out, once it has ended. */
export interface PushResult extends ActionResult {
  /** True when the push was refused only because the branch has no upstream. */
  needsUpstream: boolean;
  /** Set when the remote refused the push because it holds commits the branch lacks. */
  rejected: BranchGap | null;
}

/**
 * A repository's push as the daemon has it. A push goes on in the background — a pre-push
 * hook may take minutes, longer than a call into the daemon may wait — so starting one
 * answers this at once, and asking about it answers it until the push has ended.
 */
export interface PushState {
  /** The push is still going; its result is not in yet. */
  running: boolean;
  /** When the push started, in milliseconds since the epoch; null when this daemon started none. */
  startedAt: number | null;
  /** How the push came out, once it has ended; null while it runs and when none was started. */
  result: PushResult | null;
}

export interface PathsResult extends RawError {
  dir: string;
  dirs: string[];
  files: string[];
}

/** One working-tree change row; a path staged AND modified twice yields two rows. */
export interface ChangeEntry {
  path: string;
  oldPath: string | null;
  /** Status letter: A/M/D/R/C/T for changes, U-family collapsed to "U". */
  status: string;
  staged: boolean;
  untracked: boolean;
  conflict: boolean;
}

export interface ChangesResult extends RawError {
  entries: ChangeEntry[];
}

export interface DiffResult extends RawError {
  /** Unified diff text, already trimmed to maxLines. */
  text: string;
  truncated: boolean;
  binary: boolean;
}

export interface StashFile {
  path: string;
  status: string;
}

export interface StashEntry {
  /** Position in `git stash list` order (0 = newest). */
  index: number;
  /** Ref selector, e.g. "stash@{0}". */
  label: string;
  subject: string;
  date: string;
  files: StashFile[];
}

export interface StashListResult extends RawError {
  stashes: StashEntry[];
}

export type SequenceKind = "none" | "merge" | "rebase" | "cherryPick" | "revert";

/** Ongoing merge/rebase/cherry-pick/revert state read from .git bookkeeping files. */
export interface SequenceState extends RawError {
  kind: SequenceKind;
  /** Merge: the ref being merged; rebase: the branch being rebased. */
  branch: string | null;
  step: number | null;
  total: number | null;
  /** Unmerged paths while a sequence is in progress. */
  conflicts: string[];
}

export interface RecentMessagesResult extends RawError {
  messages: string[];
}
