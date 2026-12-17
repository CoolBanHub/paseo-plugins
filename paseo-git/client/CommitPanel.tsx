import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { statusColorOf } from "./colors";
import { ContextMenuModal, MenuButton, type MenuItem } from "./ContextMenu";
import { StatusBadge } from "./CommitDetails";
import { DiffView, type DiffRequest } from "./DiffView";
import { ConfirmDialog } from "./dialogs";
import { basename, dirname, formatRelativeTime, formatRollbackPrompt } from "./format";
import { buildDirTree, collectAllPaths, type TreeDir } from "./filetree";
import { Button, EmptyState, Icon, IconButton, Segmented, TextField, mono, nums, radius, transition, type, useKit } from "./kit";
import { CheckRow, HoverPressable, TriCheckbox, rowFrame, rowWash, useCopy, useMetrics } from "./parts";
import {
  gitChangesRpc,
  gitCommitCreateRpc,
  gitConflictResolveRpc,
  gitRecentMessagesRpc,
  gitRollbackFileRpc,
  gitStashApplyRpc,
  gitStashDropRpc,
  gitStashListRpc,
  gitStashPushRpc,
  gitStageRpc,
  gitUnstageRpc,
} from "../shared/contracts";
import type { ChangeEntry, ChangesResult, SequenceKind, StashEntry, StashListResult } from "../shared/types";

/**
 * The working-tree tab (IDEA's Commit panel): grouped & checked files on the
 * left, the message area with amend/recent/commit actions on the right, plus
 * a stash sub-tab. File rows carry the ⋯ menu that replaces JGC's context
 * menus; conflicts get inline ours/theirs resolution.
 */

const entryKey = (entry: ChangeEntry): string => `${entry.staged ? "s" : "w"}:${entry.path}`;

/** Width of the message column beside the files: the message, and the two commit buttons under it. */
const MESSAGE_WIDTH = 288;

/** The letter a changed file wears: the status code's own, but `U` for a file git lists as untracked and `C` for a conflict. */
export function statusLetter(entry: ChangeEntry): string {
  if (entry.untracked) return "U";
  if (entry.conflict) return "C";
  if (entry.status.startsWith("R")) return "R";
  return entry.status[0] ?? "M";
}

interface ChangeGroups {
  conflicts: ChangeEntry[];
  staged: ChangeEntry[];
  unstaged: ChangeEntry[];
  untracked: ChangeEntry[];
}

function groupChanges(entries: readonly ChangeEntry[]): ChangeGroups {
  const groups: ChangeGroups = { conflicts: [], staged: [], unstaged: [], untracked: [] };
  for (const entry of entries) {
    if (entry.conflict) groups.conflicts.push(entry);
    else if (entry.untracked) groups.untracked.push(entry);
    else if (entry.staged) groups.staged.push(entry);
    else groups.unstaged.push(entry);
  }
  return groups;
}

function conflictSideLabels(kind: SequenceKind): { ours: string; theirs: string } {
  if (kind === "rebase") {
    return { ours: "采用本方（当前分支改动）", theirs: "采用对方（目标分支版本）" };
  }
  if (kind === "cherryPick") {
    return { ours: "采用本方（当前分支版本）", theirs: "采用对方（拣选提交版本）" };
  }
  if (kind === "revert") {
    return { ours: "采用本方（当前分支版本）", theirs: "采用对方（还原目标版本）" };
  }
  if (kind === "merge") {
    return { ours: "采用本方（当前分支）", theirs: "采用对方（合入分支）" };
  }
  return { ours: "采用本方（当前分支）", theirs: "采用对方（传入改动）" };
}

