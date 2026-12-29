import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { hashStringColor, statusText } from "./colors";
import { MenuButton } from "./ContextMenu";
import { BranchCreateDialog, ConfirmDialog, TagCreateDialog, TextInputDialog, WorktreeAddDialog } from "./dialogs";
import { basename, dirname, formatRelativeTime } from "./format";
import { buildDirTree, collectAllPaths, type FileTree } from "./filetree";
import { WorktreeDetailsDialog } from "./WorktreeDetails";
import { baseText, branchLabel, changesText, rowLabel } from "./worktrees";
import { Button, Icon, IconButton, SearchField, Tag, mono, nums, radius, transition, type, useKit } from "./kit";
import { Drift, HoverPressable, SectionHeader, Tip, TriCheckbox, rowFrame, rowWash, useMetrics } from "./parts";
import type {
  BranchEntry,
  BranchesResult,
  LocalBranchEntry,
  StatusResult,
  TagEntry,
  TagsResult,
  WorktreeEntry,
  WorktreesResult,
} from "../shared/types";

export interface BranchActions {
  onCheckout: (ref: string) => void;
  onMerge: (ref: string) => void;
  onRebaseOnto: (ref: string) => void;
  onCreateBranchFrom: (startPoint: string) => void;
  onRenameBranch: (name: string, newName: string) => void;
  onDeleteBranch: (branch: LocalBranchEntry) => void;
}

