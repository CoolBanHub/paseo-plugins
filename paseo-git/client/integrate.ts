/**
 * What the integrate dialog says about a branch and its upstream that each
 * hold commits the other lacks. The wording lives here so it stays testable;
 * the dialog in client/dialogs.tsx only renders it.
 */

import type { BranchGap } from "../shared/types";

export type Integration = "merge" | "rebase";

/**
 * The drift as the dialog words it: the remote's commits come first, ours
 * second. A refused push (`pushAfter`) explains why the push did not go out; a
 * pull that could not fast-forward explains why it did nothing.
 */
export function describeDrift(gap: BranchGap, pushAfter: boolean): { title: string; message: string } {
  const { upstream, behind, ahead } = gap;
  if (!pushAfter) {
    return {
      title: "无法只快进",
      message: `本地与 ${upstream} 分叉：本地有 ${ahead} 个提交未推送，远端另有 ${behind} 个提交，无法只快进，需变基或合并。`,
    };
  }
  return {
    title: "推送被拒绝",
    message:
      ahead > 0
        ? `远端 ${upstream} 有 ${behind} 个本地没有的提交，本地另有 ${ahead} 个提交未推送。需先整合远端的提交才能推送。`
        : `远端 ${upstream} 有 ${behind} 个本地没有的提交，本地没有待推送的提交，拉取后即可同步。`,
  };
}

/**
 * The confirm button of the dialog: what it does, as its label, and the pull
 * strategy it runs. With nothing of ours to replay there is nothing to choose —
 * either strategy just fast-forwards — so the rebase one goes unasked.
 */
export function integrateAction(
  gap: BranchGap,
  pushAfter: boolean,
  choice: Integration,
): { label: string; strategy: Integration } {
  if (gap.ahead === 0) return { label: pushAfter ? "拉取并推送" : "拉取", strategy: "rebase" };
  return { label: `${choice === "rebase" ? "变基" : "合并"}${pushAfter ? "后推送" : ""}`, strategy: choice };
}