export function CommitPanel({
  repoPath,
  compact,
  refreshKey,
  sequenceKind = "none",
  onMutated,
  onCommitAndPush,
}: {
  repoPath: string | null;
  /** Files above the message area instead of beside it, on a panel too narrow for both. */
  compact: boolean;
  /** Bumped by the parent whenever the repo state may have moved. */
  refreshKey: number;
  /** Ongoing sequence kind, used to label ours/theirs accurately. */
  sequenceKind?: SequenceKind;
  /** Notify the parent to refresh status/log/sequence state. */
  onMutated: () => void;
  onCommitAndPush: () => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const toast = useToast();
  const copy = useCopy();
  const changesRpc = useRpc(gitChangesRpc);
  const stageRpc = useRpc(gitStageRpc);
  const unstageRpc = useRpc(gitUnstageRpc);
  const commitRpc = useRpc(gitCommitCreateRpc);
  const recentRpc = useRpc(gitRecentMessagesRpc);
  const stashListRpc = useRpc(gitStashListRpc);
  const stashPushRpc = useRpc(gitStashPushRpc);
  const stashApplyRpc = useRpc(gitStashApplyRpc);
  const stashDropRpc = useRpc(gitStashDropRpc);
  const rollbackRpc = useRpc(gitRollbackFileRpc);
  const resolveRpc = useRpc(gitConflictResolveRpc);

  const [changes, setChanges] = useState<ChangesResult | null>(null);
  const [stashes, setStashes] = useState<StashListResult | null>(null);
  const [recentMessages, setRecentMessages] = useState<string[]>([]);
  const [subTab, setSubTab] = useState<"changes" | "stash">("changes");
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const [groupByDir, setGroupByDir] = useState(true);
  const [showUntracked, setShowUntracked] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const [expandedStashes, setExpandedStashes] = useState<Set<number>>(new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);

  const [diffRequest, setDiffRequest] = useState<DiffRequest | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<ChangeEntry | null>(null);
  const [stashConfirm, setStashConfirm] = useState<null | { kind: "drop"; stash: StashEntry }>(null);

  /** Width of the message column beside the files: the message, and the two commit buttons under it. */
const MESSAGE_WIDTH = 288;

/** Repository whose changes are loaded (or loading); a response for any other one is dropped. */
  const loadedRepoRef = useRef<string | null>(null);

  const load = useCallback(
    async (quiet = false) => {
      if (!repoPath) return;
      // The panel may have moved to another repository while git was running.
      const moved = () => loadedRepoRef.current !== repoPath;
      if (!quiet) setLoading(true);
      try {
        const [nextChanges, nextStashes] = await Promise.all([
          changesRpc({ repoPath }),
          stashListRpc({ repoPath }),
        ]);
        if (moved()) return;
        setChanges(nextChanges);
        setStashes(nextStashes);
        if (!nextChanges.ok && !quiet && !/not a git repository/i.test(nextChanges.error ?? "")) {
          toast.error(nextChanges.error?.split("\n")[0] ?? "读取改动失败");
        }
      } catch (err) {
        if (!quiet && !moved()) toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        if (!quiet && !moved()) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repoPath],
  );

  useEffect(() => {
    const sameRepo = loadedRepoRef.current === repoPath;
    loadedRepoRef.current = repoPath;
    if (!sameRepo) {
      // Another repository: nothing of the previous one's commit flow may carry over —
      // least of all an amend that would rewrite this one's last commit.
      setChanges(null);
      setStashes(null);
      setRecentMessages([]);
      setMessage("");
      setAmend(false);
    }
    void load(sameRepo);
    let cancelled = false;
    if (repoPath) {
      recentRpc({ repoPath })
        .then((result) => {
          if (!cancelled) setRecentMessages(result.ok ? result.messages : []);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath, refreshKey]);

  // Keep the checked set in sync: new entries default to checked, gone ones drop.
  useEffect(() => {
    if (!changes?.ok) return;
    const keys = new Set(changes.entries.map(entryKey));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const key of [...next]) {
        if (!keys.has(key)) next.delete(key);
      }
      for (const key of keys) {
        if (!knownKeysRef.current.has(key)) next.add(key);
      }
      knownKeysRef.current = keys;
      return next;
    });
  }, [changes]);

  const groups = useMemo(
    () => groupChanges(changes?.ok ? changes.entries : []),
    [changes],
  );

  const runAction = useCallback(
    async (busyKey: string, fallbackError: string, invoke: () => Promise<{ ok: boolean; error: string | null; message: string | null }>) => {
      if (!repoPath) return;
      setBusy(busyKey);
      try {
        const result = await invoke();
        if (result.ok) {
          if (result.message) toast.show(result.message, { variant: "success" });
          await load(true);
          onMutated();
        } else {
          toast.error(result.error ?? fallbackError);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repoPath, load, onMutated, toast],
  );

  const checkedPaths = useMemo(() => {
    if (!changes?.ok) return [];
    const paths = new Set<string>();
    for (const entry of changes.entries) {
      if (selected.has(entryKey(entry))) paths.add(entry.path);
    }
    return [...paths];
  }, [changes, selected]);

  const stage = (paths: string[], all = false) =>
    runAction("stage", "暂存失败", () => stageRpc({ repoPath: repoPath ?? "", paths, all }));
  const unstage = (paths: string[], all = false) =>
    runAction("unstage", "取消暂存失败", () => unstageRpc({ repoPath: repoPath ?? "", paths, all }));

  const rollback = (entry: ChangeEntry) =>
    runAction("rollback", "回滚失败", () => rollbackRpc({ repoPath: repoPath ?? "", path: entry.path }));

  const resolveConflict = (entry: ChangeEntry, take: "ours" | "theirs") =>
    runAction("resolve", "解决冲突失败", () =>
      resolveRpc({ repoPath: repoPath ?? "", path: entry.path, take }),
    );

  const doCommit = useCallback(
    async (andPush: boolean) => {
      if (!repoPath) return;
      if (!amend && checkedPaths.length === 0) {
        toast.error("请至少勾选一个要提交的文件");
        return;
      }
      const note = message.trim() || (amend ? (recentMessages[0] ?? "") : "");
      if (note.length === 0) {
        toast.error("请填写提交信息");
        return;
      }
      setBusy("commit");
      try {
        const result = await commitRpc({ repoPath, message: note, paths: checkedPaths, amend });
        if (result.ok) {
          toast.show(result.message ?? "已创建提交", { variant: "success" });
          setMessage("");
          setAmend(false);
          await load(true);
          onMutated();
          if (andPush) onCommitAndPush();
        } else {
          toast.error(result.error ?? "提交失败");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [amend, checkedPaths, load, message, onCommitAndPush, onMutated, recentMessages, repoPath, toast],
  );

  const stashChecked = () =>
    runAction("stash", "贮藏失败", () =>
      stashPushRpc({ repoPath: repoPath ?? "", message: "", paths: checkedPaths }),
    );

  const stashAll = () =>
    runAction("stash", "贮藏失败", () => stashPushRpc({ repoPath: repoPath ?? "", message: "", paths: [] }));

  const openDiff = (entry: ChangeEntry) => {
    const mode: DiffRequest["mode"] =
      entry.conflict || entry.untracked ? "head" : entry.staged ? "staged" : "worktree";
    setDiffRequest({ mode, ref: "", path: entry.path });
    setDiffOpen(true);
  };

  const fileMenu = (entry: ChangeEntry): MenuItem[] => {
    const items: MenuItem[] = [
      { key: "diff", label: "查看差异", icon: "FileDiff", onPress: () => openDiff(entry) },
      { key: "-", label: "", onPress: () => undefined },
    ];
    if (entry.conflict) {
      const side = conflictSideLabels(sequenceKind);
      items.push(
        { key: "ours", label: side.ours, icon: "ShieldCheck", onPress: () => resolveConflict(entry, "ours") },
        { key: "theirs", label: side.theirs, icon: "Shield", onPress: () => resolveConflict(entry, "theirs") },
      );
    } else if (entry.staged) {
      items.push({ key: "unstage", label: "取消暂存", icon: "CircleDashed", onPress: () => unstage([entry.path]) });
    } else {
      items.push({ key: "stage", label: "暂存", icon: "CirclePlus", onPress: () => stage([entry.path]) });
    }
    const rollbackPrompt = formatRollbackPrompt(entry, changes?.ok ? changes.entries : []);
    items.push(
      { key: "-", label: "", onPress: () => undefined },
      { key: "rollback", label: rollbackPrompt.menuLabel, icon: rollbackPrompt.deletesFile ? "Trash2" : "Undo2", danger: true, onPress: () => setRollbackTarget(entry) },
      { key: "copy", label: "复制路径", icon: "Copy", onPress: () => void copy(entry.path, "路径") },
    );
    return items;
  };

  const stashMenu = (stash: StashEntry): MenuItem[] => [
    { key: "apply", label: `恢复 ${stash.label}（保留贮藏）`, icon: "PackageOpen", onPress: () => applyStash(stash.index, false) },
    { key: "pop", label: `恢复 ${stash.label} 并删除`, icon: "PackageCheck", onPress: () => applyStash(stash.index, true) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "drop", label: `删除 ${stash.label}…`, icon: "Trash2", danger: true, onPress: () => setStashConfirm({ kind: "drop", stash }) },
  ];

  const applyStash = (index: number, drop: boolean) =>
    runAction("stash-apply", "恢复贮藏失败", () => stashApplyRpc({ repoPath: repoPath ?? "", index, drop }));

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectMany = (entries: readonly ChangeEntry[], on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const entry of entries) {
        const key = entryKey(entry);
        if (on) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  const toggleDir = (path: string) => {
    setCollapsedDirs((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleStash = (index: number) => {
    setExpandedStashes((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const toggleGroup = (key: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const visibleGroups: { key: string; title: string; entries: ChangeEntry[] }[] = [];
  if (groups.conflicts.length > 0) visibleGroups.push({ key: "conflicts", title: "合并冲突", entries: groups.conflicts });
  if (groups.staged.length > 0) visibleGroups.push({ key: "staged", title: "已暂存", entries: groups.staged });
  if (groups.unstaged.length > 0) visibleGroups.push({ key: "unstaged", title: "未暂存改动", entries: groups.unstaged });
  if (showUntracked && groups.untracked.length > 0) visibleGroups.push({ key: "untracked", title: "未跟踪文件", entries: groups.untracked });

  const nothingToShow = visibleGroups.length === 0 && !loading;
  const rollbackConfirm = rollbackTarget
    ? formatRollbackPrompt(rollbackTarget, changes?.ok ? changes.entries : [])
    : null;

  /** Ticking amend brings the last message back into an empty message box. */
  const toggleAmend = () => {
    const next = !amend;
    setAmend(next);
    if (next && message.trim().length === 0) {
      if (recentMessages[0]) {
        setMessage(recentMessages[0]);
      } else if (repoPath) {
        recentRpc({ repoPath })
          .then((result) => {
            if (result.ok && result.messages[0]) {
              setRecentMessages(result.messages);
              setMessage((cur) => (cur.trim().length === 0 ? result.messages[0]! : cur));
            }
          })
          .catch(() => undefined);
      }
    }
  };

  const rowIcon = m.phone ? 34 : 28;
  const stashCount = stashes?.ok && stashes.stashes.length > 0 ? stashes.stashes.length : 0;

  return (
    <View style={{ flex: 1, flexDirection: compact ? "column" : "row", backgroundColor: c.bg, minWidth: 0 }}>
      {/* File list. Stacked, it is the part that scrolls: it gives up height and
          the message area below it keeps its own. */}
      <View
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          borderRightWidth: compact ? 0 : 1,
          borderRightColor: c.line,
          borderBottomWidth: compact ? 1 : 0,
          borderBottomColor: c.line,
        }}
      >
        {/* Sub-tab + toolbar — wraps instead of overflowing on narrow panels */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            columnGap: 8,
            rowGap: 8,
            paddingHorizontal: 8,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: c.line,
          }}
        >
          <Segmented
            value={subTab}
            onChange={setSubTab}
            accessibilityLabel="工作区里的内容"
            options={[
              { value: "changes", label: "改动" },
              { value: "stash", label: stashCount > 0 ? `贮藏 ${stashCount}` : "贮藏" },
            ]}
          />
          <View style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center" }}>
            {subTab === "changes" ? (
              <>
                <IconButton icon="ListTree" label="按目录分组" size={rowIcon} iconSize={m.icon} active={groupByDir} onPress={() => setGroupByDir((v) => !v)} />
                <IconButton icon="Eye" label="显示未跟踪文件" size={rowIcon} iconSize={m.icon} active={showUntracked} onPress={() => setShowUntracked((v) => !v)} />
                <IconButton icon="CirclePlus" label="全部暂存" size={rowIcon} iconSize={m.icon} disabled={busy !== null} onPress={() => stage([], true)} />
                <IconButton icon="CircleDashed" label="全部取消暂存" size={rowIcon} iconSize={m.icon} disabled={busy !== null} onPress={() => unstage([], true)} />
              </>
            ) : (
              <>
                <IconButton
                  icon="Package"
                  label="贮藏勾选文件"
                  size={rowIcon}
                  iconSize={m.icon}
                  disabled={busy !== null || checkedPaths.length === 0}
                  onPress={stashChecked}
                />
                <IconButton icon="PackageOpen" label="贮藏全部改动" size={rowIcon} iconSize={m.icon} disabled={busy !== null} onPress={stashAll} />
              </>
            )}
            <IconButton icon="RotateCw" label="刷新" size={rowIcon} iconSize={m.icon} disabled={busy !== null} onPress={() => void load()} />
            {busy !== null ? (
              <View style={{ width: 20, alignItems: "center" }}>
                <ActivityIndicator size="small" color={c.muted} />
              </View>
            ) : null}
          </View>
        </View>

        {subTab === "changes" ? (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 10 }}>
            {loading && changes === null ? (
              <View style={{ padding: 24, alignItems: "center" }}>
                <ActivityIndicator color={c.muted} />
              </View>
            ) : null}
            {nothingToShow ? (
              <EmptyState icon="CircleCheck" title="工作区干净" detail="没有待提交的改动" />
            ) : null}
            {visibleGroups.map((group) => {
              const collapsed = collapsedGroups.has(group.key);
              const checkedCount = group.entries.filter((entry) => selected.has(entryKey(entry))).length;
              return (
                <View key={group.key}>
                  <GroupHeader
                    title={group.title}
                    count={group.entries.length}
                    checked={checkedCount}
                    expanded={!collapsed}
                    onToggle={() => toggleGroup(group.key)}
                    onSelectAll={() => selectMany(group.entries, checkedCount < group.entries.length)}
                    action={
                      group.key === "staged" ? (
                        <IconButton
                          icon="CircleDashed"
                          label="取消整组暂存"
                          size={m.phone ? 32 : 24}
                          iconSize={m.icon}
                          disabled={busy !== null}
                          onPress={() => unstage(group.entries.map((entry) => entry.path))}
                        />
                      ) : group.key !== "conflicts" ? (
                        <IconButton
                          icon="CirclePlus"
                          label="暂存整组"
                          size={m.phone ? 32 : 24}
                          iconSize={m.icon}
                          disabled={busy !== null}
                          onPress={() => stage(group.entries.map((entry) => entry.path))}
                        />
                      ) : undefined
                    }
                  />
                  {!collapsed ? (
                    <ChangeGroupBody
                      group={group}
                      selected={selected}
                      groupByDir={groupByDir}
                      collapsedDirs={collapsedDirs}
                      onToggleDir={toggleDir}
                      onToggle={toggleSelect}
                      onOpenDiff={openDiff}
                      menuFor={fileMenu}
                    />
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        ) : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 10 }}>
            {stashes?.ok && stashes.stashes.length === 0 ? (
              <EmptyState icon="PackageOpen" title="没有贮藏" detail="贮藏勾选的文件或全部改动后，会列在这里" />
            ) : null}
            {stashes?.ok
              ? stashes.stashes.map((stash) => {
                  const expanded = expandedStashes.has(stash.index);
                  return (
                    <View
                      key={stash.label}
                      style={{ marginHorizontal: 8, marginTop: 8, borderRadius: radius.card, borderWidth: 1, borderColor: c.line, overflow: "hidden" }}
                    >
                      <HoverPressable
                        accessibilityRole="button"
                        accessibilityLabel={`贮藏 ${stash.subject}`}
                        aria-expanded={expanded}
                        onPress={() => toggleStash(stash.index)}
                        style={({ hovered }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingLeft: 12,
                          paddingRight: 4,
                          paddingVertical: m.phone ? 10 : 6,
                          ...transition,
                          backgroundColor: rowWash(c, hovered),
                        })}
                      >
                        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={m.icon} color={c.muted} />
                        <Icon name="Package" size={m.icon} color={c.accent} />
                        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                          <Text numberOfLines={1} style={{ ...type.body, color: c.text }}>
                            {stash.subject}
                          </Text>
                          <SubLine>
                            {stash.label} · {formatRelativeTime(stash.date)} · {stash.files.length} 个文件
                          </SubLine>
                        </View>
                        <MenuButton label={`贮藏 ${stash.label} 的操作`} icon="Archive" items={stashMenu(stash)} />
                      </HoverPressable>
                      {expanded ? (
                        <View style={{ borderTopWidth: 1, borderTopColor: c.line, paddingVertical: 4, gap: 2 }}>
                          {stash.files.map((file) => (
                            <View
                              key={file.path}
                              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: m.phone ? 6 : 3 }}
                            >
                              <StatusBadge status={file.status} />
                              <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...mono, fontSize: m.mono, lineHeight: type.small.lineHeight, color: c.text, flex: 1 }}>
                                {file.path}
                              </Text>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  );
                })
              : null}
          </ScrollView>
        )}
      </View>

      {/* Message area: side column when wide, a footer of its own height when stacked. */}
      <View
        style={{
          // Stacked, no `flex`: a basis of 0 would give it no height and push it out of the panel.
          // Beside the files it has a width of its own, so the files keep the rest of the panel.
          width: compact ? undefined : MESSAGE_WIDTH,
          flexShrink: 0,
          padding: 8,
          gap: 8,
          justifyContent: "flex-start",
          backgroundColor: compact ? c.surface : "transparent",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {/* Out to the column's edge, so the box lines up with the field under it. */}
          <View style={{ marginHorizontal: -8, flexShrink: 1 }}>
            <CheckRow label="修正上一提交" checked={amend} onChange={() => toggleAmend()} />
          </View>
          <IconButton icon="History" label="最近提交信息" onPress={() => setRecentOpen(true)} />
          <Text style={{ marginLeft: "auto", ...type.small, ...nums, color: c.muted }}>勾选 {checkedPaths.length} 个文件</Text>
        </View>

        <TextField
          accessibilityLabel="提交信息"
          mono
          value={message}
          onChangeText={setMessage}
          placeholder="提交信息…"
          multiline
          textAlignVertical="top"
          wrapStyle={{ flexShrink: 0 }}
          style={{
            // Of its own height, growing with the message: the buttons stay right under it.
            minHeight: m.phone ? 72 : compact ? 64 : 96,
            maxHeight: compact ? 140 : undefined,
          }}
        />

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Button
            tone="primary"
            size={compact ? "sm" : "md"}
            label={amend ? "修正提交" : "提交"}
            icon="Check"
            disabled={busy !== null || (!amend && checkedPaths.length === 0)}
            onPress={() => void doCommit(false)}
          />
          <Button
            tone="secondary"
            size={compact ? "sm" : "md"}
            label="提交并推送"
            icon="CloudUpload"
            disabled={busy !== null || (!amend && checkedPaths.length === 0)}
            onPress={() => void doCommit(true)}
          />
        </View>
      </View>

      <DiffView open={diffOpen} onOpenChange={setDiffOpen} repoPath={repoPath} request={diffRequest} />

      <ContextMenuModal
        open={recentOpen}
        onOpenChange={setRecentOpen}
        title="最近提交信息"
        icon="History"
        items={recentMessages.slice(0, 10).map((text, index) => ({
          key: `msg-${index}`,
          label: text.split("\n")[0] ?? text,
          icon: "MessageSquareText",
          onPress: () => setMessage(text),
        }))}
      />

      <ConfirmDialog
        open={rollbackTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRollbackTarget(null);
        }}
        title={rollbackConfirm?.title ?? "回滚改动"}
        message={rollbackConfirm?.message ?? ""}
        detail={rollbackTarget?.path}
        mono
        confirmLabel={rollbackConfirm?.confirmLabel ?? "回滚"}
        danger
        onConfirm={() => {
          if (rollbackTarget) rollback(rollbackTarget);
        }}
      />

      <ConfirmDialog
        open={stashConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setStashConfirm(null);
        }}
        title="删除贮藏"
        message={`确定删除 ${stashConfirm?.stash.label ?? ""} 吗？`}
        detail={stashConfirm?.stash.subject}
        confirmLabel="删除"
        danger
        onConfirm={() => {
          if (stashConfirm) {
            runAction("stash-drop", "删除贮藏失败", () => stashDropRpc({ repoPath: repoPath ?? "", index: stashConfirm.stash.index }));
          }
        }}
      />
    </View>
  );
}

/** The smaller line under a row's name. */
function SubLine({ children }: { children: React.ReactNode }) {
  const c = useKit();
  return (
    <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
      {children}
    </Text>
  );
}

function GroupHeader({
  title,
  count,
  checked,
  expanded,
  onToggle,
  onSelectAll,
  action,
}: {
  title: string;
  count: number;
  checked: number;
  expanded: boolean;
  onToggle: () => void;
  onSelectAll: () => void;
  action?: React.ReactNode;
}) {
  const c = useKit();
  const m = useMetrics();
  const state = checked === 0 ? "none" : checked === count ? "all" : "some";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 6, paddingTop: 8, paddingBottom: 2 }}>
      <HoverPressable
        accessibilityRole="button"
        accessibilityLabel={`${title}（${count}）`}
        aria-expanded={expanded}
        onPress={onToggle}
        style={({ hovered }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flex: 1,
          minWidth: 0,
          paddingVertical: 4,
          paddingHorizontal: 4,
          borderRadius: radius.control,
          ...transition,
          backgroundColor: rowWash(c, hovered),
        })}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={m.icon} color={c.muted} />
        {/* Named after its group, as the tags pane names its boxes: three boxes all called 「全选」 tell nobody which is which. */}
        <TriCheckbox state={state} label={`${state === "all" ? "取消全选" : "全选"} ${title}`} onPress={onSelectAll} />
        <Text style={{ ...type.label, color: c.text }}>{title}</Text>
        <Text style={{ ...type.label, fontWeight: "400", ...nums, color: c.muted }}>{count}</Text>
      </HoverPressable>
      {action}
    </View>
  );
}

function ChangeGroupBody({
  group,
  selected,
  groupByDir,
  collapsedDirs,
  onToggleDir,
  onToggle,
  onOpenDiff,
  menuFor,
}: {
  group: { key: string; title: string; entries: ChangeEntry[] };
  selected: Set<string>;
  groupByDir: boolean;
  collapsedDirs: Set<string>;
  onToggleDir: (path: string) => void;
  onToggle: (key: string) => void;
  onOpenDiff: (entry: ChangeEntry) => void;
  menuFor: (entry: ChangeEntry) => MenuItem[];
}) {
  const c = useKit();
  const m = useMetrics();
  if (!groupByDir) {
    return (
      <View>
        {group.entries.map((entry) => (
          <ChangeFileRow
            key={entryKey(entry)}
            entry={entry}
            checked={selected.has(entryKey(entry))}
            onToggle={() => onToggle(entryKey(entry))}
            onOpen={() => onOpenDiff(entry)}
            menu={menuFor(entry)}
          />
        ))}
      </View>
    );
  }
  const tree = buildDirTree(group.entries.map((entry) => ({ path: entry.path, value: entry })));
  const renderDir = (dir: TreeDir<ChangeEntry>, depth: number): React.ReactNode => {
    const dirEntries = collectAllPaths({ rootFiles: [], dirs: [dir] }).map(
      (path) => group.entries.find((entry) => entry.path === path)!,
    );
    const dirChecked = dirEntries.filter((entry) => selected.has(entryKey(entry))).length;
    const expanded = !collapsedDirs.has(dir.path);
    return (
      <View key={dir.path}>
        <HoverPressable
          accessibilityRole="button"
          accessibilityLabel={`目录 ${dir.name}`}
          aria-expanded={expanded}
          onPress={() => onToggleDir(dir.path)}
          style={({ hovered }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            ...rowFrame(m),
            marginLeft: 8 + depth * 12,
            backgroundColor: rowWash(c, hovered),
          })}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={m.icon} color={c.muted} />
          <Icon name="Folder" size={m.icon} color={c.muted} />
          <Text numberOfLines={1} style={{ ...mono, fontSize: m.meta, lineHeight: type.small.lineHeight, color: c.muted, flexShrink: 1 }}>
            {dir.name}
          </Text>
          <Text style={{ ...type.label, fontWeight: "400", ...nums, color: c.muted }}>
            {dirChecked}/{dirEntries.length}
          </Text>
        </HoverPressable>
        {expanded ? (
          <View>
            {dir.files.map((file) => (
              <ChangeFileRow
                key={entryKey(file.value)}
                entry={file.value}
                checked={selected.has(entryKey(file.value))}
                onToggle={() => onToggle(entryKey(file.value))}
                onOpen={() => onOpenDiff(file.value)}
                menu={menuFor(file.value)}
                depth={depth + 1}
              />
            ))}
            {dir.dirs.map((child) => renderDir(child, depth + 1))}
          </View>
        ) : null}
      </View>
    );
  };
  return (
    <View>
      {tree.rootFiles.map((file) => (
        <ChangeFileRow
          key={entryKey(file.value)}
          entry={file.value}
          checked={selected.has(entryKey(file.value))}
          onToggle={() => onToggle(entryKey(file.value))}
          onOpen={() => onOpenDiff(file.value)}
          menu={menuFor(file.value)}
        />
      ))}
      {tree.dirs.map((dir) => renderDir(dir, 0))}
    </View>
  );
}

function ChangeFileRow({
  entry,
  checked,
  onToggle,
  onOpen,
  menu,
  depth = 0,
}: {
  entry: ChangeEntry;
  checked: boolean;
  onToggle: () => void;
  onOpen: () => void;
  menu: MenuItem[];
  depth?: number;
}) {
  const c = useKit();
  const m = useMetrics();
  const color = statusColorOf(entry.status);
  // Where the file sits, and for a rename what it was called; empty for a file at the repository root.
  const dir = dirname(entry.path);
  const where = [dir !== "." ? dir : "", entry.oldPath ? `原 ${entry.oldPath}` : ""].filter(Boolean).join(" · ");
  const name = { ...mono, fontSize: m.phone ? type.body.fontSize : m.mono, lineHeight: type.small.lineHeight, color: c.text } as const;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`文件 ${entry.path}`}
      onPress={onOpen}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginRight: 6,
        marginLeft: 12 + depth * 12,
        ...rowFrame(m),
        ...transition,
        backgroundColor: rowWash(c, hovered),
      })}
    >
      {/* The panel's own box, not the kit's checkbox: this one answers Space. */}
      <TriCheckbox state={checked ? "all" : "none"} label={`${checked ? "取消勾选" : "勾选"} ${entry.path}`} onPress={onToggle} />
      <StatusBadge status={entry.status} letter={statusLetter(entry)} />
      {m.phone ? (
        /* Two lines: the name keeps its width, the folder goes below. */
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={name}>
            {basename(entry.path)}
          </Text>
          {where.length > 0 ? <SubLine>{where}</SubLine> : null}
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flex: 1, minWidth: 0 }}>
          {/* The name keeps its width, short of three fifths of the line: the folder and the earlier
              name of a rename give way first, being read after it. */}
          <Text numberOfLines={1} style={{ ...name, flexShrink: 0, maxWidth: "60%" }}>
            {basename(entry.path)}
          </Text>
          <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flexShrink: 1, minWidth: 0 }}>
            {where}
          </Text>
        </View>
      )}
      {entry.conflict ? <Icon name="TriangleAlert" size={m.icon} color={statusColorOf("UU")} /> : null}
      <MenuButton label={`文件 ${basename(entry.path)} 的操作`} icon="FileDiff" items={menu} />
    </HoverPressable>
  );
}