export function BranchPane({
  directory,
  status,
  branches,
  tags,
  worktrees,
  scope,
  busy,
  onSelectScope,
  onFetch,
  onPull,
  onPush,
  onRefresh,
  onCreateBranch,
  onDeleteBranch,
  onCreateTag,
  onDeleteTags,
  onAddWorktree,
  onRemoveWorktree,
  onPruneWorktrees,
  refreshKey,
  onSelectCommit,
  actions,
  onOpenChanges,
  repoPicker,
}: {
  directory: string;
  status: StatusResult | null;
  branches: BranchesResult | null;
  tags: TagsResult | null;
  worktrees: WorktreesResult | null;
  scope: string;
  busy: string | null;
  onSelectScope: (ref: string) => void;
  onFetch: () => void;
  onPull: () => void;
  onPush: (setUpstream: boolean) => void;
  onRefresh: () => void;
  onCreateBranch: (name: string, startPoint: string, checkout: boolean) => void;
  onDeleteBranch: (name: string, force: boolean) => void;
  onCreateTag: (name: string, ref: string, message: string) => void;
  /**
   * Deletes the tags by short name — one at a time or the whole selection, on
   * the remote too when asked — and reports which of them are still in the
   * repository; null when the request failed outright.
   */
  onDeleteTags: (names: string[], remote: boolean) => Promise<string[] | null>;
  onAddWorktree: (path: string, newBranch: string, ref: string) => void;
  onRemoveWorktree: (path: string, force: boolean) => void;
  onPruneWorktrees: () => void;
  /** Bumped by the parent whenever the repository may have moved; a worktree's details follow. */
  refreshKey: number;
  /** Opens a commit of a worktree's details below the log. */
  onSelectCommit: (hash: string) => void;
  /** Log-side ⋯ menu actions (merge/rebase/rename/create-from). */
  actions: BranchActions;
  /** Open the working-tree tab from the change-count chip. */
  onOpenChanges: () => void;
  /** Replaces the header's repository title when the workspace offers several repositories. */
  repoPicker?: ReactNode;
}) {
  const [filter, setFilter] = useState("");
  const [localsExpanded, setLocalsExpanded] = useState(true);
  const [remotesExpanded, setRemotesExpanded] = useState(true);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [worktreesExpanded, setWorktreesExpanded] = useState(false);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());

  const [showCreateBranch, setShowCreateBranch] = useState(false);
  const [createBranchFrom, setCreateBranchFrom] = useState<string | null>(null);
  const [showCreateTag, setShowCreateTag] = useState(false);
  const [tagFromCommit, setTagFromCommit] = useState<string | null>(null);
  const [showAddWorktree, setShowAddWorktree] = useState(false);
  const [deleteBranchTarget, setDeleteBranchTarget] = useState<LocalBranchEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<LocalBranchEntry | null>(null);
  const [deleteTagTargets, setDeleteTagTargets] = useState<TagEntry[] | null>(null);
  const [removeWorktreeTarget, setRemoveWorktreeTarget] = useState<WorktreeEntry | null>(null);
  /** The worktree whose commits and changes are open, by path; looked up in the list so it follows a refresh, and closes when it is gone. */
  const [detailsPath, setDetailsPath] = useState<string | null>(null);
  /** Tags ticked for the batch delete, by full ref name. */
  const [checkedTagNames, setCheckedTagNames] = useState<ReadonlySet<string>>(() => new Set());

  // Another repository: the tags ticked for the previous one mean nothing here.
  useEffect(() => {
    setCheckedTagNames(new Set());
  }, [directory]);

  const c = useKit();
  const m = useMetrics();
  const needle = filter.trim().toLowerCase();
  const matches = (name: string) => needle.length === 0 || name.toLowerCase().includes(needle);

  const currentBranch = (branches?.locals ?? []).find((branch) => branch.isCurrent) ?? null;
  const filteredLocals = useMemo(
    () => (branches?.locals ?? []).filter((branch) => matches(branch.shortName)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [branches, filter],
  );
  const filteredRemotes = useMemo(
    () => (branches?.remotes ?? []).filter((branch) => matches(branch.shortName)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [branches, filter],
  );
  const filteredTags = useMemo(
    () => (tags?.tags ?? []).filter((tag) => matches(tag.shortName)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tags, filter],
  );
  const filteredWorktrees = useMemo(
    () => (worktrees?.worktrees ?? []).filter((worktree) => matches(worktreeLabel(worktree))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [worktrees, filter],
  );

  // Ticked tags stay ticked when the filter changes: the batch delete takes them all, visible or not.
  const checkedTags = useMemo(
    () => (tags?.tags ?? []).filter((tag) => checkedTagNames.has(tag.name)),
    [tags, checkedTagNames],
  );
  const checkedVisible = filteredTags.filter((tag) => checkedTagNames.has(tag.name)).length;
  // One tag keeps the single-delete wording; several list what goes.
  const deleteOne = deleteTagTargets?.length === 1 ? deleteTagTargets[0] : undefined;
  const deleteMany = deleteTagTargets && deleteTagTargets.length > 1 ? deleteTagTargets : null;
  // With a remote to delete from, the confirm offers to clean it too.
  const tagRemote = tags?.remote ?? null;

  // Group branches into a collapsed directory tree (IDEA's branch tree).
  const localTree = useMemo(
    () => buildDirTree(filteredLocals.filter((b) => !b.isCurrent).map((b) => ({ path: b.shortName, value: b }))),
    [filteredLocals],
  );
  const remoteTree = useMemo(
    () => buildDirTree(filteredRemotes.map((b) => ({ path: b.shortName, value: b }))),
    [filteredRemotes],
  );

  const dirtyTotal = (status?.staged ?? 0) + (status?.unstaged ?? 0) + (status?.untracked ?? 0);
  const worktreeParent = dirname(status?.root ?? directory);
  const mainWorktree = worktrees?.worktrees.find((worktree) => worktree.isMain) ?? null;
  const details = detailsPath === null ? null : (worktrees?.worktrees.find((worktree) => worktree.path === detailsPath) ?? null);

  const toggleDir = (path: string) => {
    setCollapsedDirs((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const setTagsChecked = (names: readonly string[], checked: boolean) => {
    setCheckedTagNames((current) => {
      const next = new Set(current);
      for (const name of names) {
        if (checked) next.add(name);
        else next.delete(name);
      }
      return next;
    });
  };

  const branchMenu = (branch: LocalBranchEntry) => [
    { key: "checkout", label: `检出 ${branch.shortName}`, icon: "LogIn", disabled: branch.isCurrent, onPress: () => actions.onCheckout(branch.shortName) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "new-from", label: "从此分支新建…", icon: "GitBranch", onPress: () => setCreateBranchFrom(branch.name) },
    { key: "merge", label: `合并 ${branch.shortName} 到当前分支`, icon: "GitMerge", disabled: branch.isCurrent, onPress: () => actions.onMerge(branch.shortName) },
    { key: "rebase", label: `将当前分支变基到 ${branch.shortName}`, icon: "CornerRightUp", disabled: branch.isCurrent, onPress: () => actions.onRebaseOnto(branch.shortName) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "rename", label: "重命名…", icon: "PenLine", disabled: branch.isCurrent, onPress: () => setRenameTarget(branch) },
    { key: "delete", label: `删除 ${branchName(branch)}`, icon: "Trash2", danger: true, disabled: branch.isCurrent, onPress: () => setDeleteBranchTarget(branch) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "pull", label: "更新（拉取）", icon: "Download", disabled: !branch.isCurrent, onPress: onPull },
    { key: "push", label: "推送…", icon: "Upload", disabled: !branch.isCurrent, onPress: () => onPush(false) },
  ];

  const remoteMenu = (branch: BranchEntry) => [
    { key: "new-from", label: `从 ${branch.shortName} 新建分支…`, icon: "GitBranch", onPress: () => setCreateBranchFrom(branch.name) },
    { key: "merge", label: `合并 ${branch.shortName} 到当前分支`, icon: "GitMerge", onPress: () => actions.onMerge(branch.shortName) },
    { key: "rebase", label: `将当前分支变基到 ${branch.shortName}`, icon: "CornerRightUp", onPress: () => actions.onRebaseOnto(branch.shortName) },
  ];

  const actionSize = m.phone ? 34 : 28;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 8, gap: 8 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 28,
            // Above the rows under it: a tip of the action buttons opens downward, over them.
            zIndex: 1,
          }}
        >
          {repoPicker ?? (
            <>
              <Icon name="Folder" size={m.icon} color={c.muted} />
              <Text numberOfLines={1} style={{ ...type.body, fontWeight: "600", color: c.text, flexShrink: 1 }}>
                {basename(status?.root ?? directory)}
              </Text>
            </>
          )}
          <View style={{ flexDirection: "row", marginLeft: "auto" }}>
            {busy === "fetch" ? (
              <View style={{ width: actionSize, height: actionSize, alignItems: "center", justifyContent: "center" }}>
                <ActivityIndicator size="small" color={c.muted} />
              </View>
            ) : (
              <Tip label="获取远端更新">
                <IconButton icon="RefreshCw" label="获取远端更新" size={actionSize} iconSize={m.icon} onPress={onFetch} />
              </Tip>
            )}
            <Tip label="拉取并快进">
              <IconButton icon="Download" label="拉取并快进" size={actionSize} iconSize={m.icon} disabled={busy !== null} onPress={onPull} />
            </Tip>
            {busy === "push" ? (
              <View style={{ width: actionSize, height: actionSize, alignItems: "center", justifyContent: "center" }}>
                <ActivityIndicator size="small" color={c.muted} />
              </View>
            ) : (
              <Tip label="推送当前分支">
                <IconButton icon="Upload" label="推送当前分支" size={actionSize} iconSize={m.icon} disabled={busy !== null} onPress={() => onPush(false)} />
              </Tip>
            )}
            <Tip label="刷新">
              <IconButton icon="RotateCw" label="刷新" size={actionSize} iconSize={m.icon} disabled={busy !== null} onPress={onRefresh} />
            </Tip>
          </View>
        </View>

        {status?.ok ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Icon name="GitBranch" size={m.icon} color={c.accent} />
            <Text numberOfLines={1} style={{ ...type.small, ...mono, color: c.text, flexShrink: 1 }}>
              {status.detached ? `(${(status.head ?? "").slice(0, 8)} 分离头指针)` : status.currentBranch}
            </Text>
            {status.ahead !== null && status.ahead > 0 ? <Drift icon="ArrowUp" count={status.ahead} color={c.successText} /> : null}
            {status.behind !== null && status.behind > 0 ? <Drift icon="ArrowDown" count={status.behind} color={c.accent} /> : null}
            {dirtyTotal > 0 ? (
              <Button size="sm" tone="secondary" label={`${dirtyTotal} 处改动`} onPress={onOpenChanges} />
            ) : null}
          </View>
        ) : null}

        <SearchField size="sm" value={filter} onChange={setFilter} placeholder="筛选分支 / 标签 / worktree…" />
      </View>

      <ScrollView style={{ flex: 1, paddingHorizontal: 4 }} contentContainerStyle={{ paddingBottom: 8 }}>
        {localTree.rootFiles.length + localTree.dirs.length + (currentBranch ? 1 : 0) + remoteTree.rootFiles.length + remoteTree.dirs.length + filteredTags.length + filteredWorktrees.length === 0 ? (
          <View style={{ padding: 12 }}>
            <Text style={{ ...type.body, color: c.muted }}>没有匹配的分支</Text>
          </View>
        ) : null}

        <SectionRow title="本地" count={filteredLocals.length} expanded={localsExpanded} onToggle={() => setLocalsExpanded((v) => !v)}>
          <IconButton icon="Plus" label="新建分支" size={m.phone ? 32 : 24} iconSize={m.icon} disabled={busy !== null} onPress={() => setShowCreateBranch(true)} />
        </SectionRow>
        {localsExpanded ? (
          <>
            {currentBranch && matches(currentBranch.shortName) ? (
              <BranchRow
                branch={currentBranch}
                isScope={scope === currentBranch.name}
                detachedHead={status?.detached === true}
                onSelect={() => onSelectScope(currentBranch.name)}
                menuItems={branchMenu(currentBranch)}
              />
            ) : null}
            <BranchTreeSection
              tree={localTree}
              scope={scope}
              head={status?.head ?? null}
              detached={status?.detached ?? false}
              collapsedDirs={collapsedDirs}
              onToggleDir={toggleDir}
              onSelectScope={onSelectScope}
              menuFor={(branch) => ("isCurrent" in branch ? branchMenu(branch) : remoteMenu(branch))}
            />
          </>
        ) : null}

        <View style={{ height: 8 }} />
        <SectionRow title="远程" count={filteredRemotes.length} expanded={remotesExpanded} onToggle={() => setRemotesExpanded((v) => !v)} />
        {remotesExpanded ? (
          <BranchTreeSection
            tree={remoteTree}
            scope={scope}
            head={null}
            detached={false}
            collapsedDirs={collapsedDirs}
            onToggleDir={toggleDir}
            onSelectScope={onSelectScope}
            menuFor={(branch) => remoteMenu(branch)}
            remote
          />
        ) : null}

        <View style={{ height: 8 }} />
        <SectionRow
          title="标签"
          count={filteredTags.length}
          expanded={tagsExpanded}
          onToggle={() => setTagsExpanded((v) => !v)}
          select={
            filteredTags.length === 0
              ? undefined
              : {
                  state: checkedVisible === 0 ? "none" : checkedVisible === filteredTags.length ? "all" : "some",
                  onPress: () => setTagsChecked(filteredTags.map((tag) => tag.name), checkedVisible < filteredTags.length),
                }
          }
        >
          {checkedTags.length > 0 ? (
            <Text style={{ ...type.label, fontWeight: "400", color: c.muted, marginRight: 2 }}>已选 {checkedTags.length}</Text>
          ) : null}
          <IconButton
            icon="Trash2"
            label={checkedTags.length > 0 ? `删除选中的 ${checkedTags.length} 个标签` : "删除选中的标签"}
            size={m.phone ? 32 : 24}
            iconSize={m.icon}
            disabled={busy !== null || checkedTags.length === 0}
            onPress={() => setDeleteTagTargets(checkedTags)}
          />
          <IconButton
            icon="Plus"
            label="新建标签"
            size={m.phone ? 32 : 24}
            iconSize={m.icon}
            disabled={busy !== null}
            onPress={() => setShowCreateTag(true)}
          />
        </SectionRow>
        {tagsExpanded
          ? filteredTags.map((tag) => (
              <TagRow
                key={tag.name}
                tag={tag}
                isScope={scope === tag.name}
                busy={busy !== null}
                checked={checkedTagNames.has(tag.name)}
                onSelect={() => onSelectScope(tag.name)}
                onToggle={() => setTagsChecked([tag.name], !checkedTagNames.has(tag.name))}
                onCheckout={() => actions.onCheckout(tag.shortName)}
                onDelete={() => setDeleteTagTargets([tag])}
              />
            ))
          : null}

        <View style={{ height: 8 }} />
        <SectionRow title="Worktrees" count={filteredWorktrees.length} expanded={worktreesExpanded} onToggle={() => setWorktreesExpanded((v) => !v)}>
          <IconButton
            icon="Eraser"
            label="清理失效的 worktree 记录"
            size={m.phone ? 32 : 24}
            iconSize={m.icon}
            disabled={busy !== null}
            onPress={onPruneWorktrees}
          />
          <IconButton
            icon="Plus"
            label="添加 Worktree"
            size={m.phone ? 32 : 24}
            iconSize={m.icon}
            disabled={busy !== null}
            onPress={() => setShowAddWorktree(true)}
          />
        </SectionRow>
        {worktreesExpanded
          ? filteredWorktrees.map((worktree) => (
              <WorktreeRow
                key={worktree.path}
                worktree={worktree}
                busy={busy !== null}
                onOpen={() => setDetailsPath(worktree.path)}
                onRemove={worktree.isMain ? undefined : () => setRemoveWorktreeTarget(worktree)}
              />
            ))
          : null}
      </ScrollView>

      <BranchCreateDialog
                open={showCreateBranch || createBranchFrom !== null}
        onOpenChange={(open) => {
          if (!open) {
            setShowCreateBranch(false);
            setCreateBranchFrom(null);
          }
        }}
        defaultStartPoint={createBranchFrom ?? "HEAD"}
        onCreate={(name, startPoint, checkout) => onCreateBranch(name, startPoint, checkout)}
      />
      <TagCreateDialog
                open={showCreateTag || tagFromCommit !== null}
        onOpenChange={(open) => {
          if (!open) {
            setShowCreateTag(false);
            setTagFromCommit(null);
          }
        }}
        defaultRef={tagFromCommit ?? "HEAD"}
        onCreate={(name, ref, message) => onCreateTag(name, ref, message)}
      />
      <TextInputDialog
                open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
        title="重命名分支"
        icon="PenLine"
        label="新分支名"
        initial={renameTarget ? branchName(renameTarget) : ""}
        hint={`当前名：${renameTarget ? branchName(renameTarget) : ""}`}
        confirmLabel="重命名"
        onConfirm={(value) => {
          if (renameTarget) actions.onRenameBranch(renameTarget.shortName, value);
        }}
      />
      <WorktreeAddDialog
                open={showAddWorktree}
        onOpenChange={setShowAddWorktree}
        parentDir={worktreeParent}
        onAdd={(path, newBranch, ref) => onAddWorktree(path, newBranch, ref)}
      />

      <ConfirmDialog
                open={deleteBranchTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteBranchTarget(null);
        }}
        title="删除分支"
        message={`确定删除分支 ${deleteBranchTarget ? branchName(deleteBranchTarget) : ""} 吗？`}
        detail={deleteBranchTarget?.upstream ? `上游：${deleteBranchTarget.upstream}` : undefined}
        mono
        confirmLabel="删除"
        danger
        forceLabel="强制删除未合并提交"
        onConfirm={(force) => {
          if (deleteBranchTarget) onDeleteBranch(deleteBranchTarget.shortName, force);
        }}
      />
      <ConfirmDialog
                open={deleteTagTargets !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTagTargets(null);
        }}
        title={deleteMany ? `删除 ${deleteMany.length} 个标签` : "删除标签"}
        message={
          deleteMany
            ? `确定删除这 ${deleteMany.length} 个标签吗？${tagRemote ? "" : "仅删除本地引用，"}不影响提交。`
            : `确定删除标签 ${deleteOne?.shortName ?? ""} 吗？${tagRemote ? "" : "仅删除本地引用，"}不影响提交。`
        }
        detail={deleteOne ? (deleteOne.annotated ? "附注标签" : "轻量标签") : undefined}
        items={deleteMany?.map((tag) => (tag.annotated ? `${tag.shortName}（附注）` : tag.shortName))}
        mono
        confirmLabel="删除"
        danger
        // A tag deleted only locally comes back with the next fetch while the remote still has it.
        also={
          tagRemote
            ? {
                label: `同时删除远端 ${tagRemote} 上的标签`,
                hint: "不删的话，远端上还在的标签会在下次获取远端更新时被取回来",
                checked: true,
              }
            : undefined
        }
        onConfirm={(_force, alsoRemote) => {
          if (!deleteTagTargets) return;
          const names = deleteTagTargets.map(tagName);
          void onDeleteTags(names, alsoRemote && tagRemote !== null).then((left) => {
            // What git refused stays ticked, so a retry is one press; the rest is unticked.
            setCheckedTagNames(new Set((left ?? names).map((name) => `refs/tags/${name}`)));
          });
        }}
      />
      <ConfirmDialog
                open={removeWorktreeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveWorktreeTarget(null);
        }}
        title="移除 Worktree"
        message={`确定移除 worktree ${removeWorktreeTarget ? basename(removeWorktreeTarget.path) : ""} 吗？目录将从磁盘删除。`}
        detail={removeWorktreeTarget?.path}
        mono
        confirmLabel="移除"
        danger
        forceLabel="强制移除（含未提交改动）"
        onConfirm={(force) => {
          if (removeWorktreeTarget) onRemoveWorktree(removeWorktreeTarget.path, force);
        }}
      />
      <WorktreeDetailsDialog
        worktree={details}
        mainHead={mainWorktree?.head ?? ""}
        repoPath={directory}
        refreshKey={refreshKey}
        onOpenChange={(worktree) => setDetailsPath(worktree?.path ?? null)}
        onSelectCommit={onSelectCommit}
      />
    </View>
  );
}

