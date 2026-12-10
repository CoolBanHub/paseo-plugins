import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import {
  Icon,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/react-native";
import { useRpc, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { BranchPane, type BranchActions } from "./BranchPane";
import { CommitList, type CommitActions } from "./CommitList";
import { CommitDetails } from "./CommitDetails";
import { CommitPanel } from "./CommitPanel";
import { RepoPicker } from "./RepoPicker";
import { resolveRepoPath, type RepoDiscovery } from "./repos";
import { BranchCreateDialog, ConfirmDialog, IntegrateDialog, TagCreateDialog } from "./dialogs";
import type { Integration } from "./integrate";
import { isDateKey, localDateKey } from "./format";
import {
  AuthorDropdown,
  BranchScopeDropdown,
  DateRangeDropdown,
  PathDropdown,
} from "./filters";
import { collectAuthors, identityKey } from "./identity";
import { HoverPressable, IconButton, MONO_FONT, TouchContext, useTouchLayout, type PanelTheme } from "./parts";
import {
  gitBranchCreateRpc,
  gitBranchDeleteRpc,
  gitBranchRenameRpc,
  gitBranchesRpc,
  gitCheckoutRpc,
  gitCherryPickRpc,
  gitCommitRpc,
  gitFetchRpc,
  gitLogRpc,
  gitMergeRpc,
  gitPullRpc,
  gitPushRpc,
  gitRebaseRpc,
  gitReposRpc,
  gitResetRpc,
  gitRevertRpc,
  gitSequenceActionRpc,
  gitSequenceStateRpc,
  gitStatusRpc,
  gitTagCreateRpc,
  gitTagDeleteManyRpc,
  gitTagsRpc,
  gitWorktreeAddRpc,
  gitWorktreePruneRpc,
  gitWorktreeRemoveRpc,
  gitWorktreesRpc,
} from "../shared/contracts";
import type {
  ActionResult,
  BranchGap,
  BranchesResult,
  CommitDetail,
  CommitSummary,
  LogResult,
  SequenceState,
  StatusResult,
  TagsResult,
  WorktreesResult,
} from "../shared/types";

const PAGE_SIZE = 300;
const AUTO_REFRESH_MS = 45_000;
/** Below this the branch pane folds into a modal and filters scroll horizontally. */
const NARROW_WIDTH = 640;
/** Below this the commit list also drops the author column. */
const MEDIUM_WIDTH = 860;
/** Below this the working-tree tab stacks files above the message area. */
const STACK_WIDTH = 760;
/** Below this — a phone held upright — rows take two lines and controls grow to finger size. */
const PHONE_WIDTH = 480;
/** Repository picked per workspace folder, so reopening the panel returns to it. */
const pickedRepo = new Map<string, string>();

export function GitPanel({ theme, workspaceId, layout }: PluginWorkspacePanelProps) {
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const toast = useToast();
  const reposRpc = useRpc(gitReposRpc);
  const statusRpc = useRpc(gitStatusRpc);
  const branchesRpc = useRpc(gitBranchesRpc);
  const logRpc = useRpc(gitLogRpc);
  const commitRpc = useRpc(gitCommitRpc);
  const checkoutRpc = useRpc(gitCheckoutRpc);
  const fetchRpc = useRpc(gitFetchRpc);
  const pullRpc = useRpc(gitPullRpc);
  const pushRpc = useRpc(gitPushRpc);
  const tagsRpc = useRpc(gitTagsRpc);
  const tagCreateRpc = useRpc(gitTagCreateRpc);
  const tagDeleteManyRpc = useRpc(gitTagDeleteManyRpc);
  const branchCreateRpc = useRpc(gitBranchCreateRpc);
  const branchDeleteRpc = useRpc(gitBranchDeleteRpc);
  const branchRenameRpc = useRpc(gitBranchRenameRpc);
  const worktreesRpc = useRpc(gitWorktreesRpc);
  const worktreeAddRpc = useRpc(gitWorktreeAddRpc);
  const worktreeRemoveRpc = useRpc(gitWorktreeRemoveRpc);
  const worktreePruneRpc = useRpc(gitWorktreePruneRpc);
  const mergeRpc = useRpc(gitMergeRpc);
  const rebaseRpc = useRpc(gitRebaseRpc);
  const cherryPickRpc = useRpc(gitCherryPickRpc);
  const sequenceStateRpc = useRpc(gitSequenceStateRpc);
  const sequenceActionRpc = useRpc(gitSequenceActionRpc);
  const resetRpc = useRpc(gitResetRpc);
  const revertRpc = useRpc(gitRevertRpc);

  const [mainTab, setMainTab] = useState<"log" | "changes">("log");
  const [panelWidth, setPanelWidth] = useState(0);
  const [panelHeight, setPanelHeight] = useState(0);
  /** Commit-details share of the panel height, drag-resizable on its top edge. */
  const [detailPct, setDetailPct] = useState(42);
  const [status, setStatus] = useState<StatusResult | null>(null);
  const [branches, setBranches] = useState<BranchesResult | null>(null);
  const [tags, setTags] = useState<TagsResult | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreesResult | null>(null);
  const [log, setLog] = useState<LogResult | null>(null);
  const [sequence, setSequence] = useState<SequenceState | null>(null);
  /** What the workspace folder holds; null until the daemon answers. */
  const [repos, setRepos] = useState<RepoDiscovery>(null);
  /** Repository the user picked from the workspace folder, when they picked one. */
  const [picked, setPicked] = useState<string | null>(null);
  const [scope, setScope] = useState<string>("ALL");
  const [search, setSearch] = useState("");
  const [authorFilter, setAuthorFilter] = useState<string>("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [pathFilter, setPathFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [showBranchesModal, setShowBranchesModal] = useState(false);
  const [commitRefreshKey, setCommitRefreshKey] = useState(0);
  /** Branch name while asking whether to push -u origin after an upstream-less push. */
  const [pushSetupBranch, setPushSetupBranch] = useState<string | null>(null);
  /** How the branch and its upstream drifted, while asking how to integrate; pushAfter means a refused push follows. */
  const [integrate, setIntegrate] = useState<{ gap: BranchGap; pushAfter: boolean } | null>(null);
  const [hardResetTarget, setHardResetTarget] = useState<string | null>(null);
  const [branchFromCommit, setBranchFromCommit] = useState<string | null>(null);
  const [tagFromCommit, setTagFromCommit] = useState<string | null>(null);
  const repoPathRef = useRef<string | null>(null);

  /** Ask the daemon what the workspace folder holds: the repository it sits in, or the ones nested in it. */
  const discover = useCallback(async (): Promise<RepoDiscovery> => {
    if (!directory) return "failed";
    try {
      return await reposRpc({ workspacePath: directory });
    } catch {
      // e.g. a daemon still running the previous build: the panel then sticks to the workspace folder.
      return "failed";
    }
  }, [directory, reposRpc]);

  useEffect(() => {
    let cancelled = false;
    setRepos(null);
    setPicked(directory ? (pickedRepo.get(directory) ?? null) : null);
    void discover().then((result) => {
      if (!cancelled) setRepos(result);
    });
    return () => {
      cancelled = true;
    };
  }, [directory, discover]);

  /** Repositories nested in a plain-folder workspace; none for the classic one-repository workspace. */
  const nestedRepos = useMemo(() => (repos && repos !== "failed" && repos.ok ? repos.repos : []), [repos]);
  const reposTruncated = repos && repos !== "failed" && repos.ok ? repos.truncated : false;
  /** The path every RPC targets: the workspace folder, or one of the repositories it holds. */
  const repoPath = useMemo(() => resolveRepoPath(directory, repos, picked), [directory, repos, picked]);

  /** Remember the pick for this workspace folder; the effect below swaps the repository. */
  const switchRepo = useCallback(
    (path: string) => {
      if (!directory || path === repoPathRef.current) return;
      pickedRepo.set(directory, path);
      setPicked(path);
    },
    [directory],
  );

  const refresh = useCallback(
    async (options: { quiet?: boolean } = {}) => {
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      // The panel may have moved to another repository while git was running.
      const moved = () => repoPathRef.current !== repoPath;
      if (!options.quiet) setBusy("refresh");
      try {
        const [nextStatus, nextBranches, nextTags, nextWorktrees, nextSequence] = await Promise.all([
          statusRpc({ repoPath }),
          branchesRpc({ repoPath }),
          tagsRpc({ repoPath }),
          worktreesRpc({ repoPath }),
          sequenceStateRpc({ repoPath }),
        ]);
        if (moved()) return;
        setStatus(nextStatus);
        setBranches(nextBranches);
        setTags(nextTags);
        setWorktrees(nextWorktrees);
        setSequence(nextSequence.ok ? nextSequence : null);
        if (nextStatus.ok) {
          const nextLog = await logRpc({ repoPath, ref: scope, limit: PAGE_SIZE, skip: 0, path: pathFilter });
          if (moved()) return;
          if (!nextLog.ok && scope !== "ALL") {
            // The scoped branch or tag is gone — deleted in the panel or elsewhere since. Show every
            // branch again rather than an empty history under a filter that no longer resolves.
            setScope("ALL"); // the scope effect loads the history that goes with it
            return;
          }
          setLog(nextLog);
          setCommitRefreshKey((key) => key + 1);
        }
        if (!options.quiet && (!nextStatus.ok || !nextBranches.ok)) {
          const message = nextStatus.error ?? nextBranches.error ?? "读取仓库状态失败";
          if (/not a git repository/i.test(message)) {
            // stay quiet in the header; the empty state explains it
          } else {
            toast.error(message.split("\n")[0] ?? message);
          }
        }
      } catch (err) {
        if (!options.quiet && !moved()) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!options.quiet && !moved()) setBusy(null);
      }
    },
    [branchesRpc, logRpc, pathFilter, scope, sequenceStateRpc, statusRpc, tagsRpc, toast, worktreesRpc],
  );

  /** A manual refresh also re-reads the workspace folder, so repositories cloned in or removed since show up. */
  const reload = useCallback(async () => {
    const next = await discover();
    // A failed re-read must not undo what the panel already knows.
    if (next && next !== "failed" && next.ok) setRepos(next);
    void refresh();
  }, [discover, refresh]);

  useEffect(() => {
    const previous = repoPathRef.current;
    repoPathRef.current = repoPath;
    const clear = () => {
      setStatus(null);
      setBranches(null);
      setTags(null);
      setWorktrees(null);
      setLog(null);
      setSequence(null);
    };
    if (repoPath) {
      if (previous && previous !== repoPath) {
        // Another repository: what was shown, and the filters naming its branches and paths, belong to the previous one.
        clear();
        setSelectedHash(null);
        setDetail(null);
        setScope("ALL");
        setAuthorFilter("");
        setPathFilter("");
      }
      void refresh();
    } else {
      clear();
    }
    // scope intentionally excluded: changing scope reloads below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath]);

  useEffect(() => {
    const repoPath = repoPathRef.current;
    if (!repoPath || status?.ok !== true) return;
    // The panel may have moved to another repository while git was running.
    const moved = () => repoPathRef.current !== repoPath;
    setBusy("refresh");
    logRpc({ repoPath, ref: scope, limit: PAGE_SIZE, skip: 0, path: pathFilter })
      .then((next) => {
        if (!moved()) setLog(next);
      })
      .catch((err: unknown) => {
        if (!moved()) toast.error(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!moved()) setBusy(null);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, pathFilter]);

  const notARepo = status !== null && !status.ok && /not a git repository/i.test(status.error ?? "");

  useEffect(() => {
    if (!directory || notARepo) return;
    const timer = setInterval(() => {
      void refresh({ quiet: true });
    }, AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [directory, notARepo, refresh]);

  useEffect(() => {
    if (!selectedHash) {
      setDetail(null);
      return;
    }
    const repoPath = repoPathRef.current;
    if (!repoPath) return;
    let cancelled = false;
    setDetailLoading(true);
    commitRpc({ repoPath, hash: selectedHash })
      .then((result) => {
        if (!cancelled) {
          setDetail(result.ok ? result : null);
          if (!result.ok && result.error) toast.error(result.error.split("\n")[0] ?? result.error);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [commitRpc, selectedHash, toast]);

  const afterMutation = useCallback(() => {
    setSelectedHash(null);
    setDetail(null);
    void refresh();
  }, [refresh]);

  const onCheckout = useCallback(
    async (ref: string) => {
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      setBusy("checkout");
      try {
        const result = await checkoutRpc({ repoPath, ref });
        if (result.ok) {
          setShowBranchesModal(false);
          toast.show(result.message ?? `已切换到 ${ref}`, { variant: "success" });
          afterMutation();
        } else {
          toast.error(result.error ?? "检出失败");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [afterMutation, checkoutRpc, toast],
  );

  const onFetch = useCallback(async () => {
    const repoPath = repoPathRef.current;
    if (!repoPath) return;
    setBusy("fetch");
    try {
      const result = await fetchRpc({ repoPath });
      if (result.ok) {
        toast.show(result.message ?? "已获取远端更新", { variant: "success" });
        afterMutation();
      } else {
        toast.error(result.error ?? "获取失败");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [afterMutation, fetchRpc, toast]);

  const onPull = useCallback(async () => {
    const repoPath = repoPathRef.current;
    if (!repoPath) return;
    setBusy("pull");
    try {
      const result = await pullRpc({ repoPath });
      if (!result.ok && result.diverged) {
        setIntegrate({ gap: result.diverged, pushAfter: false });
        void refresh({ quiet: true }); // the pull fetched before it refused
      } else if (result.conflicts) {
        // The branch moved, but restoring the autostashed changes conflicted: the changes tab takes over.
        toast.show(result.message ?? "拉取遇到冲突，请先解决", { variant: "warning" });
        afterMutation();
      } else if (result.ok) {
        toast.show(result.message ?? "拉取完成", { variant: "success" });
        afterMutation();
      } else {
        toast.error(result.error ?? "拉取失败");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [afterMutation, pullRpc, refresh, toast]);

  /** Push and report; a refused push opens the integrate dialog instead. */
  const pushNow = useCallback(
    async (setUpstream: boolean) => {
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      try {
        const result = await pushRpc({ repoPath, setUpstream });
        if (result.ok) {
          setPushSetupBranch(null);
          toast.show(result.message ?? "推送完成", { variant: "success" });
          afterMutation();
        } else if (result.needsUpstream) {
          setPushSetupBranch(status?.currentBranch ?? "");
        } else if (result.rejected) {
          setIntegrate({ gap: result.rejected, pushAfter: true });
          void refresh({ quiet: true }); // the daemon fetched to measure the gap
        } else {
          toast.error(result.error ?? "推送失败");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [afterMutation, pushRpc, refresh, status, toast],
  );

  const onPush = useCallback(
    async (setUpstream: boolean) => {
      setBusy("push");
      try {
        await pushNow(setUpstream);
      } finally {
        setBusy(null);
      }
    },
    [pushNow],
  );

  /** Close the drift with a rebase or a merge, then push if a refused push was waiting for it. */
  const onIntegrate = useCallback(
    async (strategy: Integration) => {
      const pushAfter = integrate?.pushAfter ?? false;
      setIntegrate(null);
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      setBusy(pushAfter ? "push" : "pull");
      try {
        const pulled = await pullRpc({ repoPath, strategy });
        if (!pulled.ok) {
          toast.error(pulled.error ?? "拉取失败");
        } else if (pulled.conflicts) {
          // Stopped for the user: the banner / changes tab takes over, and nothing may follow the pull.
          toast.show(pulled.message ?? "遇到冲突，请解决后继续", { variant: "warning" });
          afterMutation();
        } else if (pushAfter) {
          await pushNow(false);
        } else {
          toast.show(pulled.message ?? "拉取完成", { variant: "success" });
          afterMutation();
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [afterMutation, integrate, pullRpc, pushNow, toast],
  );

  /** Shared toast/refresh plumbing for the write actions (branch/tag/worktree/history). */
  const runAction = useCallback(
    async (busyKey: string, fallbackError: string, invoke: () => Promise<ActionResult>) => {
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      setBusy(busyKey);
      try {
        const result = await invoke();
        if (result.ok) {
          if (result.message) toast.show(result.message, { variant: "success" });
          afterMutation();
        } else {
          toast.error(result.error ?? fallbackError);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [afterMutation, toast],
  );

  const onCreateBranch = useCallback(
    (name: string, startPoint: string, checkout: boolean) => {
      void runAction("branch-create", "创建分支失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return branchCreateRpc({ repoPath, name, startPoint, checkout });
      });
    },
    [branchCreateRpc, runAction],
  );

  const onDeleteBranch = useCallback(
    (name: string, force: boolean) => {
      void runAction("branch-delete", "删除分支失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return branchDeleteRpc({ repoPath, name, force });
      });
    },
    [branchDeleteRpc, runAction],
  );

  const onCreateTag = useCallback(
    (name: string, ref: string, message: string) => {
      void runAction("tag-create", "创建标签失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return tagCreateRpc({ repoPath, name, ref, message });
      });
    },
    [runAction, tagCreateRpc],
  );

  /**
   * Deletes one tag or the whole selection, on the remote too when asked, and
   * reports which of them are still in the repository: git's refusals leave
   * those in place, so the outcome is not a plain success. Null when the
   * request failed outright.
   */
  const onDeleteTags = useCallback(
    async (names: string[], remote: boolean): Promise<string[] | null> => {
      const repoPath = repoPathRef.current;
      if (!repoPath || names.length === 0) return null;
      setBusy("tag-delete");
      try {
        const result = await tagDeleteManyRpc({ repoPath, names, remote });
        if (result.ok) {
          // The tags git would not delete are still listed; the message names them. What the
          // remote kept is a warning too: those come back with the next fetch.
          const stranded = result.remote !== null && (result.remote.remaining.length > 0 || result.remote.error !== null);
          toast.show(result.message ?? "已删除标签", {
            variant: result.remaining.length > 0 || stranded ? "warning" : "success",
          });
          afterMutation();
          return result.remaining;
        }
        toast.error(result.error ?? "删除标签失败");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
      return null;
    },
    [afterMutation, tagDeleteManyRpc, toast],
  );

  const onAddWorktree = useCallback(
    (path: string, newBranch: string, ref: string) => {
      void runAction("worktree-add", "添加 worktree 失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return worktreeAddRpc({ repoPath, path, newBranch, ref });
      });
    },
    [runAction, worktreeAddRpc],
  );

  const onRemoveWorktree = useCallback(
    (path: string, force: boolean) => {
      void runAction("worktree-remove", "移除 worktree 失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return worktreeRemoveRpc({ repoPath, path, force });
      });
    },
    [runAction, worktreeRemoveRpc],
  );

  const onPruneWorktrees = useCallback(() => {
    void runAction("worktree-prune", "清理失败", async () => {
      const repoPath = repoPathRef.current;
      if (!repoPath) throw new Error("工作区不可用");
      return worktreePruneRpc({ repoPath });
    });
  }, [runAction, worktreePruneRpc]);

  const onLoadMore = useCallback(async () => {
    const repoPath = repoPathRef.current;
    if (!repoPath || !log?.ok || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await logRpc({
        repoPath,
        ref: scope,
        limit: PAGE_SIZE,
        skip: log.commits.length,
        path: pathFilter,
      });
      // The panel may have moved to another repository while git was running.
      if (repoPathRef.current !== repoPath) return;
      if (next.ok) {
        setLog({ ...next, commits: [...log.commits, ...next.commits] });
      } else if (next.error) {
        toast.error(next.error.split("\n")[0] ?? next.error);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, log, logRpc, pathFilter, scope, toast]);

  const branchActions: BranchActions = useMemo(
    () => ({
      onCheckout,
      onMerge: (ref) => {
        void runAction("merge", "合并失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return mergeRpc({ repoPath, ref, noFf: false });
        });
      },
      onRebaseOnto: (ref) => {
        void runAction("rebase", "变基失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return rebaseRpc({ repoPath, ref });
        });
      },
      onCreateBranchFrom: () => undefined, // handled inside BranchPane via its own dialog state
      onRenameBranch: (name, newName) => {
        void runAction("branch-rename", "重命名失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return branchRenameRpc({ repoPath, name, newName });
        });
      },
      onDeleteBranch: (branch) => onDeleteBranch(branch.shortName, false),
    }),
    [branchRenameRpc, mergeRpc, onCheckout, onDeleteBranch, rebaseRpc, runAction],
  );

  const commitActions: CommitActions = useMemo(
    () => ({
      onCherryPick: (hash) => {
        void runAction("cherry-pick", "拣选失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return cherryPickRpc({ repoPath, hashes: [hash] });
        });
      },
      onCheckoutCommit: (hash) => onCheckout(hash),
      onReset: (hash, mode) => {
        if (mode === "hard") {
          setHardResetTarget(hash);
          return;
        }
        void runAction(`reset-${mode}`, "重置失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return resetRpc({ repoPath, hash, mode });
        });
      },
      onRevert: (hash) => {
        void runAction("revert", "还原失败", async () => {
          const repoPath = repoPathRef.current;
          if (!repoPath) throw new Error("工作区不可用");
          return revertRpc({ repoPath, hash });
        });
      },
      onCreateBranchHere: (hash) => setBranchFromCommit(hash),
      onCreateTagHere: (hash) => setTagFromCommit(hash),
    }),
    [cherryPickRpc, onCheckout, resetRpc, revertRpc, runAction],
  );

  const onSequenceAction = useCallback(
    (action: "continue" | "skip" | "abort") => {
      const kind = sequence?.kind;
      if (!kind || kind === "none") return;
      void runAction(`seq-${action}`, "操作失败", async () => {
        const repoPath = repoPathRef.current;
        if (!repoPath) throw new Error("工作区不可用");
        return sequenceActionRpc({ repoPath, sequence: kind, action });
      });
    },
    [runAction, sequence, sequenceActionRpc],
  );

  const visibleCommits = useMemo(() => {
    const commits = log?.ok ? log.commits : [];
    const needle = search.trim().toLowerCase();
    const from = dateFrom.trim();
    const to = dateTo.trim();
    return commits.filter((commit) => {
      if (authorFilter.length > 0 && identityKey(commit.authorName, commit.authorEmail) !== authorFilter) return false;
      if (from.length > 0 || to.length > 0) {
        const key = localDateKey(commit.authorDate);
        if (key.length === 0) return false;
        if (from.length > 0 && isDateKey(from) && key < from) return false;
        if (to.length > 0 && isDateKey(to) && key > to) return false;
      }
      if (needle.length === 0) return true;
      return (
        commit.subject.toLowerCase().includes(needle) ||
        commit.authorName.toLowerCase().includes(needle) ||
        commit.authorEmail.toLowerCase().includes(needle) ||
        commit.committerName.toLowerCase().includes(needle) ||
        commit.committerEmail.toLowerCase().includes(needle) ||
        commit.hash.toLowerCase().startsWith(needle) ||
        commit.shortHash.toLowerCase().startsWith(needle)
      );
    });
  }, [authorFilter, dateFrom, dateTo, log, search]);

  const authors = useMemo(() => collectAuthors(log?.ok ? log.commits : []), [log]);
  /** Identity key → label, so rows disambiguate the same way the filter options do. */
  const authorLabels = useMemo(() => new Map(authors.map((author) => [author.key, author.label])), [authors]);

  const loading = status === null && directory !== null;
  const dirtyCount = status?.ok ? status.staged + status.unstaged + status.untracked : 0;
  const sequenceActive = sequence?.ok === true && sequence.kind !== "none" ? sequence : null;
  const narrow = panelWidth > 0 && panelWidth < NARROW_WIDTH;
  const widthMode: "full" | "medium" | "narrow" =
    panelWidth === 0 || panelWidth >= MEDIUM_WIDTH ? "full" : panelWidth >= NARROW_WIDTH ? "medium" : "narrow";
  const branchesInModal = layout.compact || narrow;
  // Until the panel is measured, the host's own idea of a compact layout decides.
  const phone = panelWidth > 0 ? panelWidth < PHONE_WIDTH : layout.compact;

  /** Opens the branch pane where it lives in a modal, labelled with where the branch stands. */
  const branchButton = branchesInModal ? (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel="查看分支"
      onPress={() => setShowBranchesModal(true)}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: phone ? 6 : 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: hovered ? theme.colors.surface1 : "transparent",
        // Beside the search on a phone the button yields to long branch names first.
        alignSelf: phone ? "stretch" : undefined,
        maxWidth: phone ? 180 : undefined,
        flexShrink: phone ? 1 : undefined,
        minWidth: 0,
      })}
    >
      <Icon name="GitBranch" size={12} color={theme.colors.accent} />
      <Text
        numberOfLines={1}
        style={{ color: theme.colors.foreground, fontSize: phone ? 11.5 : 11, fontFamily: MONO_FONT, flexShrink: 1 }}
      >
        {status?.currentBranch ?? (status?.detached ? "分离头指针" : "…")}
      </Text>
      {status?.ok && status.ahead !== null && status.ahead > 0 ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 10, fontFamily: MONO_FONT }}>↑{status.ahead}</Text>
      ) : null}
      {status?.ok && status.behind !== null && status.behind > 0 ? (
        <Text style={{ color: theme.colors.accent, fontSize: 10, fontFamily: MONO_FONT }}>↓{status.behind}</Text>
      ) : null}
    </HoverPressable>
  ) : null;

  /** Narrow layouts keep the switcher in the tab bar; while a sequence banner fills that row it moves into the branch pane's header. */
  const pickerInTabBar = branchesInModal && !sequenceActive;
  const repoPicker = nestedRepos.length > 0 && repoPath ? (
    <RepoPicker
      theme={theme}
      repos={nestedRepos}
      truncated={reposTruncated}
      value={repoPath}
      onChange={switchRepo}
      pill={pickerInTabBar}
    />
  ) : null;
  /** The daemon looked for nested repositories and found none, which the empty state can say. */
  const nothingNested = repos !== null && repos !== "failed" && repos.ok && repos.repos.length === 0;

  const branchPane = directory ? (
    <BranchPane
      theme={theme}
      directory={repoPath ?? directory}
      status={status}
      branches={branches}
      tags={tags}
      worktrees={worktrees}
      scope={scope}
      busy={busy}
      onSelectScope={(ref) => {
        setScope((current) => (current === ref ? "ALL" : ref));
        setShowBranchesModal(false);
      }}
      onFetch={onFetch}
      onPull={onPull}
      onPush={onPush}
      onRefresh={() => void reload()}
      onCreateBranch={onCreateBranch}
      onDeleteBranch={onDeleteBranch}
      onCreateTag={onCreateTag}
      onDeleteTags={onDeleteTags}
      onAddWorktree={onAddWorktree}
      onRemoveWorktree={onRemoveWorktree}
      onPruneWorktrees={onPruneWorktrees}
      actions={branchActions}
      onOpenChanges={() => setMainTab("changes")}
      repoPicker={pickerInTabBar ? null : repoPicker}
    />
  ) : null;

  return (
    <PanelFrame
      theme={theme}
      touch={phone}
      onLayout={(width, height) => {
        setPanelWidth(width);
        setPanelHeight(height);
      }}
    >
      {/* Top tabs: log / working tree */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          paddingHorizontal: 6,
          minHeight: phone ? 42 : 30,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <MainTab theme={theme} label="日志" icon="History" active={mainTab === "log"} onPress={() => setMainTab("log")} />
        <MainTab
          theme={theme}
          label="改动"
          icon="FileDiff"
          badge={dirtyCount > 0 ? dirtyCount : undefined}
          active={mainTab === "changes"}
          onPress={() => setMainTab("changes")}
        />
        {sequenceActive ? (
          <SequenceBanner theme={theme} sequence={sequenceActive} busy={busy !== null} onAction={onSequenceAction} />
        ) : null}
        {pickerInTabBar && repoPicker ? (
          <View style={{ marginLeft: "auto", flexShrink: 0 }}>{repoPicker}</View>
        ) : null}
        <View style={{ marginLeft: "auto", minWidth: 20, alignItems: "center", paddingRight: 4 }}>
          {busy !== null && !sequenceActive ? (
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          ) : null}
        </View>
      </View>

      <View style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
        {branchesInModal ? (
          <Modal open={showBranchesModal} onOpenChange={setShowBranchesModal} title="分支" icon={<Icon name="GitBranch" size={16} color={theme.colors.accent} />}>
            <Modal.Content scrollable={false} style={{ flex: 1 }}>
              {branchPane}
            </Modal.Content>
          </Modal>
        ) : (
          <View style={{ width: 248, borderRightWidth: 1, borderRightColor: theme.colors.border }}>{branchPane}</View>
        )}

        <View style={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
          {notARepo ? (
            <EmptyState theme={theme} directory={directory ?? ""} nothingNested={nothingNested} />
          ) : mainTab === "changes" ? (
            <CommitPanel
              theme={theme}
              repoPath={repoPath}
              compact={layout.compact || (panelWidth > 0 && panelWidth < STACK_WIDTH)}
              refreshKey={commitRefreshKey}
              sequenceKind={sequenceActive?.kind ?? "none"}
              onMutated={() => void refresh({ quiet: true })}
              onCommitAndPush={() => void onPush(false)}
            />
          ) : (
            <>
              {phone ? (
                /* Phone: where the branch stands and the search stay in view, and the
                   filters scroll on a row of their own. */
                <View
                  style={{
                    flexDirection: "column",
                    gap: 7,
                    paddingHorizontal: 8,
                    paddingVertical: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "stretch", gap: 6 }}>
                    {branchButton}
                    <View
                      style={{
                        flex: 1,
                        minWidth: 0,
                        flexDirection: "row",
                        alignItems: "center",
                        paddingLeft: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface1,
                      }}
                    >
                      <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                      <TextInput
                        value={search}
                        onChangeText={setSearch}
                        placeholder="搜索提交 / 作者 / 哈希…"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={{ color: theme.colors.foreground, fontSize: 13, flex: 1, minWidth: 0, paddingVertical: 8 }}
                      />
                      {search.length > 0 ? (
                        <IconButton icon="X" size={13} label="清除搜索" theme={theme} onPress={() => setSearch("")} />
                      ) : null}
                    </View>
                  </View>

                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ flexDirection: "row", alignItems: "center", columnGap: 6 }}
                  >
                    <BranchScopeDropdown
                      theme={theme}
                      branches={branches}
                      tags={tags}
                      status={status}
                      scope={scope}
                      onChange={(ref) => setScope(ref)}
                    />

                    <AuthorDropdown
                      theme={theme}
                      authors={authors.slice(0, 12)}
                      value={authorFilter}
                      onChange={(value) => setAuthorFilter(value === authorFilter ? "" : value)}
                    />

                    <DateRangeDropdown theme={theme} from={dateFrom} to={dateTo} onFrom={setDateFrom} onTo={setDateTo} />

                    <PathDropdown theme={theme} repoPath={repoPath} value={pathFilter} onChange={setPathFilter} />
                  </ScrollView>
                </View>

              ) : (
                /* Toolbar — filters sit inline, like IDEA's Git Log filter bar. Narrow panels
                   keep them on one horizontally scrollable row instead of wrapping into a
                   second line. */
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderBottomWidth: 1,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={{ flex: 1, minWidth: 0 }}
                    contentContainerStyle={{
                      flexDirection: "row",
                      alignItems: "center",
                      columnGap: 6,
                      flexGrow: 1,
                    }}
                  >
                    {branchButton}

                    <BranchScopeDropdown
                      theme={theme}
                      branches={branches}
                      tags={tags}
                      status={status}
                      scope={scope}
                      onChange={(ref) => setScope(ref)}
                    />

                    <AuthorDropdown
                      theme={theme}
                      authors={authors.slice(0, 12)}
                      value={authorFilter}
                      onChange={(value) => setAuthorFilter(value === authorFilter ? "" : value)}
                    />

                    <DateRangeDropdown theme={theme} from={dateFrom} to={dateTo} onFrom={setDateFrom} onTo={setDateTo} />

                    <PathDropdown theme={theme} repoPath={repoPath} value={pathFilter} onChange={setPathFilter} />

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        borderRadius: 6,
                        paddingHorizontal: 6,
                        paddingVertical: 4,
                        backgroundColor: theme.colors.surface1,
                        minWidth: 130,
                        maxWidth: 230,
                      }}
                    >
                      <Icon name="Search" size={11} color={theme.colors.foregroundMuted} />
                      <TextInput
                        value={search}
                        onChangeText={setSearch}
                        placeholder="搜索提交 / 作者 / 哈希…"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 11,
                          paddingVertical: 1,
                          width: narrow ? 110 : undefined,
                          minWidth: 0,
                        }}
                      />
                    </View>
                  </ScrollView>

                  <View style={{ minWidth: 20, alignItems: "center", marginLeft: 4 }}>
                    {busy !== null ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : null}
                  </View>
                </View>

              )}

              {/* Main area */}
              <View style={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
                <ScrollView
                  style={{ flex: 1 }}
                  contentContainerStyle={narrow ? undefined : { minWidth: 560 }}
                >
                  <CommitList
                    theme={theme}
                    commits={visibleCommits}
                    selectedHash={selectedHash}
                    onSelect={setSelectedHash}
                    loading={loading}
                    loadingMore={loadingMore}
                    hasMore={log?.ok ? log.hasMore : false}
                    onLoadMore={onLoadMore}
                    totalCount={log?.ok ? log.commits.length : 0}
                    actions={commitActions}
                    authorLabels={authorLabels}
                    widthMode={widthMode}
                    phone={phone}
                  />
                </ScrollView>
                {selectedHash ? (
                  <CommitDetails
                    theme={theme}
                    detail={detail}
                    loading={detailLoading}
                    onClose={() => setSelectedHash(null)}
                    repoPath={repoPath}
                    heightPct={detailPct}
                    panelHeight={panelHeight}
                    onHeightPct={setDetailPct}
                  />
                ) : null}
              </View>
            </>
          )}
        </View>
      </View>

      <ConfirmDialog
        theme={theme}
        open={pushSetupBranch !== null}
        onOpenChange={(open) => {
          if (!open) setPushSetupBranch(null);
        }}
        title="建立上游并推送"
        message={`分支 ${pushSetupBranch || ""} 没有上游分支，是否推送到 origin 并建立跟踪？`}
        detail={`git push -u origin ${pushSetupBranch || ""}`}
        mono
        confirmLabel="推送"
        onConfirm={() => void onPush(true)}
      />

      <IntegrateDialog
        theme={theme}
        open={integrate !== null}
        onOpenChange={(open) => {
          if (!open) setIntegrate(null);
        }}
        gap={integrate?.gap ?? null}
        pushAfter={integrate?.pushAfter ?? false}
        onIntegrate={(strategy) => void onIntegrate(strategy)}
      />

      <ConfirmDialog
        theme={theme}
        open={hardResetTarget !== null}
        onOpenChange={(open) => {
          if (!open) setHardResetTarget(null);
        }}
        title="硬重置"
        message={`确定硬重置到 ${hardResetTarget?.slice(0, 8) ?? ""} 吗？该提交之后的所有提交将从当前分支消失，未提交改动也将丢弃。`}
        detail={hardResetTarget ?? ""}
        mono
        confirmLabel="硬重置"
        danger
        onConfirm={() => {
          const target = hardResetTarget;
          setHardResetTarget(null);
          if (target) {
            void runAction("reset-hard", "重置失败", async () => {
              const repoPath = repoPathRef.current;
              if (!repoPath) throw new Error("工作区不可用");
              return resetRpc({ repoPath, hash: target, mode: "hard" });
            });
          }
        }}
      />

      <BranchCreateDialog
        theme={theme}
        open={branchFromCommit !== null}
        onOpenChange={(open) => {
          if (!open) setBranchFromCommit(null);
        }}
        defaultStartPoint={branchFromCommit ?? "HEAD"}
        onCreate={(name, startPoint, checkout) => onCreateBranch(name, startPoint, checkout)}
      />

      <TagCreateDialog
        theme={theme}
        open={tagFromCommit !== null}
        onOpenChange={(open) => {
          if (!open) setTagFromCommit(null);
        }}
        defaultRef={tagFromCommit ?? "HEAD"}
        onCreate={(name, ref, message) => onCreateTag(name, ref, message)}
      />
    </PanelFrame>
  );
}

/**
 * Root of the panel: it measures itself — the layout follows from its width —
 * and tells everything below whether it is laid out for touch.
 */
function PanelFrame({
  theme,
  touch,
  onLayout,
  children,
}: {
  theme: PanelTheme;
  touch: boolean;
  onLayout: (width: number, height: number) => void;
  children: ReactNode;
}) {
  return (
    <TouchContext.Provider value={touch}>
      <View
        style={{ flex: 1, backgroundColor: theme.colors.surface0, minWidth: 0 }}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          onLayout(width, height);
        }}
      >
        {children}
      </View>
    </TouchContext.Provider>
  );
}

function MainTab({
  theme,
  label,
  icon,
  badge,
  active,
  onPress,
}: {
  theme: PanelTheme;
  label: string;
  icon: string;
  badge?: number;
  active: boolean;
  onPress: () => void;
}) {
  const touch = useTouchLayout();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: touch ? 7 : 4,
        borderRadius: 6,
        backgroundColor: active ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
      })}
    >
      <Icon name={icon} size={12} color={active ? theme.colors.foreground : theme.colors.foregroundMuted} />
      <Text style={{ color: active ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11, fontWeight: active ? "600" : "400" }}>
        {label}
      </Text>
      {typeof badge === "number" ? (
        <View
          style={{
            backgroundColor: theme.colors.accent,
            borderRadius: 7,
            minWidth: 14,
            paddingHorizontal: 3,
            height: 14,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 8.5, fontWeight: "700" }}>
            {badge > 99 ? "99+" : badge}
          </Text>
        </View>
      ) : null}
    </HoverPressable>
  );
}

function SequenceBanner({
  theme,
  sequence,
  busy,
  onAction,
}: {
  theme: PanelTheme;
  sequence: SequenceState;
  busy: boolean;
  onAction: (action: "continue" | "skip" | "abort") => void;
}) {
  const labels: Record<string, string> = {
    merge: "正在合并",
    rebase: "正在变基",
    cherryPick: "正在拣选",
    revert: "正在还原",
  };
  const kinds: Record<string, "merge" | "rebase" | "cherryPick" | "revert"> = {
    merge: "merge",
    rebase: "rebase",
    cherryPick: "cherryPick",
    revert: "revert",
  };
  const kind = kinds[sequence.kind] ?? "merge";
  let text = labels[sequence.kind] ?? "操作进行中";
  if (sequence.branch) text += ` ${sequence.branch}`;
  if (sequence.kind === "rebase" && sequence.step !== null && sequence.total !== null) {
    text += `（${sequence.step}/${sequence.total}）`;
  }
  if (sequence.conflicts.length > 0) text += ` · ${sequence.conflicts.length} 个未解决冲突`;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        marginLeft: 8,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        backgroundColor: mixAccent(theme),
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        maxWidth: 380,
        flexShrink: 1,
      }}
    >
      <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 10.5, flexShrink: 1 }}>
        {text}
      </Text>
      <BannerButton theme={theme} label="继续" icon="Play" color={theme.colors.statusSuccess} disabled={busy} onPress={() => onAction("continue")} />
      {kind !== "merge" ? (
        <BannerButton theme={theme} label="跳过" icon="SkipForward" color={theme.colors.statusWarning} disabled={busy} onPress={() => onAction("skip")} />
      ) : null}
      <BannerButton theme={theme} label="中止" icon="Square" color={theme.colors.statusDanger} disabled={busy} onPress={() => onAction("abort")} />
    </View>
  );
}

function mixAccent(theme: PanelTheme): string {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  const a = theme.colors.statusWarning.replace("#", "");
  const s = theme.colors.surface0.replace("#", "");
  const mix = (i: number) => Math.round(Number.parseInt(a.slice(i, i + 2), 16) * 0.12 + Number.parseInt(s.slice(i, i + 2), 16) * 0.88);
  return `#${hex(mix(0))}${hex(mix(2))}${hex(mix(4))}`;
}

function BannerButton({
  theme,
  label,
  icon,
  color,
  disabled,
  onPress,
}: {
  theme: PanelTheme;
  label: string;
  icon: string;
  color: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        opacity: disabled ? 0.5 : hovered ? 0.85 : 1,
        borderWidth: 1,
        borderColor: color,
      })}
    >
      <Icon name={icon} size={10} color={color} />
      <Text style={{ color, fontSize: 10, fontWeight: "600" }}>{label}</Text>
    </HoverPressable>
  );
}

function EmptyState({ theme, directory, nothingNested }: { theme: PanelTheme; directory: string; nothingNested: boolean }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
      <Icon name="Folder" size={22} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
        当前工作区不是 Git 仓库
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: MONO_FONT }}>
        {directory}
      </Text>
      {nothingNested ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, paddingHorizontal: 24, textAlign: "center" }}>
          两层内的子目录中也没有找到 Git 仓库
        </Text>
      ) : null}
    </View>
  );
}
