import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, useSettings, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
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
import { Button, EmptyState, Icon, KitProvider, Notice, SearchField, radius, transition, type, useKit } from "./kit";
import { makePalette, paletteKey } from "./kit/palette";
import { Drift, HoverPressable, InPanel, ToolButton, noteFrame, rowWash, useMetrics, type PanelTheme } from "./parts";
import { metricsFor } from "./metrics";
import { gitViewSettings, type Density } from "../shared/view";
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
  gitPushStateRpc,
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
  PushResult,
  PushState,
  SequenceState,
  StatusResult,
  TagsResult,
  WorktreesResult,
} from "../shared/types";

const PAGE_SIZE = 300;
const AUTO_REFRESH_MS = 45_000;
/** How often a push going on in the background is asked about. */
const PUSH_POLL_MS = 1_000;
/** A push gone on this long is said to be: a pre-push hook is checking the repository, and the wait is not a hang. */
const PUSH_SLOW_MS = 3_000;
/** The panel stops waiting for a push here; the daemon stops one itself a little before (PUSH_TIMEOUT_MS, five minutes). */
const PUSH_GIVE_UP_MS = 330_000;
/** Below this the branch pane folds into a modal of its own. */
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
  const pushStateRpc = useRpc(gitPushStateRpc);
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
  const view = useSettings(gitViewSettings);
  const storedDensity: Density = view.status === "ready" ? view.values.density : "standard";
  /** Picked and not confirmed by the store yet; shown at once, so the switch never waits for the save. */
  const [pendingDensity, setPendingDensity] = useState<Density | null>(null);
  const density = pendingDensity ?? storedDensity;
  useEffect(() => {
    if (pendingDensity !== null && storedDensity === pendingDensity) setPendingDensity(null);
  }, [pendingDensity, storedDensity]);
  const setDensity = useCallback(
    (next: Density) => {
      if (next === density || view.status !== "ready") return;
      setPendingDensity(next);
      void view.save({ density: next }, view.revision).then((saved) => {
        if (!saved) {
          setPendingDensity(null);
          toast.error("密度没有保存下来，这个面板之外还是原来的设置");
        }
      });
    },
    [density, toast, view],
  );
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

  /**
   * Waits for a push that is going on in the background, asking the daemon how it is until it
   * has ended; how it came out, or null when the panel moved to another repository while
   * waiting. A push takes as long as the repository's pre-push hook does — minutes, where that
   * hook checks every plugin the push changes — so it is not waited for in one call.
   */
  const awaitPush = useCallback(
    async (repoPath: string, started: PushState): Promise<PushResult | null> => {
      const since = started.startedAt ?? Date.now();
      let state = started;
      let said = false;
      while (state.running) {
        // The panel may have moved to another repository while the push was going.
        if (repoPathRef.current !== repoPath) return null;
        if (Date.now() - since > PUSH_GIVE_UP_MS) {
          return { ok: false, error: "推送等了五分多钟还没有结果，不再等了；稍后刷新看远端有没有收到", message: null, needsUpstream: false, rejected: null };
        }
        if (!said && Date.now() - since > PUSH_SLOW_MS) {
          said = true;
          toast.show("推送在后台进行：先跑本机的推送前检查，可能要一两分钟，完成后会提示", { variant: "info" });
        }
        await new Promise((resolve) => setTimeout(resolve, PUSH_POLL_MS));
        state = await pushStateRpc({ repoPath });
      }
      return state.result ?? { ok: false, error: "推送结束了，却没有结果", message: null, needsUpstream: false, rejected: null };
    },
    [pushStateRpc, toast],
  );

  /** Reports how a push came out — a summary, the upstream dialog, or the integrate dialog — and refreshes after one that went. */
  const settlePush = useCallback(
    (result: PushResult) => {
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
    },
    [afterMutation, refresh, status, toast],
  );
  const settlePushRef = useRef(settlePush);
  settlePushRef.current = settlePush;
  const awaitPushRef = useRef(awaitPush);
  awaitPushRef.current = awaitPush;

  /** Starts a push and reports how it came out once it has ended; a refused push opens the integrate dialog instead. */
  const pushNow = useCallback(
    async (setUpstream: boolean) => {
      const repoPath = repoPathRef.current;
      if (!repoPath) return;
      try {
        const result = await awaitPush(repoPath, await pushRpc({ repoPath, setUpstream }));
        if (result !== null) settlePush(result);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [awaitPush, pushRpc, settlePush, toast],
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

  // A push still going from before — the panel was closed while a pre-push hook ran — is
  // picked up when the panel opens on its repository, and reported as if started here.
  useEffect(() => {
    if (!repoPath) return;
    let cancelled = false;
    let setBusyHere = false;
    void (async () => {
      try {
        const state = await pushStateRpc({ repoPath });
        if (cancelled || !state.running || repoPathRef.current !== repoPath) return;
        setBusyHere = true;
        setBusy("push");
        const result = await awaitPushRef.current(repoPath, state);
        if (cancelled) return;
        setBusyHere = false;
        setBusy(null);
        if (result !== null) settlePushRef.current(result);
      } catch {
        // Nothing to report: the next refresh shows where the repository stands.
      }
    })();
    return () => {
      cancelled = true;
      if (setBusyHere) setBusy(null);
    };
    // awaitPush and settlePush change with the panel's state; the ones at the time do the waiting and the reporting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath, pushStateRpc]);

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
  // Above its own KitProvider (PanelFrame), so useKit() would hand back the kit's fallback colors,
  // whatever the host's theme: the palette is made here the way the provider makes it.
  const c = useMemo(() => makePalette(theme.colors), [paletteKey(theme.colors)]);
  const metrics = useMemo(() => metricsFor({ phone, density }), [phone, density]);

  /** Opens the branch pane where it lives in a modal, labelled with where the branch stands. */
  const branchButton = branchesInModal ? (
    <ToolButton
      icon="GitBranch"
      label={status?.currentBranch ?? (status?.detached ? "分离头指针" : "…")}
      trailing={null}
      mono
      maxWidth={phone ? 180 : undefined}
      accessibilityLabel="查看分支"
      onPress={() => setShowBranchesModal(true)}
      after={
        status?.ok ? (
          <>
            {status.ahead !== null && status.ahead > 0 ? <Drift icon="ArrowUp" count={status.ahead} color={c.successText} /> : null}
            {status.behind !== null && status.behind > 0 ? <Drift icon="ArrowDown" count={status.behind} color={c.accent} /> : null}
          </>
        ) : null
      }
    />
  ) : null;

  /** Narrow layouts keep the repository switcher in the tab bar; wide ones have it in the branch pane's header. */
  const pickerInTabBar = branchesInModal;
  const repoPicker = nestedRepos.length > 0 && repoPath ? (
    <RepoPicker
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
      refreshKey={commitRefreshKey}
      // A commit opened from a worktree's details opens in the log's details: the branch pane's modal gives way to it.
      onSelectCommit={(hash) => {
        setSelectedHash(hash);
        setMainTab("log");
        setShowBranchesModal(false);
      }}
      actions={branchActions}
      onOpenChanges={() => setMainTab("changes")}
      repoPicker={pickerInTabBar ? null : repoPicker}
    />
  ) : null;

  /** A merge, rebase, cherry-pick or revert in progress, above whatever the tab shows. */
  const sequenceNotice = sequenceActive ? (
    <View style={{ paddingHorizontal: 8, paddingTop: 8 }}>
      <SequenceNotice sequence={sequenceActive} busy={busy !== null} onAction={onSequenceAction} />
    </View>
  ) : null;

  return (
    <PanelFrame theme={theme} metrics={metrics} touch={phone} onLayout={(width, height) => {
      setPanelWidth(width);
      setPanelHeight(height);
    }}>
      {/* Top tabs: log / working tree */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          minHeight: phone ? 44 : 36,
          borderBottomWidth: 1,
          borderBottomColor: c.line,
        }}
      >
        <MainTab label="日志" icon="History" active={mainTab === "log"} onPress={() => setMainTab("log")} />
        <MainTab
          label="改动"
          icon="FileDiff"
          badge={dirtyCount > 0 ? dirtyCount : undefined}
          active={mainTab === "changes"}
          onPress={() => setMainTab("changes")}
        />
        {pickerInTabBar && repoPicker ? (
          <View style={{ marginLeft: "auto", flexShrink: 0 }}>{repoPicker}</View>
        ) : null}
        <View style={{ marginLeft: "auto", minWidth: 20, alignItems: "center" }}>
          {busy !== null ? <ActivityIndicator size="small" color={c.muted} /> : null}
        </View>
      </View>

      <View style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
        {branchesInModal ? (
          // The host's own modal, not the kit's dialog: on a narrow panel this is the whole branch pane, as tall as there is room.
          <Modal open={showBranchesModal} onOpenChange={setShowBranchesModal} title="分支" icon={<Icon name="GitBranch" size={16} color={c.accent} />}>
            <Modal.Content scrollable={false} style={{ flex: 1 }}>
              {/* In the panel's contexts: on a phone the host draws this modal as a sheet, outside the panel's tree. */}
              <InPanel>{branchPane}</InPanel>
            </Modal.Content>
          </Modal>
        ) : (
        <View style={{ width: 248, borderRightWidth: 1, borderRightColor: c.line }}>{branchPane}</View>
        )}

        <View style={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
          {notARepo ? (
            <EmptyState
              icon="Folder"
              title="当前工作区不是 Git 仓库"
              detail={`${directory ?? ""}${nothingNested ? "。两层内的子目录中也没有找到 Git 仓库。" : ""}`}
            />
          ) : mainTab === "changes" ? (
            <>
              {sequenceNotice}
              <CommitPanel
                repoPath={repoPath}
                compact={layout.compact || (panelWidth > 0 && panelWidth < STACK_WIDTH)}
                refreshKey={commitRefreshKey}
                sequenceKind={sequenceActive?.kind ?? "none"}
                onMutated={() => void refresh({ quiet: true })}
                onCommitAndPush={() => void onPush(false)}
              />
            </>
          ) : (
            <>
              {phone ? (
                /* Phone: where the branch stands and the search stay in view, and the
                   filters scroll on a row of their own. */
                <View
                  style={{
                    flexDirection: "column",
                    gap: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: c.line,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
                    {branchButton}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <SearchField value={search} onChange={setSearch} placeholder="搜索提交 / 作者 / 哈希…" />
                    </View>
                  </View>

                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ flexDirection: "row", alignItems: "center", columnGap: 8 }}
                  >
                    <BranchScopeDropdown
                      branches={branches}
                      tags={tags}
                      status={status}
                      scope={scope}
                      onChange={(ref) => setScope(ref)}
                    />

                    <AuthorDropdown
                      authors={authors.slice(0, 12)}
                      value={authorFilter}
                      onChange={(value) => setAuthorFilter(value === authorFilter ? "" : value)}
                    />

                    <DateRangeDropdown from={dateFrom} to={dateTo} onFrom={setDateFrom} onTo={setDateTo} />

                    <PathDropdown repoPath={repoPath} value={pathFilter} onChange={setPathFilter} />
                  </ScrollView>
                </View>

              ) : (
                /* Toolbar — filters sit inline, like IDEA's Git Log filter bar. What does not fit
                   wraps onto a next line: a row that scrolls sideways, without a scrollbar, hid
                   the search field on panels of a medium width. */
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
                  {branchButton}

                  <BranchScopeDropdown
                    branches={branches}
                    tags={tags}
                    status={status}
                    scope={scope}
                    onChange={(ref) => setScope(ref)}
                  />

                  <AuthorDropdown
                    authors={authors.slice(0, 12)}
                    value={authorFilter}
                    onChange={(value) => setAuthorFilter(value === authorFilter ? "" : value)}
                  />

                  <DateRangeDropdown from={dateFrom} to={dateTo} onFrom={setDateFrom} onTo={setDateTo} />

                  <PathDropdown repoPath={repoPath} value={pathFilter} onChange={setPathFilter} />

                  <View style={{ flexBasis: 130, flexGrow: 1, flexShrink: 1, minWidth: 130, maxWidth: 230 }}>
                    <SearchField size="sm" value={search} onChange={setSearch} placeholder="搜索提交 / 作者 / 哈希…" />
                  </View>

                  <View style={{ minWidth: 20, alignItems: "center", marginLeft: 4 }}>
                    {busy !== null ? <ActivityIndicator size="small" color={c.muted} /> : null}
                  </View>
                </View>

              )}

              {sequenceNotice}

              {/* Main area */}
              <View style={{ flex: 1, flexDirection: "column", minWidth: 0 }}>
                <ScrollView
                  style={{ flex: 1 }}
                  contentContainerStyle={narrow ? undefined : { minWidth: 560 }}
                >
                  <CommitList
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
                    density={density}
                    onDensityChange={setDensity}
                  />
                </ScrollView>
                {/* The commit picked, in full: under the log on a wider panel, a sheet over it on a phone. */}
                <CommitDetails
                  hash={selectedHash}
                  detail={detail}
                  loading={detailLoading}
                  onClose={() => setSelectedHash(null)}
                  repoPath={repoPath}
                  heightPct={detailPct}
                  panelHeight={panelHeight}
                  onHeightPct={setDetailPct}
                />
              </View>
            </>
          )}
        </View>
      </View>

      <ConfirmDialog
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
                open={integrate !== null}
        onOpenChange={(open) => {
          if (!open) setIntegrate(null);
        }}
        gap={integrate?.gap ?? null}
        pushAfter={integrate?.pushAfter ?? false}
        onIntegrate={(strategy) => void onIntegrate(strategy)}
      />

      <ConfirmDialog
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
                open={branchFromCommit !== null}
        onOpenChange={(open) => {
          if (!open) setBranchFromCommit(null);
        }}
        defaultStartPoint={branchFromCommit ?? "HEAD"}
        onCreate={(name, startPoint, checkout) => onCreateBranch(name, startPoint, checkout)}
      />

      <TagCreateDialog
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
 * and hands down everything below it: the kit's palette, the sizes, and
 * whether the layout is for touch.
 */
function PanelFrame({
  theme,
  metrics,
  touch,
  onLayout,
  children,
}: {
  theme: PanelTheme;
  metrics: ReturnType<typeof metricsFor>;
  touch: boolean;
  onLayout: (width: number, height: number) => void;
  children: ReactNode;
}) {
  // Said on every render: a dialog the host draws as a sheet, outside this tree, provides the metrics again (see InPanel).
  noteFrame(metrics, touch);
  return (
    // The panel's own provider: everything below the frame takes the kit's colors from it, and the kit
    // remembers its palette for a sheet the host draws outside this tree (see useKit).
    <KitProvider theme={theme}>
      <InPanel>
        <View
          style={{ flex: 1, backgroundColor: theme.colors.surface0, minWidth: 0 }}
          onLayout={(event) => {
            const { width, height } = event.nativeEvent.layout;
            onLayout(width, height);
          }}
        >
          {children}
        </View>
      </InPanel>
    </KitProvider>
  );
}

/** One of the panel's two tabs, drawn like a segment of the kit's segmented control. */
function MainTab({
  label,
  icon,
  badge,
  active,
  onPress,
}: {
  label: string;
  icon: string;
  badge?: number;
  active: boolean;
  onPress: () => void;
}) {
  const c = useKit();
  const m = useMetrics();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      aria-pressed={active}
      onPress={onPress}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        height: m.phone ? 34 : 28,
        borderRadius: radius.control,
        borderWidth: 1,
        ...transition,
        borderColor: active ? c.line : "transparent",
        backgroundColor: active ? c.surface : rowWash(c, hovered),
      })}
    >
      <Icon name={icon} size={m.icon} color={active ? c.text : c.muted} />
      <Text style={{ ...type.small, fontWeight: active ? "600" : "400", color: active ? c.text : c.muted }}>{label}</Text>
      {typeof badge === "number" ? (
        <View
          style={{
            minWidth: 18,
            height: 18,
            paddingHorizontal: 5,
            borderRadius: radius.pill,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: c.brand,
          }}
        >
          <Text style={{ ...type.label, lineHeight: 18, color: c.brandText }}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
    </HoverPressable>
  );
}

const SEQUENCE_LABELS: Record<string, string> = {
  merge: "正在合并",
  rebase: "正在变基",
  cherryPick: "正在拣选",
  revert: "正在还原",
};

/**
 * An operation in progress — a merge, a rebase, a cherry-pick, a revert —
 * stopped or not, as a notice over the list it concerns. With conflicts it is
 * an alert: the changes tab has the files to settle before anything goes on.
 */
function SequenceNotice({
  sequence,
  busy,
  onAction,
}: {
  sequence: SequenceState;
  busy: boolean;
  onAction: (action: "continue" | "skip" | "abort") => void;
}) {
  const conflicts = sequence.conflicts.length > 0;
  let text = SEQUENCE_LABELS[sequence.kind] ?? "操作进行中";
  if (sequence.branch) text += ` ${sequence.branch}`;
  if (sequence.kind === "rebase" && sequence.step !== null && sequence.total !== null) {
    text += `（${sequence.step}/${sequence.total}）`;
  }
  if (conflicts) text += ` · ${sequence.conflicts.length} 个未解决冲突，在「改动」里逐个解决后继续`;
  return (
    <Notice
      tone={conflicts ? "danger" : "warning"}
      icon="TriangleAlert"
      action={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {sequence.kind !== "merge" ? (
            <Button size="sm" tone="secondary" label="跳过" icon="SkipForward" disabled={busy} onPress={() => onAction("skip")} />
          ) : null}
          <Button size="sm" tone="danger" label="中止" icon="Square" disabled={busy} onPress={() => onAction("abort")} />
          <Button size="sm" tone="primary" label="继续" icon="Play" disabled={busy} onPress={() => onAction("continue")} />
        </View>
      }
    >
      {text}
    </Notice>
  );
}
