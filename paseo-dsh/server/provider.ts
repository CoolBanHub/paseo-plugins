import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { createDshConnector, type DshRevertRegistry } from "./dsh-acp.ts";
import type { DshSkillsService } from "./dsh-skills.ts";
import { dshCatalogCacheKey } from "./dsh-catalog.ts";
import { dshPtcTransformer } from "./ptc-present.ts";
import { dshToolTransformer } from "./tool-present.ts";
import { dshEventTransformer } from "./dsh-events.ts";
import { currentDshSessionLaunchContext, withDshSessionLaunchContext } from "./session-launch-context.ts";
import { withDshHistoryReplay } from "./history-replay.ts";
import { withDshQuestions } from "./dsh-questions.ts";
import { withDshRevert } from "./dsh-revert.ts";
import { dshSubagentTransformer, withDshSubagents } from "./dsh-subagents.ts";
import { dshSessionOpenTransformer } from "./session-open.ts";
import { dshComposerLabelsTransformer } from "./composer-labels.ts";

export type DshLog = (message: string, detail?: unknown) => void;

/**
 * The provider exactly as the plugin registers it.
 *
 * Tests connect through this function instead of re-assembling the wrappers
 * and transformers themselves: a regression in the shipped composition (a
 * dropped transformer, a wrapper left out) then fails a test rather than
 * every session in production.
 */
export function createDshProvider(log: DshLog, skills?: DshSkillsService): ProviderRegistration {
  // Live dsh sessions by id, for Paseo's native session.revert: every
  // connector stream registers the sessions it hosts.
  const reverts: DshRevertRegistry = new Map();
  const acpProvider = runAcpProvider({
    id: "dsh",
    label: "dsh",
    description: "DeepSeek coding agent (dsh) running locally through its ACP interface.",
    icon: "dsh.svg",
    // First-run acp profile initialization, plus npx resolution when only
    // the cache copy exists, can exceed the 10s default.
    //
    // dsh lists reasoning efforts only for the model selected at the time,
    // and Paseo draws an agent's effort list from its catalog entry for the
    // chosen model: discovery selects each model in turn and records the
    // efforts dsh lists for it. Handing the default model's list to every
    // model offered efforts dsh refuses (Max on qwen4) and hid the ones it
    // takes (Medium).
    acpOptions: { startupTimeoutMs: 60_000, perModelThinkingOptions: true },
    // dshSessionOpenTransformer must stay: the connector recognises real
    // sessions by the `_meta._paseo` it attaches.
    transformers: [
      dshSessionOpenTransformer,
      dshPtcTransformer,
      dshToolTransformer,
      dshEventTransformer,
      dshSubagentTransformer,
      dshComposerLabelsTransformer,
    ],
    connector: createDshConnector(log, currentDshSessionLaunchContext, reverts, skills),
  });

  // Subagents sit outside history replay: a reopened parent adopts its
  // children only after its own restored rows have gone out. The revert
  // wrapper sits directly outside that replay, which replaces the timeline
  // after a rewind: it hands Paseo's prompt echoes their submitted rows and
  // carries a combined rewind's file result across the replay.
  const provider = withDshSessionLaunchContext({
    ...acpProvider,
    getCatalogCacheKey: async (options) => dshCatalogCacheKey(options),
  });
  return withDshQuestions(
    withDshSubagents(withDshRevert(withDshHistoryReplay(provider), reverts), { log }),
  );
}
