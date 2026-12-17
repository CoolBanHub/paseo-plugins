/**
 * What one worktree is doing, in full: the commits it holds that the main one
 * lacks, and the changes it has not committed — the two things its row sums
 * up. The panel's repository is not this worktree's, so both are read through
 * the RPCs that take a folder: the commits by git.log on a range of the two
 * HEADs, the changes by git.changes with the worktree's own path as the
 * repository. A changed file opens in the diff viewer; a commit in the
 * panel's commit details.
 */
import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { gitChangesRpc, gitLogRpc } from "../shared/contracts";
import { StatusBadge } from "./CommitDetails";
import { statusLetter } from "./CommitPanel";
import { DiffView, type DiffRequest } from "./DiffView";
import { basename, dirname, formatRelativeTime } from "./format";
import { Button, DialogFooter, Hoverable, Notice, Tag, mono, nums, radius, transition, type, useKit } from "./kit";
import { Dialog, rowWash, useCopy, useMetrics, useTouchLayout } from "./parts";
import { baseText, branchLabel, caughtUpText, changesText, commitsAhead, upstreamText } from "./worktrees";
import type { ChangeEntry, ChangesResult, LogResult, WorktreeEntry } from "../shared/types";

/** Commits listed at most; a worktree with more has been going long, and its history is in the log. */
const LISTED = 50;

