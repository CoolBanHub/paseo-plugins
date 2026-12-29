/**
 * Git operations for the git-manager panel. Every command goes through an
 * injected runner so tests can exercise the real `git` binary while the
 * daemon wires in the SDK process helper.
 */

import { access, readFile, realpath, unlink } from "node:fs/promises";
import {
  basename as pathBasename,
  dirname as pathDirname,
  isAbsolute as pathIsAbsolute,
  join as pathJoin,
} from "node:path";
import { repositoryName, scanRepositoryDirs } from "./repo-discovery.ts";
import type {
  ActionResult,
  BranchEntry,
  BranchesResult,
  BranchGap,
  ChangeEntry,
  ChangesResult,
  CommitDetail,
  CommitFile,
  CommitSummary,
  DiffResult,
  GitRun,
  LocalBranchEntry,
  LogResult,
  PathsResult,
  PullStrategy,
  PushResult,
  PushState,
  RawError,
  RecentMessagesResult,
  RepoCandidate,
  ReposResult,
  SequenceKind,
  SequenceState,
  StashEntry,
  StashListResult,
  StatusResult,
  TagEntry,
  TagsResult,
  WorktreeEntry,
  WorktreesResult,
} from "../shared/types";

export type {
  ActionResult,
  BranchEntry,
  BranchesResult,
  BranchGap,
  ChangeEntry,
  ChangesResult,
  CommitDetail,
  CommitFile,
  CommitSummary,
  DiffResult,
  GitRun,
  LocalBranchEntry,
  LogResult,
  PathsResult,
  PullStrategy,
  PushResult,
  PushState,
  RawError,
  RecentMessagesResult,
  RepoCandidate,
  ReposResult,
  SequenceKind,
  SequenceState,
  StashEntry,
  StashListResult,
  StatusResult,
  TagEntry,
  TagsResult,
  WorktreeEntry,
  WorktreesResult,
};

const FS = "\u001f"; // unit separator between fields of one record
const RS = "\u001e"; // record separator between commits
const US = "\u0001"; // separator between for-each-ref fields

// Author and committer are both "name + email": the same name can hide
// several identities, so the UI needs both pairs to tell commits apart.
const LOG_FORMAT = ["%H", "%h", "%P", "%an", "%ae", "%aI", "%cn", "%ce", "%cI", "%D", "%s", "%b"].join(FS) + RS;
const SHOW_FORMAT = ["%H", "%h", "%P", "%an", "%ae", "%aI", "%cn", "%ce", "%cI", "%D", "%s", "%b"].join(FS) + RS;
const REF_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(objectname)",
  "%(committerdate:iso8601-strict)",
  "%(if)%(HEAD)%(then)1%(else)0%(end)",
  "%(subject)",
  "%(upstream:short)",
  "%(upstream:track,nobracket)",
].join(US);
const TAG_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(objectname)",
  "%(objecttype)",
  "%(*objectname)",
  "%(creatordate:iso8601-strict)",
  "%(subject)",
].join(US);

/** Ref names only: rejects leading dashes (option injection) and shell-unsafe bytes. */
export function isValidRefName(name: string): boolean {
  return /^(?!-)[A-Za-z0-9][A-Za-z0-9._/@+-]*$/.test(name);
}

/**
 * A checkout/commit target must be a plain object name: a full or abbreviated
 * hex object id, or a ref expression the same character class allows. Values
 * starting with "-" would be parsed as git options by the child process
 * (e.g. `--output=...` can write files), so they are rejected outright.
 */
export function isValidRevision(revision: string): boolean {
  return revision.length > 0 && revision.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/+@-]*$/.test(revision);
}

/** A full or abbreviated commit hash. */
export function isValidCommitHash(hash: string): boolean {
  return /^[0-9a-fA-F]{4,64}$/.test(hash);
}

/** Every ref the repository lists, as rows of [full name, git's short name]. */
async function listedRefs(run: GitRun, cwd: string, pattern?: string): Promise<string[][]> {
  const args = ["for-each-ref", "--format=%(refname)%00%(refname:short)"];
  if (pattern !== undefined) args.push(pattern);
  const body = await runChecked(run, args, cwd);
  return body.split("\n").map((line) => line.split("\0"));
}

/**
 * Whether an operation may name an existing ref by what came in. Names made in
 * the panel follow the character rule; refs made elsewhere (中文版, say) fail it
 * although the panel lists them like any other, so those pass when git lists
 * that very spelling, full or short. Nothing unlisted reaches the command line,
 * and no name starting with a dash does either: git lists those like any other
 * (`-x`), which does not make them safe as an argument.
 */
async function knownRef(run: GitRun, cwd: string, ref: string): Promise<boolean> {
  if (isValidRefName(ref)) return true;
  if (ref.startsWith("-")) return false;
  try {
    const rows = await listedRefs(run, cwd);
    return rows.some(([full, short]) => full === ref || short === ref);
  } catch {
    return false;
  }
}

/**
 * Why a failed command failed, for a toast: the first four lines of what git
 * printed — a remote it could not reach in the panel's words instead
 * (`unreachableRemote`) — else the error's own message.
 */
export function describeError(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  if (typeof stderr === "string" && stderr.trim().length > 0) {
    return unreachableRemote(stderr) ?? stderr.trim().split("\n").slice(0, 4).join("\n");
  }
  const message = err instanceof Error ? err.message : String(err);
  return message.split("\n").slice(0, 4).join("\n");
}

/**
 * Everything git printed before a command runChecked wrapped failed.
 * describeError keeps four lines for a toast, and what a hook (Git LFS upload
 * progress, a test runner) writes to stderr comes first, which can push git's
 * own verdict past them.
 */
export function fullStderr(err: unknown): string | null {
  const stderr = (err as { cause?: { stderr?: unknown } } | null)?.cause?.stderr;
  return typeof stderr === "string" ? stderr : null;
}

const GIT_VERDICT = /^(?:fatal|error|CONFLICT)/;

/**
 * The four lines a toast keeps, chosen from git's whole stderr by its first
 * verdict. A pull reports its fetch first — `From …` and every ref it moved —
 * so read from the top, the four lines are all that and none of the refusal.
 * What follows the verdict stays in git's order, keeping the files listed
 * under an `error:` line with it. Hook output before a verdict is dropped,
 * which is why describeError does not use this for everything.
 */
export function verdictLines(stderr: string): string {
  const lines = stderr.split("\n").filter((line) => line.trim().length > 0);
  const from = Math.max(lines.findIndex((line) => GIT_VERDICT.test(line)), 0);
  return lines.slice(from, from + 4).join("\n");
}

/** An access refusal: the keys are the thing to look at after all, so git's words stay. */
const ACCESS_REFUSED = /Permission denied \(/;

/** What a connection that was never made came to, by the name the transport gives it. */
const NOT_CONNECTED: Readonly<Record<string, string | undefined>> = {
  "Connection refused": "被拒绝",
  "Connection timed out": "超时",
  "Operation timed out": "超时",
  "Network is unreachable": "网络不通",
  "No route to host": "网络不通",
};

/**
 * curl's reasons, after `unable to access`, for a connection that broke off.
 * What follows them otherwise is a server answering or a certificate not
 * trusted, and stays git's.
 */
const DROPPED =
  /Connection reset by peer|(?:Recv|Send) failure|SSL_ERROR_SYSCALL|HTTP2? framing|transfer closed|failed to receive handshake|GnuTLS recv error/;

/**
 * The lines a transport prints when the remote could not be reached, each with
 * what it says in the panel's words. `stderr` is read from the top: the line
 * that names the cause comes before the dropped connection it led to — `nc`
 * refusing to dial a proxy, then the connection ssh reports closed.
 */
const UNREACHABLE: readonly (readonly [RegExp, (match: RegExpExecArray) => string | null])[] = [
  // A name nothing resolves, whichever transport asked for it.
  [/^ssh: Could not resolve hostname (\S+?): /, ([, host]) => `解析不了主机名 ${host}`],
  [/^fatal: unable to (?:access '[^']*': Could not resolve (?:host|proxy): |look up )(\S+)/, ([, host]) => `解析不了主机名 ${host}`],
  // Never connected: to the host, or to the proxy a ProxyCommand was to tunnel through.
  [
    /^ssh: connect to host (\S+) port (\d+): (.+)$/,
    ([, host, port, reason]) => `连接 ${host}:${port} ${NOT_CONNECTED[reason] ?? `失败（${reason}）`}`,
  ],
  [
    /^fatal: unable to access '[^']*': Failed to connect to (\S+) port (\d+)(?: after \d+ ms)?: (.+)$/,
    ([, host, port, reason]) => `连接 ${host}:${port} ${NOT_CONNECTED[reason] ?? "失败"}`,
  ],
  [/^fatal: unable to connect to (\S+)/, ([, host]) => `连接 ${host} 失败`],
  [/^fatal: unable to access '[^']*': (?:Connection|Operation) timed out after \d+ milliseconds/, () => "连接超时"],
  [/^nc: connectx? (?:to address |to )?(\S+) port (\d+)(?: \([a-z]+\))? failed: /, ([, host, port]) => `代理 ${host}:${port} 连不上`],
  [/^fatal: unable to access '[^']*': Received HTTP code (\d+) from proxy after CONNECT$/, ([, code]) => `代理拒绝建立连接，HTTP ${code}`],
  // Connected, then dropped before the handshake. A peer ssh calls `UNKNOWN` is one reached through a ProxyCommand.
  [/^(?:kex_exchange_identification|ssh_exchange_identification|banner exchange): /, () => "SSH 连接在握手前就断了"],
  [/^Connection closed by UNKNOWN port 65535$/, () => "经代理命令转发的 SSH 连接在握手前就断了"],
  [/^Connection closed by (\S+) port (\d+)$/, ([, host, port]) => `SSH 连接被 ${host}:${port} 关闭`],
  [/^Connection reset by (\S+) port (\d+)$/, ([, host, port]) => `SSH 连接被 ${host}:${port} 重置`],
  // Broken off midway through.
  [/^(?:error: RPC failed; curl|fatal: early EOF$)/, () => "传输中断"],
  [/^fatal: unable to access '[^']*': (.+)$/, ([, reason]) => (DROPPED.test(reason) ? "连接中断" : null)],
];

/** Why the remote could not be reached, by the first line that says so; null when none does. */
function unreachableWhy(stderr: string): string | null {
  if (ACCESS_REFUSED.test(stderr)) return null;
  for (const line of stderr.split(/\r\n|\r|\n/)) {
    for (const [pattern, why] of UNREACHABLE) {
      const match = pattern.exec(line);
      const said = match === null ? null : why(match);
      if (said !== null) return said;
    }
  }
  return null;
}

/** How a remote that could not be reached is named; the cause follows it. */
const NO_REMOTE = "连不上远端仓库：";

/**
 * A remote git could not reach, in the panel's words; null for any other
 * failure, an access refusal among them. Whatever keeps a remote away — a
 * name that does not resolve, a connection refused, timed out or dropped
 * before the handshake, a proxy that will not tunnel — a fetch or a pull
 * reports with the same advice to check the access rights as a refused key.
 */
export function unreachableRemote(stderr: string): string | null {
  const why = unreachableWhy(stderr);
  return why === null ? null : `${NO_REMOTE}${why}；这是网络或代理的问题，不是密钥或权限问题，检查网络或代理后重试`;
}

/**
 * Whether git was stopped by the timeout rather than ending itself: execFile's
 * error then carries `killed`, and whatever git had printed is all there is
 * to read. Output past maxBuffer is an error of its own, without `killed`.
 */
function stoppedByTimeout(err: unknown): boolean {
  return (err as { killed?: unknown } | null)?.killed === true;
}

/** The commands that go to the remote; stopped by the timeout, the remote was still to answer. */
const REMOTE_COMMANDS: ReadonlySet<string> = new Set(["fetch", "pull", "push", "ls-remote"]);

/**
 * A command to the remote that the timeout stopped before git printed
 * anything: the remote had not answered by then — a proxy that takes the
 * connection and never speaks. The cause alone; null for anything else: git
 * ending itself, a hook whose output is there to read, a command that never
 * leaves the machine.
 */
function timedOutRemote(err: unknown, waitedMs: number | undefined): string | null {
  const stderr = (err as { stderr?: unknown }).stderr;
  if (waitedMs === undefined || !stoppedByTimeout(err) || (typeof stderr === "string" && stderr.trim().length > 0)) {
    return null;
  }
  return `等了 ${Math.ceil(waitedMs / 1000)} 秒没有回应，已中止`;
}

/**
 * Global options carried by every invocation. git quotes non-ASCII paths as
 * C-style octal escapes by default (`core.quotepath`), which turns Chinese
 * filenames into mojibake; print them verbatim instead.
 */
const GIT_GLOBAL_ARGS: readonly string[] = ["-c", "core.quotepath=false"];

async function runChecked(run: GitRun, args: readonly string[], cwd: string, timeoutMs?: number): Promise<string> {
  try {
    return await run([...GIT_GLOBAL_ARGS, ...args], cwd, timeoutMs);
  } catch (err) {
    //execFile rejects on non-zero exits; surface git's own words, keeping the whole output on `cause`.
    const timedOut = timedOutRemote(err, REMOTE_COMMANDS.has(args[0] ?? "") ? timeoutMs : undefined);
    if (timedOut === null) throw new Error(describeError(err), { cause: err });
    // execFile's own message is only "Command failed". Nor is it a refused key: that ends by itself, and quickly.
    // 多半, not 是: a pre-push hook that printed nothing for as long looks the same.
    // `remoteWhy` keeps the cause for a sentence that names the remote itself (`remoteFailure`).
    throw Object.assign(
      new Error(`${NO_REMOTE}${timedOut}；多半是网络或代理的问题，不是密钥或权限问题，检查网络或代理后重试`, { cause: err }),
      { remoteWhy: timedOut },
    );
  }
}

// ---------------------------------------------------------------------------
// repositories of the workspace folder
// ---------------------------------------------------------------------------

/** git processes confirming candidates at once. */
const DISCOVERY_CONFIRM_BATCH = 8;

/**
 * git's verdict that a folder holds no repository at all. Any other refusal
 * comes from a repository it will not operate on (dubious ownership, say).
 */
export function isNotARepository(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /not a git repository|invalid gitfile format/i.test(message);
}

/**
 * Confirm with git that a candidate is a working repository: a stray `.git`
 * folder (an aborted clone) or a worktree whose main repository is gone
 * would otherwise be offered and fail on first use. Any other refusal keeps
 * the repository listed, so the panel shows git's reason instead of hiding it.
 */
async function isWorkingRepository(run: GitRun, dir: string): Promise<boolean> {
  try {
    return (await runChecked(run, ["rev-parse", "--is-inside-work-tree"], dir)).trim() === "true";
  } catch (err) {
    return !isNotARepository(err);
  }
}

/**
 * Repositories a workspace folder offers to the panel. A workspace opened
 * inside a repository is the classic single-repository case and has nothing
 * to pick, so only a plain folder is scanned for the repositories nested in it.
 */
export async function gitRepos(run: GitRun, cwd: string): Promise<ReposResult> {
  const failed = (error: string): ReposResult => ({ ok: false, error, repos: [], truncated: false });
  try {
    await runChecked(run, ["rev-parse", "--show-toplevel"], cwd);
    return { ok: true, error: null, repos: [], truncated: false };
  } catch (err) {
    if (!isNotARepository(err)) return failed(err instanceof Error ? err.message : String(err));
  }
  const scan = await scanRepositoryDirs(cwd);
  const repos: RepoCandidate[] = [];
  for (let start = 0; start < scan.dirs.length; start += DISCOVERY_CONFIRM_BATCH) {
    const batch = scan.dirs.slice(start, start + DISCOVERY_CONFIRM_BATCH);
    const confirmed = await Promise.all(batch.map((dir) => isWorkingRepository(run, dir)));
    batch.forEach((dir, index) => {
      if (confirmed[index]) repos.push({ path: dir, name: repositoryName(cwd, dir) });
    });
  }
  return { ok: true, error: null, repos, truncated: scan.truncated };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export function parseStatusBody(body: string): Omit<StatusResult, "root" | keyof RawError> {
  const result = {
    currentBranch: null as string | null,
    detached: false,
    upstream: null as string | null,
    ahead: null as number | null,
    behind: null as number | null,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    head: null as string | null,
  };
  for (const line of body.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length).trim();
      if (value === "(detached)") {
        result.detached = true;
      } else {
        result.currentBranch = value;
      }
    } else if (line.startsWith("# branch.upstream ")) {
      result.upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const counts = line.slice("# branch.ab ".length).trim().split(/\s+/);
      // Both are counts: git prints the behind one signed ("-2"), which must not surface as negative.
      result.ahead = Math.abs(Number.parseInt(counts[0] ?? "", 10) || 0);
      result.behind = Math.abs(Number.parseInt(counts[1] ?? "", 10) || 0);
    } else if (line.startsWith("# branch.oid ")) {
      result.head = line.slice("# branch.oid ".length).trim();
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      // Ordinary and rename entries alike: "1 <XY> …" / "2 <XY> … old new".
      const index = line[2];
      const worktree = line[3];
      if (index !== undefined && index !== ".") result.staged += 1;
      if (worktree !== undefined && worktree !== ".") result.unstaged += 1;
    } else if (line.startsWith("u ")) {
      result.unstaged += 1;
    } else if (line.startsWith("? ")) {
      result.untracked += 1;
    }
  }
  return result;
}