function worktreeLabel(worktree: WorktreeEntry): string {
  if (worktree.branch) return worktree.branch.replace(/^refs\/heads\//, "");
  return basename(worktree.path);
}

/**
 * The name `git tag -d` takes. `shortName` is git's disambiguated short form,
 * which reads `tags/v1` for a tag sharing a branch's name — a name git refuses
 * to delete by.
 */
function tagName(tag: TagEntry): string {
  return tag.name.replace(/^refs\/tags\//, "");
}

/**
 * The branch's own name wherever one is shown in a menu or a dialog. `shortName`
 * is git's disambiguated short form, which reads `heads/v1` for a branch sharing
 * a tag's name: the server takes it for a checkout, but it is not the branch's name.
 */
function branchName(branch: LocalBranchEntry): string {
  return branch.name.replace(/^refs\/heads\//, "");
}

/** Section header with trailing action buttons (create / prune). */
function SectionRow({
  title,
  count,
  expanded,
  onToggle,
  select,
  children,
}: {
  title: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  /** Select-all box of the section's rows, acting on what the filter shows. */
  select?: { state: "none" | "some" | "all"; onPress: () => void };
  children?: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <SectionHeader
          title={title}
          count={count}
          expanded={expanded}
          onToggle={onToggle}
          leading={select ? <TriCheckbox state={select.state} onPress={select.onPress} /> : undefined}
        />
      </View>
      {children}
    </View>
  );
}

/** The second line under a name: when it last moved, what it tracks. */
function SubLine({ children }: { children: ReactNode }) {
  const c = useKit();
  return (
    <Text numberOfLines={1} style={{ ...type.label, fontWeight: "400", color: c.muted }}>
      {children}
    </Text>
  );
}

function BranchTreeSection({
  tree,
  scope,
  head,
  detached,
  collapsedDirs,
  onToggleDir,
  onSelectScope,
  menuFor,
  remote = false,
}: {
  tree: FileTree<LocalBranchEntry | BranchEntry>;
  scope: string;
  head: string | null;
  detached: boolean;
  collapsedDirs: Set<string>;
  onToggleDir: (path: string) => void;
  onSelectScope: (ref: string) => void;
  menuFor: (branch: LocalBranchEntry | BranchEntry) => { key: string; label: string; onPress: () => void }[];
  remote?: boolean;
}) {
  const c = useKit();
  const m = useMetrics();
  const renderDir = (dir: (typeof tree.dirs)[number], depth: number): ReactNode => {
    const collapsed = collapsedDirs.has(dir.path);
    const all = collectAllPaths({ rootFiles: [], dirs: [dir] });
    return (
      <View key={dir.path}>
        <HoverPressable
          accessibilityRole="button"
          accessibilityLabel={`目录 ${dir.name}`}
          aria-expanded={!collapsed}
          onPress={() => onToggleDir(dir.path)}
          style={({ hovered }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            ...rowFrame(m),
            marginLeft: 8 + depth * 10,
            ...transition,
            backgroundColor: rowWash(c, hovered),
          })}
        >
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={m.icon} color={c.muted} />
          <Icon name="Folder" size={m.icon} color={c.muted} />
          <Text numberOfLines={1} style={{ ...type.body, fontFamily: mono.fontFamily, color: c.text, flexShrink: 1 }}>
            {dir.name}
          </Text>
          <Text style={{ ...type.label, fontWeight: "400", ...nums, color: c.muted }}>{all.length}</Text>
        </HoverPressable>
        {!collapsed ? (
          <View>
            {dir.files.map((file) => {
              const branch = file.value;
              const local = "isCurrent" in branch ? branch : null;
              return (
                <BranchRow
                  key={branch.name}
                  branch={branch as LocalBranchEntry}
                  isScope={scope === branch.name}
                  detachedHead={detached && head !== null && branch.hash === head}
                  remote={!local}
                  depth={depth + 1}
                  onSelect={() => onSelectScope(branch.name)}
                  menuItems={menuFor(branch)}
                />
              );
            })}
            {dir.dirs.map((child) => renderDir(child, depth + 1))}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View>
      {tree.rootFiles.map((file) => {
        const branch = file.value;
        return (
          <BranchRow
            key={branch.name}
            branch={branch as LocalBranchEntry}
            isScope={scope === branch.name}
            detachedHead={detached && head !== null && branch.hash === head}
            remote={!("isCurrent" in branch)}
            onSelect={() => onSelectScope(branch.name)}
            menuItems={menuFor(branch)}
          />
        );
      })}
      {tree.dirs.map((dir) => renderDir(dir, 0))}
    </View>
  );
}

function BranchRow({
  branch,
  isScope,
  detachedHead,
  remote = false,
  depth = 0,
  onSelect,
  menuItems,
}: {
  branch: LocalBranchEntry;
  isScope: boolean;
  detachedHead: boolean;
  remote?: boolean;
  depth?: number;
  onSelect: () => void;
  menuItems: { key: string; label: string; onPress: () => void }[];
}) {
  const c = useKit();
  const m = useMetrics();
  const color = hashStringColor(branch.name);
  const ahead = !remote && !branch.isCurrent ? branch.ahead : null;
  const behind = !remote && !branch.isCurrent ? branch.behind : null;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`分支 ${branch.shortName}`}
      aria-pressed={isScope}
      onPress={onSelect}
      style={({ hovered, pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: Math.max(2, m.padY - 2),
        borderRadius: radius.control,
        marginLeft: 6 + depth * 10,
        ...transition,
        backgroundColor: pressed ? c.press : isScope ? c.selectedWash : hovered ? c.hover : "transparent",
      })}
    >
      <View style={{ width: m.density === "compact" ? 7 : 8, height: m.density === "compact" ? 7 : 8, borderRadius: 4, backgroundColor: color, flexShrink: 0 }} />
      <View style={{ flexDirection: "column", flexShrink: 1, minWidth: 0, gap: 1 }}>
        <Text
          numberOfLines={1}
          style={{
            ...mono,
            fontSize: m.mono,
            lineHeight: type.small.lineHeight,
            color: c.text,
            fontWeight: branch.isCurrent ? "700" : "400",
          }}
        >
          {branch.shortName}
          {detachedHead ? " (HEAD)" : ""}
        </Text>
        <SubLine>
          {formatRelativeTime(branch.date)}
          {branch.isCurrent && branch.upstream ? ` · ${branch.upstream}` : ""}
        </SubLine>
      </View>
      {branch.isCurrent ? (
        <Icon name="Check" size={m.icon} color={c.accent} />
      ) : (
        <>
          {ahead !== null && ahead > 0 ? <Drift icon="ArrowUp" count={ahead} color={c.successText} /> : null}
          {behind !== null && behind > 0 ? <Drift icon="ArrowDown" count={behind} color={c.accent} /> : null}
        </>
      )}
      <MenuButton label={`分支 ${branch.shortName} 的操作`} icon="GitBranch" items={menuItems} />
    </HoverPressable>
  );
}

function TagRow({
  tag,
  isScope,
  busy,
  checked,
  onSelect,
  onToggle,
  onCheckout,
  onDelete,
}: {
  tag: TagEntry;
  isScope: boolean;
  busy: boolean;
  /** Ticked for the batch delete. */
  checked: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onCheckout: () => void;
  onDelete: () => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const color = statusText(hashStringColor(tag.name), c.text, c.light);
  const rowIcon = m.phone ? 32 : 24;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`标签 ${tag.shortName}`}
      aria-pressed={isScope}
      onPress={onSelect}
      style={({ hovered, pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: Math.max(2, m.padY - 2),
        borderRadius: radius.control,
        marginLeft: 6,
        ...transition,
        backgroundColor: pressed ? c.press : isScope ? c.selectedWash : hovered ? c.hover : "transparent",
      })}
    >
      <TriCheckbox state={checked ? "all" : "none"} label={`${checked ? "取消勾选" : "勾选"}标签 ${tag.shortName}`} onPress={onToggle} />
      <Icon name="Tag" size={m.icon} color={color} />
      <View style={{ flexDirection: "column", flexShrink: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ ...mono, fontSize: m.mono, lineHeight: type.small.lineHeight, color: c.text, flexShrink: 1 }}>
            {tag.shortName}
          </Text>
          {tag.annotated ? <Tag label="附注" /> : null}
        </View>
        <SubLine>
          {formatRelativeTime(tag.date)} · {tag.subject}
        </SubLine>
      </View>
      <IconButton icon="LogIn" label={`检出标签 ${tag.shortName}`} size={rowIcon} iconSize={m.icon} disabled={busy} onPress={onCheckout} />
      <IconButton icon="Trash2" label={`删除标签 ${tag.shortName}`} size={rowIcon} iconSize={m.icon} disabled={busy} onPress={onDelete} />
    </HoverPressable>
  );
}

/**
 * One worktree: where it is checked out, how it stands against the main
 * worktree, what it has not committed, and its newest commit — at a glance.
 * The row opens the two lists in full (WorktreeDetailsDialog); the removal
 * button sits outside the row's press, so removing never opens it.
 */
function WorktreeRow({
  worktree,
  busy,
  onOpen,
  onRemove,
}: {
  worktree: WorktreeEntry;
  busy: boolean;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const color = hashStringColor(worktree.branch ?? worktree.path);
  // What there is to know beyond the name: commits the main worktree lacks, and changes not committed.
  const base = baseText(worktree.base);
  const changes = changesText(worktree);
  const name = basename(worktree.path);
  const fact = { ...type.label, fontWeight: "400" } as const;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginLeft: 6 }}>
      <HoverPressable
        accessibilityRole="button"
        accessibilityLabel={rowLabel(worktree)}
        onPress={onOpen}
        style={({ hovered, pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: Math.max(2, m.padY - 2),
          borderRadius: radius.control,
          ...transition,
          backgroundColor: rowWash(c, hovered, pressed),
        })}
      >
        <Icon name="Folder" size={m.icon} color={color} />
        <View style={{ flexDirection: "column", flexShrink: 1, minWidth: 0, gap: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ ...mono, fontSize: m.mono, lineHeight: type.small.lineHeight, color: c.text, flexShrink: 1 }}>
              {name}
            </Text>
            {worktree.isMain ? <Tag label="主" tone="accent" /> : null}
            {worktree.isCurrent ? <Tag label="当前" /> : null}
            {worktree.bare ? <Tag label="bare" /> : null}
            {worktree.prunable ? <Tag label="失效" tone="warning" /> : null}
          </View>
          <SubLine>{branchLabel(worktree)}</SubLine>
          {base || changes ? (
            // Two facts side by side, each kept whole: in a pane too narrow for both (the 248-wide
            // column) each takes a line of its own rather than one of them being cut short.
            <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 1 }}>
              {base ? (
                <Text numberOfLines={1} style={{ ...fact, flexShrink: 1, minWidth: 0, color: c.muted }}>
                  {base}
                </Text>
              ) : null}
              {changes ? (
                // Uncommitted changes are the one thing here that can be lost: they are the one in the warning colour.
                <Text numberOfLines={1} style={{ ...fact, flexShrink: 1, minWidth: 0, color: c.warningText }}>
                  {changes}
                </Text>
              ) : null}
            </View>
          ) : null}
          {worktree.latest ? (
            <SubLine>
              {worktree.latest.subject} · {formatRelativeTime(worktree.latest.date)}
            </SubLine>
          ) : null}
        </View>
      </HoverPressable>
      {onRemove ? (
        <IconButton icon="Trash2" label={`移除 worktree ${name}`} size={m.phone ? 32 : 24} iconSize={m.icon} disabled={busy} onPress={onRemove} />
      ) : null}
    </View>
  );
}