export function WorktreeDetailsDialog({
  worktree,
  mainHead,
  repoPath,
  refreshKey,
  onOpenChange,
  onSelectCommit,
}: {
  /** The worktree to show; null keeps the dialog closed. */
  worktree: WorktreeEntry | null;
  /** The main worktree's HEAD, as the list has it: what the commits are measured from. */
  mainHead: string;
  /** The panel's repository: any folder of it reads the commits. */
  repoPath: string | null;
  /** Bumped by the parent whenever the repository may have moved; the lists follow without blanking. */
  refreshKey: number;
  onOpenChange: (worktree: WorktreeEntry | null) => void;
  /** Opens the commit in the panel, below the log. */
  onSelectCommit: (hash: string) => void;
}) {
  const c = useKit();
  const copy = useCopy();
  const logRpc = useRpc(gitLogRpc);
  const changesRpc = useRpc(gitChangesRpc);
  const [commits, setCommits] = useState<LogResult | null>(null);
  const [changes, setChanges] = useState<ChangesResult | null>(null);
  /** Why neither list came back; null once both answered. */
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [diff, setDiff] = useState<DiffRequest | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);

  const path = worktree?.path;
  const head = worktree?.head;
  const prunable = worktree?.prunable === true;
  // Another worktree: what was shown belongs to the previous one.
  useEffect(() => {
    setCommits(null);
    setChanges(null);
    setFailure(null);
    setDiff(null);
    setDiffOpen(false);
  }, [path]);

  useEffect(() => {
    if (!path || head === undefined) return;
    let cancelled = false;
    setFailure(null);
    const range = commitsAhead(mainHead, head);
    Promise.all([
      range && repoPath
        ? logRpc({ repoPath, ref: range, limit: LISTED, skip: 0, path: "" })
        : Promise.resolve<LogResult>({ ok: true, error: null, commits: [], hasMore: false }),
      prunable
        ? // Its folder is gone: no sense asking git to read it.
          Promise.resolve<ChangesResult>({ ok: false, error: "目录已不存在", entries: [] })
        : changesRpc({ repoPath: path }),
    ])
      .then(([nextCommits, nextChanges]) => {
        if (cancelled) return;
        setCommits(nextCommits);
        setChanges(nextChanges);
      })
      .catch((err: unknown) => {
        if (!cancelled) setFailure(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, changesRpc, head, logRpc, mainHead, path, prunable, refreshKey, repoPath]);

  const retry = () => setAttempt((value) => value + 1);
  const retryButton = <Button size="sm" tone="secondary" label="重试" onPress={retry} />;

  const name = worktree ? basename(worktree.path) : "";
  const branch = worktree ? branchLabel(worktree) : "";
  const upstream = upstreamText(worktree?.status);
  const ahead = baseText(worktree?.base);
  const uncommitted = worktree ? changesText(worktree) : null;
  const range = worktree ? commitsAhead(mainHead, worktree.head) : null;
  const listed = commits?.ok ? commits.commits : [];
  const entries = changes?.ok ? changes.entries : [];
  // Only the first read of a worktree shows a spinner: a later one keeps what is there until more comes.
  const loading = worktree !== null && failure === null && (commits === null || changes === null);

  const openDiff = (entry: ChangeEntry) => {
    // The modes the changes tab opens a file in.
    const mode: DiffRequest["mode"] = entry.conflict || entry.untracked ? "head" : entry.staged ? "staged" : "worktree";
    setDiff({ mode, ref: "", path: entry.path });
    setDiffOpen(true);
  };

  return (
    <>
      <Dialog
        open={worktree !== null}
        onOpenChange={(open) => {
          if (!open) onOpenChange(null);
        }}
        title={name}
        icon="Folder"
        footer={(close) => (
          <DialogFooter>
            <Button tone="ghost" label="关闭" onPress={close} />
          </DialogFooter>
        )}
      >
        {worktree ? (
          <View style={{ gap: 12 }}>
            {/* Where it is, to copy: the folder is what a terminal wants. */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text numberOfLines={1} ellipsizeMode="middle" selectable style={{ ...type.small, ...mono, color: c.muted, flex: 1, minWidth: 0 }}>
                {worktree.path}
              </Text>
              <Button size="sm" tone="ghost" label="复制路径" icon="Copy" onPress={() => void copy(worktree.path, "路径")} />
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 6, rowGap: 4 }}>
              <Text numberOfLines={1} style={{ ...type.body, color: c.text, flexShrink: 1 }}>
                分支 {branch}
              </Text>
              {worktree.isMain ? <Tag label="主" tone="accent" /> : null}
              {worktree.isCurrent ? <Tag label="当前" /> : null}
              {worktree.bare ? <Tag label="bare" /> : null}
              {worktree.prunable ? <Tag label="失效" tone="warning" /> : null}
              {upstream ? (
                <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flexShrink: 1 }}>
                  {upstream}
                </Text>
              ) : null}
            </View>

            {loading ? (
              <View style={{ paddingVertical: 16, alignItems: "center", gap: 8 }}>
                <ActivityIndicator color={c.muted} />
                <Text style={{ ...type.small, color: c.muted }}>正在读取…</Text>
              </View>
            ) : null}

            {failure ? (
              // Neither list answered, the daemon itself being away: one way out for both.
              <Notice tone="danger" action={retryButton}>
                读取失败：{failure}
              </Notice>
            ) : null}

            {!loading && failure === null ? (
              <>
                {/* The commits the main worktree lacks, newest first. */}
                <View style={{ gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text style={{ ...type.body, fontWeight: "600", color: c.text }}>提交</Text>
                    {listed.length > 0 ? <Text style={{ ...type.small, ...nums, color: c.muted }}>{ahead ?? `${listed.length} 个`}</Text> : null}
                  </View>
                  {commits?.ok === false ? (
                    <Notice tone="danger" action={retryButton}>
                      读取提交失败：{commits.error ?? ""}
                    </Notice>
                  ) : null}
                  {commits?.ok && listed.length === 0 ? (
                    <Text style={{ ...type.small, color: c.muted }}>{range ? caughtUpText(worktree?.base) : "还没有提交"}</Text>
                  ) : null}
                  {listed.map((commit) => (
                    <CommitRow
                      key={commit.hash}
                      subject={commit.subject}
                      shortHash={commit.shortHash}
                      author={commit.authorName}
                      date={commit.committerDate}
                      onSelect={() => {
                        // The commit opens below the log, behind this dialog: the dialog gives way to it.
                        onOpenChange(null);
                        onSelectCommit(commit.hash);
                      }}
                    />
                  ))}
                  {commits?.ok && commits.hasMore ? (
                    <Text style={{ ...type.small, color: c.muted, paddingVertical: 4 }}>只列出最新的 {LISTED} 个，更早的在日志里</Text>
                  ) : null}
                </View>

                {/* What is not committed yet. */}
                <View style={{ gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text style={{ ...type.body, fontWeight: "600", color: c.text }}>改动</Text>
                    {uncommitted ? (
                      <Text style={{ ...type.small, ...nums, color: c.warningText }}>{uncommitted}</Text>
                    ) : null}
                  </View>
                  {prunable ? (
                    <Notice tone="warning" icon="TriangleAlert">
                      目录已不存在，读不到改动。它的记录还留着，可以用分支窗格里的「清理失效的 worktree 记录」去掉。
                    </Notice>
                  ) : null}
                  {!prunable && changes?.ok === false ? (
                    <Notice tone="danger" action={retryButton}>
                      读取改动失败：{changes.error ?? ""}
                    </Notice>
                  ) : null}
                  {changes?.ok && entries.length === 0 ? <Text style={{ ...type.small, color: c.muted }}>没有未提交的改动</Text> : null}
                  {entries.map((entry) => (
                    <ChangeRow key={`${entry.staged ? "s" : "w"}:${entry.path}`} entry={entry} onOpen={() => openDiff(entry)} />
                  ))}
                </View>
              </>
            ) : null}
          </View>
        ) : null}
      </Dialog>
      {/* Above the details when open: rendered after it. */}
      <DiffView open={diffOpen} onOpenChange={setDiffOpen} repoPath={path ?? null} request={diff} />
    </>
  );
}

/** One commit of the list: the whole row opens it in the panel. */
function CommitRow({
  subject,
  shortHash,
  author,
  date,
  onSelect,
}: {
  subject: string;
  shortHash: string;
  author: string;
  date: string;
  onSelect: () => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const touch = useTouchLayout();
  return (
    <Hoverable
      accessibilityLabel={`查看提交 ${shortHash} ${subject}`}
      onPress={onSelect}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "baseline",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: touch ? 10 : Math.max(4, m.padY),
        borderRadius: radius.control,
        ...transition,
        backgroundColor: rowWash(c, hovered),
      })}
    >
      <Text style={{ ...type.small, ...mono, ...nums, color: c.muted }}>{shortHash}</Text>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={{ ...type.body, color: c.text }}>
          {subject}
        </Text>
        <Text numberOfLines={1} style={{ ...type.label, fontWeight: "400", color: c.muted }}>
          {author} · {formatRelativeTime(date)}
        </Text>
      </View>
    </Hoverable>
  );
}

/** One changed file: its status letter, the whole row opens the diff. */
function ChangeRow({ entry, onOpen }: { entry: ChangeEntry; onOpen: () => void }) {
  const c = useKit();
  const m = useMetrics();
  const touch = useTouchLayout();
  const dir = dirname(entry.path);
  // Where the file sits, and for a rename what it was called; empty for a file at the repository root.
  const where = [dir !== "." ? dir : "", entry.oldPath ? `原 ${entry.oldPath}` : ""].filter(Boolean).join(" · ");
  const file = { ...mono, fontSize: m.mono, lineHeight: type.small.lineHeight, color: c.text } as const;
  const renamed = { ...type.small, ...mono, color: c.muted } as const;
  return (
    <Hoverable
      accessibilityLabel={`文件 ${entry.path}`}
      onPress={onOpen}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: touch ? 10 : Math.max(4, m.padY),
        borderRadius: radius.control,
        ...transition,
        backgroundColor: rowWash(c, hovered),
      })}
    >
      <StatusBadge status={entry.status} letter={statusLetter(entry)} />
      {touch ? (
        /* Two lines, as on the changes tab of a phone: the name keeps its width, the folder goes below. */
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={file}>
            {basename(entry.path)}
          </Text>
          {where ? <Text numberOfLines={1} style={{ ...type.label, fontWeight: "400", color: c.muted }}>{where}</Text> : null}
        </View>
      ) : (
        <>
          <Text numberOfLines={1} ellipsizeMode="middle" selectable style={{ ...file, flexShrink: 1 }}>
            {entry.path}
          </Text>
          {entry.oldPath ? <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...renamed, flexShrink: 2 }}>{`原 ${entry.oldPath}`}</Text> : null}
        </>
      )}
      {/* A file staged and modified since is listed twice: this tells the rows apart. */}
      {entry.staged ? <Tag label="已暂存" /> : null}
    </Hoverable>
  );
}