export async function gitStatus(run: GitRun, cwd: string): Promise<StatusResult> {
  const failed = (error: string): StatusResult => ({
    ok: false,
    error,
    root: null,
    currentBranch: null,
    detached: false,
    upstream: null,
    ahead: null,
    behind: null,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    head: null,
  });
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const body = await runChecked(run, ["status", "--porcelain=v2", "--branch"], root);
    return { ok: true, error: null, root, ...parseStatusBody(body) };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// branches
// ---------------------------------------------------------------------------

/** Parse "ahead 2", "behind 3", "ahead 1, behind 2" from %(upstream:track,nobracket). */
export function parseTrackCounts(track: string): { ahead: number | null; behind: number | null } {
  if (track.trim().length === 0) return { ahead: 0, behind: 0 };
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  if (!ahead && !behind) return { ahead: null, behind: null }; // gone/diverged w/o counts
  return {
    ahead: ahead ? Number.parseInt(ahead[1] ?? "0", 10) : 0,
    behind: behind ? Number.parseInt(behind[1] ?? "0", 10) : 0,
  };
}

export function parseForEachRef(body: string): { locals: LocalBranchEntry[]; remotes: BranchEntry[] } {
  const locals: LocalBranchEntry[] = [];
  const remotes: BranchEntry[] = [];
  for (const record of body.split("\n")) {
    if (record.trim().length === 0) continue;
    const fields = record.split(US);
    if (fields.length < 8) continue;
    const [name, shortName, hash, date, headMark, subject, upstream, track] = fields;
    if (!name || !hash) continue;
    if (name.startsWith("refs/heads/")) {
      const counts = parseTrackCounts(track ?? "");
      locals.push({
        name,
        shortName: shortName ?? name.slice("refs/heads/".length),
        hash,
        subject: subject ?? "",
        date: date ?? "",
        isCurrent: headMark === "1",
        upstream: upstream && upstream.length > 0 ? upstream : null,
        ahead: upstream && upstream.length > 0 ? counts.ahead : null,
        behind: upstream && upstream.length > 0 ? counts.behind : null,
      });
    } else if (name.startsWith("refs/remotes/")) {
      // Skip the symbolic origin/HEAD pointer; it duplicates a real branch.
      if (name.endsWith("/HEAD")) continue;
      remotes.push({
        name,
        shortName: shortName ?? name.slice("refs/remotes/".length),
        hash,
        subject: subject ?? "",
        date: date ?? "",
      });
    }
  }
  return { locals, remotes };
}

export async function gitBranches(run: GitRun, cwd: string): Promise<BranchesResult> {
  const failed = (error: string): BranchesResult => ({ ok: false, error, locals: [], remotes: [] });
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  let body: string;
  try {
    body = await runChecked(
      run,
      ["for-each-ref", "--sort=-committerdate", `--format=${REF_FORMAT}`, "refs/heads", "refs/remotes"],
      root,
    );
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  // Ahead/behind come straight from for-each-ref's upstream:track field — one
  // command total instead of a rev-list per branch.
  return { ok: true, error: null, ...parseForEachRef(body) };
}

// ---------------------------------------------------------------------------
// log
// ---------------------------------------------------------------------------

export function parseLogBody(body: string): CommitSummary[] {
  const commits: CommitSummary[] = [];
  for (const rawRecord of body.split(RS)) {
    const record = rawRecord.replace(/^\n/, "");
    if (record.trim().length === 0) continue;
    const fields = record.split(FS);
    if (fields.length < 12) continue;
    const [hash, shortHash, parents, authorName, authorEmail, authorDate, committerName, committerEmail, committerDate, refs, subject, ...bodyParts] =
      fields;
    commits.push({
      hash: hash ?? "",
      shortHash: shortHash ?? "",
      parents: parents && parents.length > 0 ? parents.split(" ").filter((value) => value.length > 0) : [],
      authorName: authorName ?? "",
      authorEmail: authorEmail ?? "",
      authorDate: authorDate ?? "",
      committerName: committerName ?? "",
      committerEmail: committerEmail ?? "",
      committerDate: committerDate ?? "",
      refs: refs && refs.length > 0 ? refs.split(", ").filter((value) => value.length > 0) : [],
      subject: subject ?? "",
      body: bodyParts.join(FS).replace(/\n+$/, ""),
    });
  }
  return commits;
}

export async function gitLog(
  run: GitRun,
  cwd: string,
  ref: string,
  limit: number,
  skip: number,
  path = "",
): Promise<LogResult> {
  const failed = (error: string): LogResult => ({ ok: false, error, commits: [], hasMore: false });
  if (ref !== "ALL" && !(await knownRef(run, cwd, ref))) {
    return failed("无效的分支名");
  }
  const pathFilter = path.trim().slice(0, 512);
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const args = [
      "log",
      "--date-order",
      `--pretty=format:${LOG_FORMAT}`,
      `--max-count=${limit + 1}`,
      `--skip=${skip}`,
    ];
    if (ref === "ALL") {
      args.push("--all");
    } else {
      args.push(ref);
    }
    if (pathFilter.length > 0) {
      // Everything after -- is a pathspec, never an option.
      args.push("--", pathFilter);
    }
    const body = await runChecked(run, args, root);
    const commits = parseLogBody(body);
    const hasMore = commits.length > limit;
    if (hasMore) commits.length = limit;
    return { ok: true, error: null, commits, hasMore };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// commit detail
// ---------------------------------------------------------------------------

export function parseNumstatTokens(tokens: readonly string[]): Omit<CommitFile, "status">[] {
  const files: Omit<CommitFile, "status">[] = [];
  let index = 0;
  const numstatHead = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;
  while (index < tokens.length) {
    const match = numstatHead.exec(tokens[index] ?? "");
    if (!match) break;
    const additions = match[1] === "-" ? null : Number.parseInt(match[1], 10);
    const deletions = match[2] === "-" ? null : Number.parseInt(match[2], 10);
    let path = match[3];
    let oldPath: string | null = null;
    if (path.length === 0) {
      // Rename under -z: the path field is empty, then old path, then new path.
      const old = tokens[index + 1] ?? "";
      const next = tokens[index + 2] ?? "";
      if (old.length > 0 && next.length > 0 && !numstatHead.test(old) && !numstatHead.test(next)) {
        oldPath = old;
        path = next;
        index += 3;
      } else {
        index += 1;
      }
    } else {
      index += 1;
    }
    files.push({
      path,
      oldPath,
      additions,
      deletions,
      binary: additions === null || deletions === null,
    });
  }
  return files;
}

export function parseNameStatusTokens(tokens: readonly string[]): { path: string; status: string; oldPath: string | null }[] {
  const entries: { path: string; status: string; oldPath: string | null }[] = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index] ?? "";
    if (status.length === 0) {
      index += 1;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      // Under -z: status, old path, new path.
      entries.push({
        oldPath: tokens[index + 1] ?? null,
        path: tokens[index + 2] ?? "",
        status: status[0] ?? "?",
      });
      index += 3;
    } else {
      entries.push({ path: tokens[index + 1] ?? "", status: status[0] ?? "?", oldPath: null });
      index += 2;
    }
  }
  return entries;
}

export async function gitCommit(run: GitRun, cwd: string, hash: string): Promise<CommitDetail> {
  const failed = (error: string): CommitDetail => ({
    ok: false,
    error,
    hash: "",
    shortHash: "",
    parents: [],
    authorName: "",
    authorEmail: "",
    authorDate: "",
    committerName: "",
    committerEmail: "",
    committerDate: "",
    subject: "",
    body: "",
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
  });
  if (!isValidCommitHash(hash)) {
    return failed(`无效的提交哈希：${hash.slice(0, 80)}`);
  }
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const showArgs = [
      "show",
      "--no-color",
      "--first-parent",
      "-M",
      "--numstat",
      "-z",
      `--format=${SHOW_FORMAT}`,
      hash,
    ];
    const showBody = await runChecked(run, showArgs, root);
    const [headerRecord, numstatBlob] = splitShowBody(showBody);
    const fields = headerRecord.split(FS);
    if (fields.length < 12) {
      return failed("无法解析提交信息");
    }
    const [hashFull, shortHash, parents, authorName, authorEmail, authorDate, committerName, committerEmail, committerDate, refs, subject, ...bodyParts] =
      fields;

    const statusBody = await runChecked(
      run,
      ["diff-tree", "--no-commit-id", "--name-status", "-r", "-M", "-z", "--first-parent", "--root", hashFull ?? ""],
      root,
    );
    const statusTokens = statusBody.length === 0 ? [] : statusBody.split("\0").filter((token) => token.length > 0);
    const statusEntries = parseNameStatusTokens(statusTokens);
    const statusByPath = new Map<string, { status: string; oldPath: string | null }>();
    for (const entry of statusEntries) {
      statusByPath.set(entry.path, entry);
    }

    const numstatTokens = numstatBlob.length === 0 ? [] : numstatBlob.split("\0").filter((token) => token.length > 0);
    const parsedFiles = parseNumstatTokens(numstatTokens);
    const files: CommitFile[] = parsedFiles.map((file) => {
      const status = statusByPath.get(file.path);
      return {
        ...file,
        status: status?.status ?? (file.binary ? "M" : file.oldPath ? "R" : "M"),
      };
    });

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const file of files) {
      totalAdditions += file.additions ?? 0;
      totalDeletions += file.deletions ?? 0;
    }

    return {
      ok: true,
      error: null,
      hash: hashFull ?? "",
      shortHash: shortHash ?? "",
      parents: parents && parents.length > 0 ? parents.split(" ").filter((value) => value.length > 0) : [],
      authorName: authorName ?? "",
      authorEmail: authorEmail ?? "",
      authorDate: authorDate ?? "",
      committerName: committerName ?? "",
      committerEmail: committerEmail ?? "",
      committerDate: committerDate ?? "",
      subject: subject ?? "",
      body: bodyParts.join(FS).replace(/\n+$/, ""),
      files,
      totalAdditions,
      totalDeletions,
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

function splitShowBody(body: string): [string, string] {
  const recordEnd = body.indexOf(RS);
  if (recordEnd === -1) {
    return [body, ""];
  }
  const header = body.slice(0, recordEnd).replace(/^\n/, "");
  // With -z, git terminates the pretty header with NUL before the diff.
  const rest = body.slice(recordEnd + RS.length).replace(/^[\0\n\r\t ]+/, "");
  return [header, rest];
}

// ---------------------------------------------------------------------------
// path browser (for the path filter dropdown)
// ---------------------------------------------------------------------------

export function listChildPaths(files: readonly string[], dir: string): { dirs: string[]; files: string[] } {
  const prefix = dir.length > 0 ? `${dir}/` : "";
  const dirs = new Set<string>();
  const childFiles: string[] = [];
  for (const file of files) {
    if (prefix.length > 0 && !file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    if (rest.length === 0) continue;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      childFiles.push(rest);
    } else {
      const segment = rest.slice(0, slash);
      if (segment.length > 0 && segment !== "." && segment !== "..") dirs.add(segment);
    }
  }
  return {
    dirs: [...dirs].sort((a, b) => a.localeCompare(b)),
    files: childFiles.sort((a, b) => a.localeCompare(b)),
  };
}

export async function gitPaths(run: GitRun, cwd: string, dir: string): Promise<PathsResult> {
  const failed = (error: string): PathsResult => ({ ok: false, error, dir: "", dirs: [], files: [] });
  const clean = dir.replace(/\/+$/, "");
  if (clean.includes("..") || clean.startsWith("/") || /[\0]/.test(clean)) {
    return failed("无效的目录");
  }
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const body = await runChecked(run, ["ls-files", "--"], root);
    const files = body.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    const children = listChildPaths(files, clean);
    return { ok: true, error: null, dir: clean, ...children };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------

export function parseTagsBody(body: string): TagEntry[] {
  const tags: TagEntry[] = [];
  for (const record of body.split("\n")) {
    if (record.trim().length === 0) continue;
    const fields = record.split(US);
    if (fields.length < 7) continue;
    const [name, shortName, hash, objectType, peeled, date, subject] = fields;
    if (!name || !hash) continue;
    const annotated = objectType === "tag";
    tags.push({
      name,
      shortName: shortName ?? name.slice("refs/tags/".length),
      hash,
      // Annotated tags point at a tag object; %(*objectname) peels to the commit.
      commitHash: (peeled && peeled.length > 0 ? peeled : hash) ?? "",
      subject: subject ?? "",
      date: date ?? "",
      annotated,
    });
  }
  return tags;
}

export async function gitTags(run: GitRun, cwd: string): Promise<TagsResult> {
  const failed = (error: string): TagsResult => ({ ok: false, error, tags: [] });
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const body = await runChecked(
      run,
      ["for-each-ref", "--sort=-creatordate", `--format=${TAG_FORMAT}`, "refs/tags"],
      root,
    );
    return { ok: true, error: null, tags: parseTagsBody(body) };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// worktrees
// ---------------------------------------------------------------------------

/** The commit a worktree's HEAD names; null while it is unborn (forty zeros) or missing, so git is never asked for it. */
function headCommit(head: string): string | null {
  return /^[0-9a-f]{40}$/.test(head) && !/^0+$/.test(head) ? head : null;
}

/** Parse `git worktree list --porcelain`: blank-line separated attribute blocks. */
export function parseWorktreeList(body: string): WorktreeEntry[] {
  const worktrees: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const flush = () => {
    if (current && current.path.length > 0) worktrees.push(current);
    current = null;
  };
  for (const line of body.split("\n")) {
    const text = line.replace(/\r$/, "");
    if (text.trim().length === 0) {
      flush();
      continue;
    }
    if (text.startsWith("worktree ")) {
      flush();
      current = {
        path: text.slice("worktree ".length).trim(),
        head: "",
        branch: null,
        detached: false,
        bare: false,
        isMain: false,
        prunable: false,
        isCurrent: false,
        status: null,
        base: null,
        latest: null,
      };
    } else if (!current) {
      continue;
    } else if (text.startsWith("HEAD ")) {
      current.head = text.slice("HEAD ".length).trim();
    } else if (text.startsWith("branch ")) {
      current.branch = text.slice("branch ".length).trim();
    } else if (text === "bare") {
      current.bare = true;
    } else if (text === "detached") {
      current.detached = true;
    } else if (text === "prunable" || text.startsWith("prunable ")) {
      current.prunable = true;
    }
    // "locked <reason>" carries no UI weight yet.
  }
  flush();
  if (worktrees.length > 0) worktrees[0]!.isMain = true;
  return worktrees;
}

/**
 * `git rev-list --left-right --count A...B`: how many commits only A has,
 * and only B. Null for anything else, so a refusal git prints instead is
 * left out rather than read as a count.
 */
export function parseLeftRightCount(body: string): { left: number; right: number } | null {
  const [left, right] = body.trim().split(/\s+/);
  if (left === undefined || right === undefined || !/^\d+$/.test(left) || !/^\d+$/.test(right)) return null;
  return { left: Number(left), right: Number(right) };
}

async function gitRoot(run: GitRun, cwd: string): Promise<{ root: string } | { error: string }> {
  try {
    return { root: (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * git reports physical paths while callers hand us symlinked ones (e.g.
 * macOS /var vs /private/var); normalise every worktree path through
 * realpath so add/list/remove compare against the same strings.
 */
async function realpathSafe(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

async function listWorktreeEntries(run: GitRun, root: string): Promise<WorktreeEntry[]> {
  const body = await runChecked(run, ["worktree", "list", "--porcelain"], root);
  const entries = parseWorktreeList(body);
  await Promise.all(
    entries.map(async (entry) => {
      entry.path = await realpathSafe(entry.path);
    }),
  );
  return entries;
}

/** Worktrees read at once; each costs three git processes. */
const WORKTREE_READ_BATCH = 8;

/**
 * What each worktree is doing, read next to its entry: the changes it has
 * not committed, where its HEAD stands against the main worktree's, and its
 * newest commit. Each is read on its own, and one that cannot be read is
 * left out rather than taking the list down: a worktree whose folder is
 * gone still lists, with its commits, which are read in `root` by hash and
 * need no folder. `current` is the worktree the panel's own folder sits in.
 */
async function describeWorktrees(run: GitRun, worktrees: WorktreeEntry[], root: string, current: string): Promise<void> {
  const main = worktrees[0];
  const mainHead = main ? headCommit(main.head) : null;
  const mainBranch = main?.branch?.replace(/^refs\/heads\//, "") ?? null;
  const describe = async (entry: WorktreeEntry): Promise<void> => {
    entry.isCurrent = entry.path === current;
    const head = headCommit(entry.head);
    await Promise.all([
      (async () => {
        if (entry.prunable) return;
        try {
          const status = parseStatusBody(await runChecked(run, ["status", "--porcelain=v2", "--branch"], entry.path));
          entry.status = {
            staged: status.staged,
            unstaged: status.unstaged,
            untracked: status.untracked,
            upstream: status.upstream,
            ahead: status.ahead,
            behind: status.behind,
          };
        } catch {
          // No folder to read (removed since git listed it), or a bare repository.
        }
      })(),
      (async () => {
        if (mainHead === null || head === null) return;
        if (head === mainHead) {
          // The main worktree itself, or one checked out at its commit.
          entry.base = { branch: mainBranch, ahead: 0, behind: 0 };
          return;
        }
        try {
          const counts = parseLeftRightCount(
            await runChecked(run, ["rev-list", "--left-right", "--count", `${mainHead}...${head}`], root),
          );
          if (counts) entry.base = { branch: mainBranch, ahead: counts.right, behind: counts.left };
        } catch {
          // Nothing git can compare here: a shallow clone missing the commits, say.
        }
      })(),
      (async () => {
        if (head === null) return;
        try {
          const [commit] = parseLogBody(
            await runChecked(run, ["log", "--max-count=1", `--pretty=format:${LOG_FORMAT}`, head], root),
          );
          if (commit) {
            entry.latest = { hash: commit.hash, shortHash: commit.shortHash, subject: commit.subject, date: commit.committerDate };
          }
        } catch {
          // Left out: the row shows the rest it has.
        }
      })(),
    ]);
  };
  for (let start = 0; start < worktrees.length; start += WORKTREE_READ_BATCH) {
    await Promise.all(worktrees.slice(start, start + WORKTREE_READ_BATCH).map(describe));
  }
}

export async function gitWorktrees(run: GitRun, cwd: string): Promise<WorktreesResult> {
  const failed = (error: string): WorktreesResult => ({ ok: false, error, worktrees: [] });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const worktrees = await listWorktreeEntries(run, rootInfo.root);
    await describeWorktrees(run, worktrees, rootInfo.root, await realpathSafe(rootInfo.root));
    return { ok: true, error: null, worktrees };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Relative folder names land next to the repository (like the usual
 * `git worktree add ../name`); absolute paths pass through. Traversal and
 * empty components are rejected before git ever sees them.
 */
export function resolveWorktreePath(root: string, input: string): string | null {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  if (pathIsAbsolute(trimmed)) return trimmed;
  const parts = trimmed.split(/[\\/]/);
  if (parts.some((part) => part.length === 0 || part === "..")) return null;
  return pathJoin(pathDirname(root), ...parts);
}

export async function gitWorktreeAdd(
  run: GitRun,
  cwd: string,
  path: string,
  newBranch: string,
  ref: string,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (newBranch.length > 0 && !isValidRefName(newBranch)) return failed("无效的分支名");
  if (ref.length > 0 && !(await knownRef(run, cwd, ref))) return failed("无效的起点");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const resolved = resolveWorktreePath(rootInfo.root, path);
  if (resolved === null) return failed("无效的目录名");
  // The target does not exist yet; canonicalise through its (existing) parent.
  const canonical = pathJoin(await realpathSafe(pathDirname(resolved)), pathBasename(resolved));
  try {
    const args = ["worktree", "add"];
    if (newBranch.length > 0) args.push("-b", newBranch);
    args.push(canonical);
    if (ref.length > 0) args.push(ref);
    await runChecked(run, args, rootInfo.root, 60_000);
    return { ok: true, error: null, message: `已添加 worktree ${canonical}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitWorktreeRemove(
  run: GitRun,
  cwd: string,
  path: string,
  force: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    // Match a registered worktree exactly: never remove by fuzzy path.
    const worktrees = await listWorktreeEntries(run, rootInfo.root);
    const requested = await realpathSafe(path.trim());
    const target = worktrees.find((worktree) => worktree.path === requested);
    if (!target) return failed("worktree 不存在");
    if (target.isMain) return failed("主 worktree 不能移除");
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(target.path);
    await runChecked(run, args, rootInfo.root, 30_000);
    return { ok: true, error: null, message: `已移除 worktree ${target.path}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitWorktreePrune(run: GitRun, cwd: string): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    await runChecked(run, ["worktree", "prune"], rootInfo.root, 30_000);
    return { ok: true, error: null, message: "已清理失效的 worktree 记录" };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

export async function gitCheckout(run: GitRun, cwd: string, ref: string): Promise<ActionResult> {
  if (!isValidRevision(ref) && !(await knownRef(run, cwd, ref))) {
    return { ok: false, error: `无效的检出目标：${ref.slice(0, 80)}`, message: null };
  }
  try {
    const root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
    // git switches to a branch only by its own name — `heads/v1`, how the panel
    // lists a branch sharing a tag's name, leaves HEAD detached — so a local
    // branch goes in by that, anything else as it came.
    const branch = await localBranchNamed(run, root, ref);
    await runChecked(run, ["checkout", branch ?? ref], root, 30_000);
    // git's switch notes go to stderr, so detect the outcome state directly:
    // symbolic-ref exits non-zero when HEAD is detached (tag/commit checkout).
    let detached = false;
    try {
      await runChecked(run, ["symbolic-ref", "-q", "HEAD"], root);
    } catch {
      detached = true;
    }
    const message = detached ? `已检出 ${ref}（分离头指针）` : `已切换到 ${ref}`;
    return { ok: true, error: null, message };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), message: null };
  }
}

export async function gitBranchCreate(
  run: GitRun,
  cwd: string,
  name: string,
  startPoint: string,
  checkout: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!isValidRefName(name)) return failed("无效的分支名");
  if (startPoint.length > 0 && !(await knownRef(run, cwd, startPoint))) return failed("无效的起点");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const args = checkout ? ["checkout", "-b", name] : ["branch", name];
    if (startPoint.length > 0) args.push(startPoint);
    await runChecked(run, args, rootInfo.root, 30_000);
    return {
      ok: true,
      error: null,
      message: checkout ? `已创建并检出 ${name}` : `已创建分支 ${name}`,
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitBranchDelete(
  run: GitRun,
  cwd: string,
  name: string,
  force: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const branch = await localBranchNamed(run, rootInfo.root, name);
    if (branch === null) return failed(`分支 ${name.slice(0, 80)} 不存在`);
    // -d keeps unmerged commits safe; -D only after the UI confirms.
    await runChecked(run, ["branch", force ? "-D" : "-d", "--", branch], rootInfo.root, 15_000);
    return { ok: true, error: null, message: `已删除分支 ${branch}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The local branch a request names, by the name git knows it by. The panel
 * lists a branch under its full ref and under git's disambiguated short name,
 * which reads `heads/v1` for a branch sharing a tag's name — a spelling git
 * refuses to delete or rename by, and one it detaches HEAD at instead of
 * switching. Whatever came in, what goes back is a name the repository lists,
 * so it is the branch's own whatever its characters. Null when no local branch
 * goes by any of these spellings.
 */
async function localBranchNamed(run: GitRun, root: string, name: string): Promise<string | null> {
  const rows = await listedRefs(run, root, "refs/heads");
  for (const [refname] of rows) {
    if (refname === name || refname === `refs/heads/${name}`) return refname.slice("refs/heads/".length);
  }
  const byShort = rows.find(([, short]) => short === name);
  return byShort?.[0]?.slice("refs/heads/".length) ?? null;
}

export async function gitTagCreate(
  run: GitRun,
  cwd: string,
  name: string,
  ref: string,
  message: string,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!isValidRefName(name)) return failed("无效的标签名");
  if (ref.length > 0 && !(await knownRef(run, cwd, ref))) return failed("无效的目标");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const args = ["tag"];
    const note = message.trim();
    if (note.length > 0) args.push("-a", name, "-m", note.slice(0, 2000));
    else args.push(name);
    if (ref.length > 0) args.push(ref);
    await runChecked(run, args, rootInfo.root, 15_000);
    return { ok: true, error: null, message: `已创建标签 ${name}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitTagDelete(run: GitRun, cwd: string, name: string): Promise<ActionResult> {
  // One tag is a batch of one; the single-delete contract predates `remaining`.
  const { ok, error, message } = await gitTagDeleteMany(run, cwd, [name]);
  return { ok, error, message };
}

/**
 * Names per `git tag -d`, and per `git push` that deletes them on the remote:
 * far below the OS limit however long a selection runs.
 */
const TAG_DELETE_BATCH = 200;

/** How many names a message lists before it only counts the rest. */
const NAMED_REMAINING = 10;

/** What became of the tags on the remote, when the deletion was asked to clean it too. */
export interface RemoteTagDeletion {
  /** The remote, as `tagRemoteOf` chose it. */
  name: string;
  /** How many of the names the remote had. */
  found: number;
  /** How many of them it no longer has. */
  deleted: number;
  /** The ones it still has: it refused them, or the push did not get through. */
  remaining: string[];
  /** Why they stayed — the remote's reasons, or that it could not be reached; null when none stayed. */
  error: string | null;
}

export interface TagDeleteManyResult extends ActionResult {
  /**
   * Names of the request that did not get deleted: tags still in the
   * repository because git refused them, and names that were not tags.
   */
  remaining: string[];
  /** The remote's side of the deletion; null unless it was asked for and the repository has a remote to delete from. */
  remote: RemoteTagDeletion | null;
}

/**
 * Delete tags, and when asked the remote's copies as well. git resolves every
 * name before it deletes anything, then deletes what it found together: a
 * name that is not a tag costs the others nothing (git still exits
 * non-zero), while a name listed twice makes git give up the whole command
 * (2.54), hence the dedup. A toast keeps only the first lines of what git
 * printed, so after a failure the tag lists from before and after the run
 * say which names were deleted.
 *
 * The remote goes first. A tag deleted only locally comes back with the next
 * fetch while the remote still has it, so a deletion that cleans the remote
 * ends with the remote clean, and a fetch landing in the middle finds
 * nothing to bring back.
 */
export async function gitTagDeleteMany(
  run: GitRun,
  cwd: string,
  names: readonly string[],
  options: { remote?: boolean } = {},
): Promise<TagDeleteManyResult> {
  const failed = (error: string): TagDeleteManyResult => ({ ok: false, error, message: null, remaining: [], remote: null });
  const unique = [...new Set(names)];
  if (unique.length === 0) return failed("没有要删除的标签");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const before = await gitTags(run, rootInfo.root);
  if (!before.ok) return failed(before.error ?? "读取标签列表失败");
  // The list knows a tag as its full ref. Its short name would not do: for a tag sharing a
  // branch's name git disambiguates that to tags/v1, while the request says v1.
  const refOf = (name: string) => `refs/tags/${name}`;
  // Only the names the repository lists as tags reach git, each behind `--`: a listed name is
  // the tag's own spelling whatever its characters, and nothing else gets to pose as an
  // option or as a path into another namespace.
  const known = new Set(before.tags.map((tag) => tag.name));
  const neverTags = new Set(unique.filter((name) => !known.has(refOf(name))));
  const tags = unique.filter((name) => !neverTags.has(name));
  const remote = options.remote === true ? await deleteRemoteTags(run, rootInfo.root, unique) : null;
  let refused: string | null = null;
  for (let start = 0; start < tags.length; start += TAG_DELETE_BATCH) {
    try {
      await runChecked(run, ["tag", "-d", "--", ...tags.slice(start, start + TAG_DELETE_BATCH)], rootInfo.root, 15_000);
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
    }
  }
  let stillTags: ReadonlySet<string> = new Set();
  if (refused !== null) {
    const left = await gitTags(run, rootInfo.root);
    if (!left.ok) return failed(left.error ?? refused);
    stillTags = new Set(left.tags.map((tag) => tag.name));
  }
  // Left undeleted: the tags still there, and the names that were not tags to begin with.
  const remaining = unique.filter((name) => neverTags.has(name) || stillTags.has(refOf(name)));
  const deleted = tags.length - (remaining.length - neverTags.size);
  const one = unique.length === 1 ? unique[0] : undefined;
  if (deleted === 0 && (remote === null || remote.deleted === 0)) {
    const local = tags.length === 0 ? `标签不存在：${namedList([...neverTags])}` : refused ?? "标签没有删除";
    return failed(remote === null ? local : `${local}；${remoteOutcome(remote, one, false)}`);
  }
  // What became of the local tags; nothing when the request held none.
  const stayed = remaining.filter((name) => !neverTags.has(name));
  const local =
    deleted > 0 && remaining.length === 0
      ? deletedTags(unique)
      : deleted > 0
        ? `已删除 ${deleted} 个标签，${remaining.length} 个未删除：${namedList(remaining)}`
        : stayed.length > 0
          ? `本地 ${stayed.length} 个标签没有删除：${namedList(stayed)}`
          : "";
  const onRemote = remote === null ? "" : remoteOutcome(remote, one, local.length === 0);
  return {
    ok: true,
    error: null,
    message: local.length > 0 && onRemote.length > 0 ? `${local}，${onRemote}` : local || onRemote,
    remaining,
    remote,
  };
}

/** "已删除标签 v1" for one tag, "已删除 3 个标签" for more. */
function deletedTags(names: readonly string[]): string {
  return names.length === 1 ? `已删除标签 ${names[0]}` : `已删除 ${names.length} 个标签`;
}

/** Up to ten names, then the count: "x0、x1 等 11 个". */
function namedList(names: readonly string[]): string {
  const named = names.slice(0, NAMED_REMAINING).join("、");
  return names.length > NAMED_REMAINING ? `${named} 等 ${names.length} 个` : named;
}

/**
 * The remote's half of the message. A tag the remote keeps comes back with
 * the next fetch, so what stayed is named with the remote's reason.
 */
function remoteOutcome(remote: RemoteTagDeletion, one: string | undefined, onlyRemote: boolean): string {
  if (remote.found === 0) {
    return remote.error !== null
      ? `无法访问 ${remote.name}（${remote.error}），远端上的标签没有删除，下次获取远端更新时会被取回来`
      : `${remote.name} 上没有${one ? "这个" : "这些"}标签`;
  }
  if (remote.remaining.length > 0) {
    const kept = `${remote.name} 上还有 ${remote.remaining.length} 个没删掉：${namedList(remote.remaining)}${remote.error === null ? "" : `（${remote.error}）`}`;
    return onlyRemote ? `${kept}（本地没有这些标签）` : `${kept}，下次获取远端更新时会被取回来`;
  }
  if (onlyRemote) {
    return one
      ? `已删除 ${remote.name} 上的标签 ${one}（本地没有这个标签）`
      : `已删除 ${remote.name} 上的 ${remote.deleted} 个标签（本地没有这些标签）`;
  }
  return one ? `并删除了 ${remote.name} 上的同名标签` : `并删除了 ${remote.name} 上的 ${remote.deleted} 个`;
}

/**
 * Delete from the remote the tags the request names: read what it has among
 * them, push the deletions in batches, then read it again — a push the
 * remote refuses in part exits non-zero having deleted the rest. Null when
 * the repository has no remote to choose.
 */
async function deleteRemoteTags(run: GitRun, root: string, names: readonly string[]): Promise<RemoteTagDeletion | null> {
  const name = await tagRemoteOf(run, root);
  if (name === null) return null;
  let found: string[];
  try {
    const listed = await remoteTags(run, root, name);
    found = names.filter((tag) => listed.has(tag));
  } catch (err) {
    // Not reached, so nothing changed there.
    return { name, found: 0, deleted: 0, remaining: [], error: remoteFailure(err) };
  }
  if (found.length === 0) return { name, found: 0, deleted: 0, remaining: [], error: null };
  let refused: string | null = null;
  for (let start = 0; start < found.length; start += TAG_DELETE_BATCH) {
    try {
      // Refspecs rather than --delete: behind a colon a name of any spelling cannot be taken for an option.
      const refspecs = found.slice(start, start + TAG_DELETE_BATCH).map((tag) => `:refs/tags/${tag}`);
      await runChecked(run, ["push", name, ...refspecs], root, 120_000);
    } catch (err) {
      refused = pushRefusal(err) ?? remoteFailure(err);
    }
  }
  let after: Set<string>;
  try {
    after = await remoteTags(run, root, name);
  } catch (err) {
    // It took the pushes but will not say what it kept; count everything as still there.
    return { name, found: found.length, deleted: 0, remaining: found, error: remoteFailure(err) };
  }
  const remaining = found.filter((tag) => after.has(tag));
  return { name, found: found.length, deleted: found.length - remaining.length, remaining, error: remaining.length > 0 ? refused : null };
}

/** The tags a remote has, by name. */
async function remoteTags(run: GitRun, root: string, remote: string): Promise<Set<string>> {
  const body = await runChecked(run, ["ls-remote", "--refs", "--tags", remote], root, 30_000);
  return new Set(
    body.split("\n").flatMap((line) => {
      const ref = line.split("\t")[1];
      return ref?.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : [];
    }),
  );
}

/** The reasons in a failed push's `! [remote rejected] tag (reason)` lines; null when git printed none. */
function pushRefusal(err: unknown): string | null {
  const reasons = (fullStderr(err) ?? "").split("\n").flatMap((line) => {
    const match = /^ ?! \[[^\]]+\] \S+ \((.+)\)\s*$/.exec(line);
    return match?.[1] ? [match[1]] : [];
  });
  return reasons.length === 0 ? null : [...new Set(reasons)].join("、");
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
}

/** Why the remote could not be reached or did not answer — the sentence around it says so — else git's first line. */
function remoteFailure(err: unknown): string {
  const timedOut = (err as { remoteWhy?: unknown } | null)?.remoteWhy;
  return unreachableWhy(fullStderr(err) ?? "") ?? (typeof timedOut === "string" ? timedOut : null) ?? firstLine(err);
}

/**
 * The remote a tag deletion deletes from as well: the current branch's
 * upstream remote, else `origin`, else the only remote. Null without a
 * remote, or with several and nothing to choose between them.
 */
async function tagRemoteOf(run: GitRun, root: string): Promise<string | null> {
  let remotes: string[];
  try {
    remotes = (await runChecked(run, ["remote"], root)).split("\n").map((name) => name.trim()).filter((name) => name.length > 0);
  } catch {
    return null;
  }
  if (remotes.length === 0) return null;
  const branch = await branchOf(run, root);
  if (branch !== null) {
    try {
      const upstream = (await runChecked(run, ["config", "--get", `branch.${branch}.remote`], root)).trim();
      // Upstream remotes are checked against the list rather than trusted: the configured one may have been removed.
      if (remotes.includes(upstream)) return upstream;
    } catch {
      // no upstream on this branch
    }
  }
  if (remotes.includes("origin")) return "origin";
  return remotes.length === 1 ? (remotes[0] ?? null) : null;
}

/** The remote `gitTagRemote` would delete from; null when there is none to choose. */
export async function gitTagRemote(run: GitRun, cwd: string): Promise<string | null> {
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return null;
  return tagRemoteOf(run, rootInfo.root);
}

/** The tag list as the panel reads it: with the remote a deletion deletes from as well. */
export async function gitTagList(run: GitRun, cwd: string): Promise<TagsResult> {
  const tags = await gitTags(run, cwd);
  if (!tags.ok) return tags;
  return { ...tags, remote: await gitTagRemote(run, cwd) };
}

export async function gitFetch(run: GitRun, cwd: string): Promise<ActionResult> {
  try {
    const root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
    await fetchAll(run, root);
    return { ok: true, error: null, message: "已从远端获取更新" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), message: null };
  }
}

/** Refresh every remote-tracking ref (pruning gone ones); the fetch button and the push diagnosis share it. */
async function fetchAll(run: GitRun, root: string): Promise<void> {
  await runChecked(run, ["fetch", "--prune"], root, 120_000);
}

/** Commits in a revision range such as `HEAD..origin/main`. */
async function countCommits(run: GitRun, cwd: string, range: string): Promise<number> {
  const text = await runChecked(run, ["rev-list", "--count", range], cwd);
  return Number.parseInt(text.trim(), 10) || 0;
}

/** The current branch's upstream, short-named like `origin/main`; null without one. */
async function upstreamOf(run: GitRun, root: string): Promise<string | null> {
  try {
    return (await runChecked(run, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], root)).trim();
  } catch {
    return null; // branch.<name>.remote / .merge not configured yet
  }
}

/** The branch HEAD is on; null when detached. */
async function branchOf(run: GitRun, root: string): Promise<string | null> {
  try {
    const branch = (await runChecked(run, ["rev-parse", "--abbrev-ref", "HEAD"], root)).trim();
    return branch === "HEAD" ? null : branch;
  } catch {
    return null;
  }
}

export interface DiffStat {
  files: number;
  additions: number;
  deletions: number;
}

/** Parse the one-line summary printed by `git diff --shortstat` (LC_ALL=C). */
export function parseShortStat(body: string): DiffStat {
  const files = /(\d+) files? changed/.exec(body);
  const insertions = /(\d+) insertions?\(\+\)/.exec(body);
  const deletions = /(\d+) deletions?\(-\)/.exec(body);
  return {
    files: files ? Number.parseInt(files[1] ?? "0", 10) : 0,
    additions: insertions ? Number.parseInt(insertions[1] ?? "0", 10) : 0,
    deletions: deletions ? Number.parseInt(deletions[1] ?? "0", 10) : 0,
  };
}

/** One toast-sized line instead of git's own multi-screen diffstat. */
export function formatPullSummary(
  before: string,
  after: string,
  commits: number,
  stat: DiffStat,
): string {
  const range = `${before.slice(0, 8)} → ${after.slice(0, 8)}`;
  const head = `快进 ${commits} 个提交（${range}）`;
  if (stat.files === 0) return `已${head}`;
  const delta =
    stat.additions === 0 && stat.deletions === 0 ? "" : `（+${stat.additions} −${stat.deletions}）`;
  return `已${head}，更新 ${stat.files} 个文件${delta}`;
}

async function headOrNull(run: GitRun, cwd: string): Promise<string | null> {
  try {
    const head = (await runChecked(run, ["rev-parse", "--verify", "--quiet", "HEAD"], cwd)).trim();
    return head.length > 0 ? head : null;
  } catch {
    return null; // unborn branch: the repository has no commit yet
  }
}

/** The empty tree in the repository's own hash: what an unborn HEAD stands for. */
async function emptyTree(run: GitRun, cwd: string): Promise<string> {
  return (await runChecked(run, ["hash-object", "-t", "tree", "/dev/null"], cwd)).trim();
}

export interface PullResult extends ActionResult {
  /**
   * True when a merge/rebase pull stopped on conflicts — a paused sequence, or
   * changes git autostashed that conflicted while it restored them. Whatever
   * was meant to follow the pull must wait for the user.
   */
  conflicts: boolean;
  /** Set when a fast-forward-only pull found the branch and its upstream diverged. */
  diverged: BranchGap | null;
}

/**
 * The default pull fast-forwards only, so the panel can describe the result
 * itself: git's stdout is a full per-file diffstat, far too noisy for a toast
 * (and it used to leak octal-escaped paths). Uncommitted changes standing in
 * its way are autostashed around it; a refusal comes back in the panel's own
 * words unless the branches diverged. `merge` / `rebase` also integrate
 * commits the remote holds; see pullIntegrating.
 */
export async function gitPull(run: GitRun, cwd: string, strategy: PullStrategy = "ff-only"): Promise<PullResult> {
  const failed = (error: string): PullResult => ({ ok: false, error, message: null, conflicts: false, diverged: null });
  if (strategy !== "ff-only") return pullIntegrating(run, cwd, strategy);
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  return pullFastForward(run, root);
}

/**
 * `git pull --ff-only` with the outcome put in the panel's words: the summary
 * of what moved, `conflicts` when restoring the autostashed changes did not
 * finish clean, `diverged` when the remote cannot simply be fast-forwarded,
 * and a described refusal for the rest.
 */
async function pullFastForward(run: GitRun, root: string): Promise<PullResult> {
  const failed = (error: string): PullResult => ({ ok: false, error, message: null, conflicts: false, diverged: null });
  try {
    const before = await headOrNull(run, root);
    const parked = await pullParkingChanges(run, root);
    const after = (await runChecked(run, ["rev-parse", "HEAD"], root)).trim();
    const summary = async (): Promise<string> => {
      if (before === null) return `已拉取到 ${after.slice(0, 8)}`; // Empty repository: the pull seeded the first commits.
      if (before === after) return "已是最新，没有可拉取的提交";
      const commits = await countCommits(run, root, `${before}..${after}`);
      const statText = await runChecked(run, ["diff", "--no-ext-diff", "--shortstat", before, after], root);
      return formatPullSummary(before, after, commits, parseShortStat(statText));
    };
    const done = { ok: true, error: null, diverged: null } as const;
    if (!parked) return { ...done, message: await summary(), conflicts: false };
    // git exits 0 when restoring the autostash conflicts; the unmerged paths have the last word.
    if ((await unmergedPaths(run, root)).length > 0) {
      return {
        ...done,
        message: `${await summary()}，但未提交的改动与远端更新冲突：改动已保留在贮藏，请先解决这些冲突`,
        conflicts: true,
      };
    }
    return { ...done, message: `${await summary()}；未提交的改动已自动贮藏并恢复`, conflicts: false };
  } catch (err) {
    const stderr = fullStderr(err) ?? "";
    // A refusal with words of its own outranks divergence: an unfinished merge always comes with one, and cannot be acted on yet.
    const known = await knownPullFailure(run, root, stderr);
    if (known !== null) return failed(known);
    // Stopped by the timeout: the pull never fetched, so the tracking refs say nothing about the remote now.
    if (stoppedByTimeout((err as { cause?: unknown } | null)?.cause)) return failed(err instanceof Error ? err.message : String(err));
    const diverged = await divergedGap(run, root);
    if (diverged !== null) {
      return {
        ok: false,
        error: `本地与 ${diverged.upstream} 分叉：本地有 ${diverged.ahead} 个提交未推送，远端另有 ${diverged.behind} 个提交，无法只快进`,
        message: null,
        conflicts: false,
        diverged,
      };
    }
    return failed(verdictLines(stderr) || (err instanceof Error ? err.message : String(err)));
  }
}

/** git's refusal to fast-forward over files with uncommitted changes, with the files it lists. */
const LOCAL_CHANGES_IN_THE_WAY =
  /^(?:error: )?Your local changes to the following files would be overwritten by merge:\n((?:\t[^\n]+\n?)+)/m;
/** The same for untracked files; no stash parks those. */
const UNTRACKED_IN_THE_WAY =
  /^(?:error: )?The following untracked working tree files would be overwritten by merge:\n((?:\t[^\n]+\n?)+)/m;

/**
 * Runs the pull; resolves to whether uncommitted changes went through a
 * stash. Uncommitted changes in files the remote also changed are what most
 * often stops a plain pull — git looks at the files only once it knows a
 * fast-forward is possible, and leaves everything untouched when it refuses —
 * so the pull runs again with `--autostash`, which parks them and merges them
 * back. Changes elsewhere are never stashed: their staged state survives.
 */
async function pullParkingChanges(run: GitRun, root: string): Promise<boolean> {
  try {
    await runChecked(run, ["pull", "--ff-only"], root, 120_000);
    return false;
  } catch (refused) {
    if (!LOCAL_CHANGES_IN_THE_WAY.test(fullStderr(refused) ?? "")) throw refused;
    try {
      await runChecked(run, ["pull", "--ff-only", "--autostash"], root, 120_000);
      return true;
    } catch (retry) {
      // A git without --autostash stops at the flag, which says less than the refusal that named the files.
      throw UNTRACKED_IN_THE_WAY.test(fullStderr(retry) ?? "") ? retry : refused;
    }
  }
}

const NO_UPSTREAM = /^There is no tracking information for the current branch\./m;
const DETACHED_PULL = /^You are not currently on a branch\./m;
const UNRESOLVED_CONFLICTS = /^error: Pulling is not possible because you have unmerged files\./m;

/**
 * A refusal git words always the same way, said in the panel's words instead;
 * null for anything else. `stderr` is read whole — a pull reports its fetch
 * first, and the four lines a toast keeps would all be that. A remote that
 * could not be reached comes before the rest: what the tracking refs remember
 * is an earlier fetch, and says nothing about the remote now.
 */
async function knownPullFailure(run: GitRun, root: string, stderr: string): Promise<string | null> {
  const unreachable = unreachableRemote(stderr);
  if (unreachable !== null) return unreachable;
  if (NO_UPSTREAM.test(stderr)) {
    const branch = await branchOf(run, root);
    return `当前分支${branch ? ` ${branch}` : ""} 没有上游分支，无法拉取；推送一次并建立跟踪后即可拉取`;
  }
  if (DETACHED_PULL.test(stderr)) return "当前是分离头指针，没有可拉取的分支";
  if (UNRESOLVED_CONFLICTS.test(stderr)) return "有未解决的冲突，请先在「改动」中解决，再拉取";
  /** The files git lists under a refusal, one tab-indented path per line. */
  const listed = (block: string): string =>
    block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join("、");
  const local = LOCAL_CHANGES_IN_THE_WAY.exec(stderr);
  if (local !== null) return `未提交的改动会被拉取覆盖，请先提交或贮藏：${listed(local[1] ?? "")}`;
  const untracked = UNTRACKED_IN_THE_WAY.exec(stderr);
  if (untracked !== null) {
    return `远端新增的文件与本地未跟踪的文件同名，拉取会覆盖它们；请先移走、提交或删除：${listed(untracked[1] ?? "")}`;
  }
  return null;
}

/**
 * The gap when a fast-forward pull cannot work: both sides hold commits the
 * other lacks. The pull fetched before it refused, so the tracking ref is
 * current and the counts need no network. Null whenever that is not the story.
 */
async function divergedGap(run: GitRun, root: string): Promise<BranchGap | null> {
  try {
    const upstream = await upstreamOf(run, root);
    if (upstream === null) return null;
    const counts = await drift(run, root, upstream);
    if (counts === null || counts.behind === 0 || counts.ahead === 0) return null;
    const branch = (await runChecked(run, ["rev-parse", "--abbrev-ref", "HEAD"], root)).trim();
    return { upstream, ...counts, pullRebase: await pullRebaseConfigured(run, root, branch) };
  } catch {
    return null;
  }
}

/**
 * `git pull --rebase` / `--no-rebase` with the uncommitted changes autostashed
 * around it, so the panel can integrate a remote that moved on in one step.
 * Like merge/rebase it reports a conflict pause as success-shaped
 * (`conflicts: true`) for the banner. Restoring the autostash can conflict
 * too, and git still exits 0 there, so the unmerged paths have the last word.
 */
async function pullIntegrating(run: GitRun, cwd: string, strategy: "merge" | "rebase"): Promise<PullResult> {
  const failed = (error: string): PullResult => ({ ok: false, error, message: null, conflicts: false, diverged: null });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const root = rootInfo.root;
  const upstream = await upstreamOf(run, root);
  const target = upstream ?? "上游";
  // With nothing of ours to replay, integrating is the plain fast-forward pull.
  if (upstream !== null && (await drift(run, root, upstream))?.ahead === 0) {
    const pulled = await pullFastForward(run, root);
    // Divergence is the one refusal without words of its own: a remote that moved on again, which integrating is for.
    if (pulled.ok || pulled.diverged === null) return pulled;
  }
  const action = strategy === "rebase" ? "变基到" : "合并";
  const done = `已${action} ${target}`;
  const paused = await runSequencer(
    run,
    root,
    strategy,
    ["pull", strategy === "rebase" ? "--rebase" : "--no-rebase", "--autostash"],
    done,
    `${action} ${target} 遇到冲突，请解决后继续`,
  );
  if (paused.conflicts) {
    // Until the sequence ends the parked changes are in neither the working tree nor the stash list.
    const parked = await autostashParked(run, root, strategy);
    return {
      ...paused,
      diverged: null,
      message: parked ? `${paused.message}；未提交的改动已自动收起，继续或中止后恢复` : paused.message,
    };
  }
  const restashed = paused.ok && (await unmergedPaths(run, root)).length > 0;
  return {
    ...(restashed
      ? {
          ok: true,
          error: null,
          message: `${done}，但未提交的改动与远端更新冲突：改动已保留在贮藏，请先解决这些冲突`,
          conflicts: true,
        }
      : paused),
    diverged: null,
  };
}

/** Whether a paused merge/rebase holds the autostashed changes until it ends. */
async function autostashParked(run: GitRun, root: string, kind: "merge" | "rebase"): Promise<boolean> {
  const gitDir = await gitDirOf(run, root);
  if (kind === "merge") return pathExists(pathJoin(gitDir, "MERGE_AUTOSTASH"));
  return (
    (await pathExists(pathJoin(gitDir, "rebase-merge", "autostash"))) ||
    pathExists(pathJoin(gitDir, "rebase-apply", "autostash"))
  );
}

/**
 * How long a push may take. Fetches and pulls get two minutes; a push also waits for the
 * repository's pre-push hook, which may check every plugin the push changes — minutes.
 * The panel waits a little longer than this (`PUSH_GIVE_UP_MS`), so it is git that says.
 */
export const PUSH_TIMEOUT_MS = 300_000;

/** One toast-sized line, counted before pushing so the number survives the update. */
export function formatPushSummary(upstream: string, commits: number): string {
  if (commits === 0) return "远端已是最新，没有可推送的提交";
  return `已推送 ${commits} 个提交到 ${upstream}`;
}

/** git's verdict when the remote holds commits the pushed branch lacks. */
const REJECTED_NOT_FAST_FORWARD = /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/;

/**
 * A plain `git pull` rebases on this branch when the branch or the repository
 * is configured so (`branch.<name>.rebase` before `pull.rebase`). Decides only
 * which integration the panel preselects; the pull itself always gets an
 * explicit flag.
 */
async function pullRebaseConfigured(run: GitRun, root: string, branch: string): Promise<boolean> {
  for (const key of [`branch.${branch}.rebase`, "pull.rebase"]) {
    let value: string;
    try {
      value = (await runChecked(run, ["config", "--get", key], root)).trim();
    } catch {
      continue; // unset
    }
    if (value.length > 0) return value !== "false";
  }
  return false;
}

/** Commits each side of `upstream` has that the other lacks; null when git cannot tell. */
async function drift(run: GitRun, root: string, upstream: string): Promise<{ behind: number; ahead: number } | null> {
  try {
    return {
      behind: await countCommits(run, root, `HEAD..${upstream}`),
      ahead: await countCommits(run, root, `${upstream}..HEAD`),
    };
  } catch {
    return null;
  }
}

/**
 * Refresh the tracking refs the refused push found stale, then measure the gap
 * between the branch and its upstream. Null when git's refusal has no such
 * explanation to offer — the fetch failed, or nothing is behind after all — in
 * which case the push error is all there is to show.
 */
async function measureRejection(
  run: GitRun,
  root: string,
  upstream: string | null,
  branch: string,
): Promise<BranchGap | null> {
  if (upstream === null) return null;
  try {
    await fetchAll(run, root);
  } catch {
    return null;
  }
  const counts = await drift(run, root, upstream);
  if (counts === null || counts.behind === 0) return null;
  return { upstream, ...counts, pullRebase: await pullRebaseConfigured(run, root, branch) };
}

/**
 * Push the current branch. Without an upstream the push is refused with
 * `needsUpstream: true` — the panel asks, then retries with setUpstream to
 * run `push -u origin <branch>` (branch name comes from the repo itself,
 * never the client). A push the remote refuses because it moved on comes back
 * as `rejected`, the gap already measured, for the panel to offer integrating.
 */
export async function gitPush(run: GitRun, cwd: string, setUpstream: boolean, force = false): Promise<PushResult> {
  const failed = (error: string): PushResult => ({ ok: false, error, message: null, needsUpstream: false, rejected: null });
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  let branch = "";
  let upstream: string | null = null;
  try {
    branch = (await runChecked(run, ["rev-parse", "--abbrev-ref", "HEAD"], root)).trim();
    if (branch === "HEAD") return failed("当前处于分离头指针状态，没有分支可推送");
    upstream = await upstreamOf(run, root);
    if (upstream === null) {
      if (!setUpstream) {
        return { ok: false, error: `分支 ${branch} 没有上游分支`, message: null, needsUpstream: true, rejected: null };
      }
      await runChecked(run, ["push", "-u", "origin", ...(force ? ["--force-with-lease"] : []), branch], root, PUSH_TIMEOUT_MS);
      return {
        ok: true,
        error: null,
        message: `已推送 ${branch} 并建立上游跟踪 origin/${branch}`,
        needsUpstream: false,
        rejected: null,
      };
    }
    const commits = await countCommits(run, root, `${upstream}..HEAD`);
    const pushArgs = ["push"];
    if (force) pushArgs.push("--force-with-lease");
    await runChecked(run, pushArgs, root, PUSH_TIMEOUT_MS);
    return {
      ok: true,
      error: null,
      message: force && commits >= 0
        ? `已强制推送到 ${upstream}`
        : formatPushSummary(upstream, commits),
      needsUpstream: false,
      rejected: null,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (!REJECTED_NOT_FAST_FORWARD.test(fullStderr(err) ?? error)) return failed(error);
    const rejected = await measureRejection(run, root, upstream, branch);
    if (rejected === null) return failed(error);
    const gap = `远端 ${rejected.upstream} 有 ${rejected.behind} 个本地没有的提交`;
    return {
      ok: false,
      error: rejected.ahead === 0 ? `${gap}，需先拉取后才能推送` : `${gap}，需先整合（变基或合并）后才能推送`,
      message: null,
      needsUpstream: false,
      rejected,
    };
  }
}

// ---------------------------------------------------------------------------
// working-tree changes, staging, commit
// ---------------------------------------------------------------------------

/**
 * Parse `git status --porcelain=v1 -z -uall`. NUL replaces the newline; only
 * rename entries carry a second NUL field with the old path ("XY new\0old\0"),
 * everything else is "XY path" with a plain space separator.
 */
export function parseChangesBody(body: string): ChangeEntry[] {
  const tokens = body.split("\0");
  const entries: ChangeEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const record = tokens[index] ?? "";
    if (record.length < 3) {
      index += 1;
      continue;
    }
    const x = record[0] ?? " ";
    const y = record[1] ?? " ";
    let path = record.slice(3);
    let oldPath: string | null = null;
    if (x === "R" || x === "C") {
      oldPath = tokens[index + 1] ?? "";
      index += 2;
    } else {
      index += 1;
    }
    if (path.length === 0) continue;

    if (x === "?" && y === "?") {
      entries.push({ path, oldPath, status: "?", staged: false, untracked: true, conflict: false });
      continue;
    }
    const conflict = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(`${x}${y}`);
    if (conflict) {
      entries.push({ path, oldPath, status: `${x}${y}`, staged: false, untracked: false, conflict: true });
      continue;
    }
    if (x !== " ") {
      entries.push({ path, oldPath, status: x, staged: true, untracked: false, conflict: false });
    }
    if (y !== " " && y !== "?") {
      entries.push({ path, oldPath, status: y, staged: false, untracked: false, conflict: false });
    }
  }
  return entries;
}

export async function gitChanges(run: GitRun, cwd: string): Promise<ChangesResult> {
  const failed = (error: string): ChangesResult => ({ ok: false, error, entries: [] });
  let root: string;
  try {
    root = (await runChecked(run, ["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  try {
    const body = await runChecked(run, ["status", "--porcelain=v1", "-z", "-uall"], root);
    return { ok: true, error: null, entries: parseChangesBody(body) };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

function validPaths(paths: readonly string[]): boolean {
  return paths.every((path) => path.length > 0 && !path.startsWith("/") && !path.includes("..") && !path.includes("\0"));
}

export async function gitStage(
  run: GitRun,
  cwd: string,
  paths: readonly string[],
  all: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!all && paths.length === 0) return failed("没有要暂存的文件");
  if (!validPaths(paths)) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    // -A picks up deletions and untracked files alike within the pathspecs.
    const args = all && paths.length === 0 ? ["add", "-A"] : ["add", "-A", "--", ...paths];
    await runChecked(run, args, rootInfo.root, 30_000);
    return { ok: true, error: null, message: all && paths.length === 0 ? "已暂存全部改动" : "已暂存所选文件" };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitUnstage(
  run: GitRun,
  cwd: string,
  paths: readonly string[],
  all: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!all && paths.length === 0) return failed("没有要取消暂存的文件");
  if (!validPaths(paths)) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const args = all && paths.length === 0 ? ["reset", "-q"] : ["reset", "-q", "HEAD", "--", ...paths];
    await runChecked(run, args, rootInfo.root, 30_000);
    return { ok: true, error: null, message: all && paths.length === 0 ? "已取消全部暂存" : "已取消暂存所选文件" };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export interface CommitCreateResult extends ActionResult {
  /** Short hash of the created commit, when available. */
  shortHash: string | null;
}

/**
 * Commit with the IDEA semantics: the checked files are the commit scope,
 * committed from their working-tree state while the rest of the index stays
 * untouched. `git commit --only` is exactly this; untracked paths just need
 * to enter the index first (--only refuses unknown pathspecs).
 */
export async function gitCommitCreate(
  run: GitRun,
  cwd: string,
  message: string,
  paths: readonly string[],
  amend: boolean,
): Promise<CommitCreateResult> {
  const failed = (error: string): CommitCreateResult => ({ ok: false, error, message: null, shortHash: null });
  const note = message.trim();
  if (note.length === 0) return failed("提交信息不能为空");
  if (!amend && paths.length === 0) return failed("请至少勾选一个要提交的文件");
  if (!validPaths(paths)) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const root = rootInfo.root;
  const commitArgs = ["commit", "--only", ...(amend ? ["--amend"] : []), "-m", note.slice(0, 20000)];

  try {
    if (paths.length === 0) {
      // amend with no checked files: reword HEAD without pulling unrelated staged changes.
      await runChecked(run, commitArgs, root, 60_000);
    } else {
      // `add` below would resolve a conflicted file whatever it holds now, so git's own
      // "unmerged files" refusal never gets a say. Hold the ones still carrying their markers.
      const unresolved = await unresolvedConflicts(run, root, paths);
      if (unresolved.length > 0) {
        return failed(`仍有未解决的冲突：${unresolved.join("、")}。请先处理文件里的冲突标记，或在文件菜单中选择采用本方 / 采用对方`);
      }
      try {
        await runChecked(run, ["add", "--", ...paths], root, 30_000);
      } catch {
        // already-tracked paths are fine; --only still knows them via HEAD
      }
      await runChecked(run, [...commitArgs, "--", ...paths], root, 60_000);
    }
    let shortHash: string | null = null;
    try {
      shortHash = (await runChecked(run, ["rev-parse", "--short", "HEAD"], root)).trim();
    } catch {
      // hash is cosmetic
    }
    return { ok: true, error: null, message: amend ? "已修正上一提交" : "已创建提交", shortHash };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Normalize a raw commit message (`%B`): unify line endings, drop leading
 * blank lines, and strip trailing blank lines plus trailing `#` comment lines
 * while keeping `#` lines inside the body (or a `#`-prefixed subject).
 */
export function cleanCommitMessage(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[0]!.trim().length === 0) lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]!.trim().length === 0) lines.pop();
  let end = lines.length;
  while (end > 0 && (lines[end - 1]!.trim().length === 0 || lines[end - 1]!.startsWith("#"))) {
    end -= 1;
  }
  const kept = end > 0 ? lines.slice(0, end) : lines;
  return kept.join("\n").trimEnd();
}

export async function gitRecentMessages(run: GitRun, cwd: string): Promise<RecentMessagesResult> {
  const failed = (error: string): RecentMessagesResult => ({ ok: false, error, messages: [] });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const body = await runChecked(run, ["log", "-20", `--format=%B${RS}`], rootInfo.root);
    const messages = body
      .split(RS)
      .map((record) => cleanCommitMessage(record))
      .filter((msg) => msg.length > 0);
    return { ok: true, error: null, messages };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitDiff(
  run: GitRun,
  cwd: string,
  mode: "worktree" | "staged" | "head" | "commit" | "stash",
  ref: string,
  path: string,
  maxLines: number,
): Promise<DiffResult> {
  const failed = (error: string): DiffResult => ({ ok: false, error, text: "", truncated: false, binary: false });
  if (!validPaths([path])) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  let args: readonly string[];
  if (mode === "worktree") {
    args = ["diff", "--no-color", "-M", "--", path];
  } else if (mode === "staged") {
    args = ["diff", "--no-color", "-M", "--cached", "--", path];
  } else if (mode === "head") {
    // Until the first commit there is no HEAD for git to resolve; it stands for an empty tree then.
    const head = (await headOrNull(run, rootInfo.root)) ?? (await emptyTree(run, rootInfo.root));
    args = ["diff", "--no-color", "-M", head, "--", path];
  } else if (mode === "commit") {
    if (!/^[0-9a-fA-F]{4,40}$/.test(ref)) return failed("无效的提交哈希");
    // --format= keeps the patch, drops the commit header; --first-parent
    // mirrors what the commit detail list shows for merge commits.
    args = ["show", "--no-color", "-M", "--first-parent", "--format=", ref, "--", path];
  } else {
    if (!/^\d{1,4}$/.test(ref)) return failed("无效的贮藏索引");
    const label = `stash@{${ref}}`;
    args = ["diff", "--no-color", "-M", `${label}^`, label, "--", path];
  }
  try {
    const body = await runChecked(run, args, rootInfo.root);
    const binary = body.includes("Binary files") && body.includes("differ");
    const lines = body.split("\n");
    const truncated = lines.length > maxLines;
    const text = truncated ? lines.slice(0, maxLines).join("\n") : body;
    return { ok: true, error: null, text, truncated, binary };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Restore one file to HEAD, IDEA-style rollback. Files that do not exist in
 * HEAD (staged additions, untracked files) are unstaged and removed from the
 * working tree — the client confirms before calling.
 */
export async function gitRollbackFile(run: GitRun, cwd: string, path: string): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!validPaths([path])) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const root = rootInfo.root;
  try {
    let inHead = true;
    try {
      await runChecked(run, ["cat-file", "-e", `HEAD:${path}`], root);
    } catch {
      inHead = false;
    }
    if (inHead) {
      await runChecked(run, ["checkout", "HEAD", "--", path], root, 15_000);
      return { ok: true, error: null, message: `已还原 ${path}` };
    }
    try {
      await runChecked(run, ["reset", "-q", "HEAD", "--", path], root);
    } catch {
      // not staged at all (plain untracked file) — nothing to unstage
    }
    try {
      await unlink(pathJoin(root, path));
    } catch {
      // already gone
    }
    return { ok: true, error: null, message: `已删除 ${path}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// stash
// ---------------------------------------------------------------------------

const STASH_FORMAT = ["%gd", "%s", "%aI"].join(US);

export function parseStashListBody(body: string): { label: string; subject: string; date: string; index: number }[] {
  const entries: { label: string; subject: string; date: string; index: number }[] = [];
  for (const record of body.split("\n")) {
    if (record.trim().length === 0) continue;
    const [label, subject, date] = record.split(US);
    if (!label) continue;
    const match = /stash@\{(\d+)\}$/.exec(label);
    entries.push({
      label,
      subject: subject ?? "",
      date: date ?? "",
      index: match ? Number.parseInt(match[1] ?? "0", 10) : 0,
    });
  }
  return entries;
}

export async function gitStashList(run: GitRun, cwd: string): Promise<StashListResult> {
  const failed = (error: string): StashListResult => ({ ok: false, error, stashes: [] });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const body = await runChecked(run, ["stash", "list", `--format=${STASH_FORMAT}`], rootInfo.root);
    const base = parseStashListBody(body);
    const stashes: StashEntry[] = [];
    for (const entry of base) {
      let files: StashEntry["files"] = [];
      try {
        const showBody = await runChecked(
          run,
          ["stash", "show", "--name-status", "-z", entry.label],
          rootInfo.root,
        );
        const tokens = showBody.length === 0 ? [] : showBody.split("\0").filter((token) => token.length > 0);
        files = parseNameStatusTokens(tokens).map((item) => ({ path: item.path, status: item.status }));
      } catch {
        // untracked-only stashes have no tracked diff; leave files empty
      }
      stashes.push({ ...entry, files });
    }
    return { ok: true, error: null, stashes };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export interface StashPushResult extends ActionResult {
  /** True when the working tree was clean and nothing got stashed. */
  empty: boolean;
}

/** Stash everything, or only the checked paths (including their untracked files). */
export async function gitStashPush(
  run: GitRun,
  cwd: string,
  message: string,
  paths: readonly string[],
): Promise<StashPushResult> {
  const failed = (error: string): StashPushResult => ({ ok: false, error, message: null, empty: false });
  if (!validPaths(paths)) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const args = ["stash", "push", "-u"];
    const note = message.trim();
    if (note.length > 0) args.push("-m", note.slice(0, 500));
    if (paths.length > 0) {
      args.push("--", ...paths);
    }
    const body = await runChecked(run, args, rootInfo.root, 60_000);
    if (/No local changes to save/.test(body)) {
      return { ok: true, error: null, message: "没有可贮藏的改动", empty: true };
    }
    return { ok: true, error: null, message: paths.length > 0 ? "已贮藏所选文件" : "已贮藏全部改动", empty: false };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitStashApply(
  run: GitRun,
  cwd: string,
  index: number,
  drop: boolean,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  const label = `stash@{${index}}`;
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    await runChecked(run, ["stash", drop ? "pop" : "apply", label], rootInfo.root, 60_000);
    return {
      ok: true,
      error: null,
      message: drop ? `已恢复并删除 ${label}` : `已恢复 ${label}（保留贮藏）`,
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitStashDrop(run: GitRun, cwd: string, index: number): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  const label = `stash@{${index}}`;
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    await runChecked(run, ["stash", "drop", label], rootInfo.root, 30_000);
    return { ok: true, error: null, message: `已删除 ${label}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// merge / rebase / cherry-pick
// ---------------------------------------------------------------------------

/** rev-parse --git-dir is relative to the cwd it ran in; absolutise it. */
async function gitDirOf(run: GitRun, root: string): Promise<string> {
  const dir = (await runChecked(run, ["rev-parse", "--git-dir"], root)).trim();
  return pathIsAbsolute(dir) ? dir : pathJoin(root, dir);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readTextSafe(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parseMergeBranch(msg: string | null): string | null {
  if (msg === null) return null;
  const match = /^Merge (?:remote-tracking )?(?:branch|tag) '([^']+)'/m.exec(msg);
  return match ? (match[1] ?? null) : null;
}

function parseIntSafe(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Which long-running sequence (if any) is in progress, read from .git files. */
export async function gitSequenceState(run: GitRun, cwd: string): Promise<SequenceState> {
  const failed = (error: string): SequenceState => ({
    ok: false, error, kind: "none", branch: null, step: null, total: null, conflicts: [],
  });
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const root = rootInfo.root;
  try {
    const gitDir = await gitDirOf(run, root);
    let conflictPaths: string[] = [];
    try {
      const body = await runChecked(run, ["diff", "--name-only", "--diff-filter=U"], root);
      conflictPaths = body.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    } catch {
      // unborn HEAD etc.
    }

    if (await pathExists(pathJoin(gitDir, "CHERRY_PICK_HEAD"))) {
      return { ok: true, error: null, kind: "cherryPick", branch: null, step: null, total: null, conflicts: conflictPaths };
    }
    if (await pathExists(pathJoin(gitDir, "REVERT_HEAD"))) {
      return { ok: true, error: null, kind: "revert", branch: null, step: null, total: null, conflicts: conflictPaths };
    }
    if (await pathExists(pathJoin(gitDir, "rebase-merge"))) {
      const headName = await readTextSafe(pathJoin(gitDir, "rebase-merge", "head-name"));
      const branch = headName !== null ? headName.replace(/^refs\/heads\//, "").trim() : null;
      const step = parseIntSafe(await readTextSafe(pathJoin(gitDir, "rebase-merge", "msgnum")));
      const total = parseIntSafe(await readTextSafe(pathJoin(gitDir, "rebase-merge", "end")));
      return { ok: true, error: null, kind: "rebase", branch: branch || null, step, total, conflicts: conflictPaths };
    }
    if (await pathExists(pathJoin(gitDir, "rebase-apply"))) {
      const step = parseIntSafe(await readTextSafe(pathJoin(gitDir, "rebase-apply", "next")));
      const total = parseIntSafe(await readTextSafe(pathJoin(gitDir, "rebase-apply", "last")));
      return { ok: true, error: null, kind: "rebase", branch: null, step, total, conflicts: conflictPaths };
    }
    if (await pathExists(pathJoin(gitDir, "MERGE_HEAD"))) {
      const msg = await readTextSafe(pathJoin(gitDir, "MERGE_MSG"));
      return { ok: true, error: null, kind: "merge", branch: parseMergeBranch(msg), step: null, total: null, conflicts: conflictPaths };
    }
    return { ok: true, error: null, kind: "none", branch: null, step: null, total: null, conflicts: conflictPaths };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

type ActiveSequence = Exclude<SequenceKind, "none">;

const SEQUENCE_VERB: Record<ActiveSequence, string> = {
  merge: "merge",
  rebase: "rebase",
  cherryPick: "cherry-pick",
  revert: "revert",
};

const SEQUENCE_LABEL: Record<ActiveSequence, string> = {
  merge: "合并",
  rebase: "变基",
  cherryPick: "拣选",
  revert: "还原",
};

async function sequenceInProgress(run: GitRun, root: string, kind: ActiveSequence): Promise<boolean> {
  const gitDir = await gitDirOf(run, root);
  if (kind === "merge") return pathExists(pathJoin(gitDir, "MERGE_HEAD"));
  if (kind === "cherryPick") return pathExists(pathJoin(gitDir, "CHERRY_PICK_HEAD"));
  if (kind === "revert") return pathExists(pathJoin(gitDir, "REVERT_HEAD"));
  return (await pathExists(pathJoin(gitDir, "rebase-merge"))) || (await pathExists(pathJoin(gitDir, "rebase-apply")));
}

export interface MergeActionResult extends ActionResult {
  /** True when the operation paused on conflicts (a banner takes over the UI). */
  conflicts: boolean;
}

/** Run merge/rebase/cherry-pick/revert; a conflict pause is a success-shaped outcome. */
async function runSequencer(
  run: GitRun,
  root: string,
  kind: ActiveSequence,
  args: readonly string[],
  doneMessage: string,
  conflictMessage: string,
): Promise<MergeActionResult> {
  try {
    await runChecked(run, args, root, 120_000);
    return { ok: true, error: null, message: doneMessage, conflicts: false };
  } catch (err) {
    if (await sequenceInProgress(run, root, kind)) {
      return { ok: true, error: null, message: conflictMessage, conflicts: true };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err), message: null, conflicts: false };
  }
}

export async function gitMerge(
  run: GitRun,
  cwd: string,
  ref: string,
  noFf: boolean,
): Promise<MergeActionResult> {
  const failed = (error: string): MergeActionResult => ({ ok: false, error, message: null, conflicts: false });
  if (!(await knownRef(run, cwd, ref))) return failed("无效的分支名");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const args = ["merge", ...(noFf ? ["--no-ff"] : []), ref];
  return runSequencer(run, rootInfo.root, "merge", args, `已合并 ${ref}`, `合并 ${ref} 遇到冲突，请解决后继续`);
}

export async function gitRebase(run: GitRun, cwd: string, ref: string): Promise<MergeActionResult> {
  const failed = (error: string): MergeActionResult => ({ ok: false, error, message: null, conflicts: false });
  if (!(await knownRef(run, cwd, ref))) return failed("无效的分支名");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  return runSequencer(
    run,
    rootInfo.root,
    "rebase",
    ["rebase", ref],
    `已将当前分支变基到 ${ref}`,
    `变基到 ${ref} 遇到冲突，请解决后继续`,
  );
}

export async function gitCherryPick(
  run: GitRun,
  cwd: string,
  hashes: readonly string[],
): Promise<MergeActionResult> {
  const failed = (error: string): MergeActionResult => ({ ok: false, error, message: null, conflicts: false });
  const clean = hashes.map((hash) => hash.trim()).filter((hash) => /^[0-9a-fA-F]{4,40}$/.test(hash));
  if (clean.length === 0) return failed("无效的提交哈希");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  return runSequencer(
    run,
    rootInfo.root,
    "cherryPick",
    ["cherry-pick", ...clean],
    `已拣选 ${clean.length} 个提交`,
    "拣选遇到冲突，请解决后继续",
  );
}

const CONFLICT_MARKER = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/m;

async function unmergedPaths(run: GitRun, root: string): Promise<string[]> {
  try {
    const body = await runChecked(run, ["diff", "--name-only", "-z", "--diff-filter=U"], root);
    return body.split("\0").filter((path) => path.length > 0);
  } catch {
    return [];
  }
}

/**
 * Stage only unmerged conflict paths whose conflict markers have been cleared.
 * Avoids `git add -u` so unrelated working-tree WIP is never pulled into the
 * sequencer commit, and refuses to auto-stage files that still have conflict
 * markers (or unmerged binary files that were not explicitly resolved/staged).
 */
async function stageResolvedConflicts(run: GitRun, root: string): Promise<string | null> {
  const paths = await unmergedPaths(run, root);
  if (paths.length === 0) return null;
  const unresolved = await unresolvedConflicts(run, root, paths);
  if (unresolved.length > 0) {
    return `仍有未解决的冲突：${unresolved.join("、")}`;
  }
  await runChecked(run, ["add", "-A", "--", ...paths], root, 30_000);
  return null;
}

/**
 * The conflicted files among `paths` that are not resolved yet: the file still
 * holds conflict markers, or is binary. Unmerged but marker-free files are left
 * out — staging them is how they get resolved.
 */
async function unresolvedConflicts(run: GitRun, root: string, paths: readonly string[]): Promise<string[]> {
  const unmerged = new Set(await unmergedPaths(run, root));
  const unresolved: string[] = [];
  for (const rel of paths) {
    if (!unmerged.has(rel)) continue;
    const text = await readTextSafe(pathJoin(root, rel));
    if (text !== null && (text.includes("\0") || CONFLICT_MARKER.test(text))) {
      unresolved.push(rel);
    }
  }
  return unresolved;
}

export async function gitSequenceAction(
  run: GitRun,
  cwd: string,
  sequence: ActiveSequence,
  action: "continue" | "skip" | "abort",
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (sequence === "merge" && action === "skip") return failed("合并没有可跳过的步骤");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  const root = rootInfo.root;
  const verb = SEQUENCE_VERB[sequence];
  const label = SEQUENCE_LABEL[sequence];
  try {
    if (action === "abort") {
      await runChecked(run, [verb, "--abort"], root, 60_000);
      return { ok: true, error: null, message: `已中止${label}` };
    }
    if (action === "skip") {
      await runChecked(run, [verb, "--skip"], root, 60_000);
      return { ok: true, error: null, message: "已跳过该步骤" };
    }
    // continue: only stage unmerged paths whose conflicts are actually resolved;
    // never run `git add -u`, which would sweep unrelated WIP into the commit.
    const unresolvedError = await stageResolvedConflicts(run, root);
    if (unresolvedError !== null) return failed(unresolvedError);
    await runChecked(run, [verb, "--continue"], root, 60_000);
    return { ok: true, error: null, message: `${label}已继续` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

async function isRebaseInProgress(gitDir: string): Promise<boolean> {
  return (await pathExists(pathJoin(gitDir, "rebase-merge"))) || (await pathExists(pathJoin(gitDir, "rebase-apply")));
}

/**
 * Resolve one unmerged path by taking our (user's own) or their side, then stage it.
 * During rebase git checks out the target/upstream base as HEAD, flipping git's
 * `--ours` / `--theirs` relative to merge/cherry-pick/revert; we swap flags on
 * rebase so `take: "ours"` consistently means the user's own branch changes.
 */
export async function gitConflictResolve(
  run: GitRun,
  cwd: string,
  path: string,
  take: "ours" | "theirs",
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!validPaths([path])) return failed("无效的文件路径");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const gitDir = await gitDirOf(run, rootInfo.root);
    const swapped = await isRebaseInProgress(gitDir);
    const gitSide = (take === "ours") !== swapped ? "--ours" : "--theirs";
    await runChecked(run, ["checkout", gitSide, "--", path], rootInfo.root, 15_000);
    await runChecked(run, ["add", "--", path], rootInfo.root, 15_000);
    return { ok: true, error: null, message: `已采用${take === "ours" ? "本方" : "对方"}版本：${path}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// history actions
// ---------------------------------------------------------------------------

export async function gitReset(
  run: GitRun,
  cwd: string,
  hash: string,
  mode: "soft" | "mixed" | "hard",
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) return failed("无效的提交哈希");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    await runChecked(run, ["reset", `--${mode}`, hash], rootInfo.root, 30_000);
    const labels = { soft: "软重置（保留暂存与工作区）", mixed: "重置（保留工作区改动）", hard: "硬重置（丢弃全部改动）" } as const;
    return { ok: true, error: null, message: `已重置到 ${hash.slice(0, 8)}：${labels[mode]}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function gitRevert(run: GitRun, cwd: string, hash: string): Promise<MergeActionResult> {
  const failed = (error: string): MergeActionResult => ({ ok: false, error, message: null, conflicts: false });
  if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) return failed("无效的提交哈希");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  return runSequencer(
    run,
    rootInfo.root,
    "revert",
    ["revert", "--no-edit", hash],
    `已还原提交 ${hash.slice(0, 8)}`,
    "还原遇到冲突，请解决后继续",
  );
}

export async function gitBranchRename(
  run: GitRun,
  cwd: string,
  name: string,
  newName: string,
): Promise<ActionResult> {
  const failed = (error: string): ActionResult => ({ ok: false, error, message: null });
  // The new name is typed, so it keeps to the accepted character set; the old one only has to be a branch.
  if (!isValidRefName(newName)) return failed("无效的分支名");
  const rootInfo = await gitRoot(run, cwd);
  if ("error" in rootInfo) return failed(rootInfo.error);
  try {
    const branch = await localBranchNamed(run, rootInfo.root, name);
    if (branch === null) return failed(`分支 ${name.slice(0, 80)} 不存在`);
    await runChecked(run, ["branch", "-m", "--", branch, newName], rootInfo.root, 15_000);
    return { ok: true, error: null, message: `已重命名 ${branch} → ${newName}` };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}
