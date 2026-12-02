import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { createDshConnector } from "./dsh-acp.ts";
import { dshCatalogCacheKey } from "./dsh-catalog.ts";
import { dshPtcTransformer } from "./ptc-present.ts";
import { dshToolTransformer } from "./tool-present.ts";
import { dshEventTransformer } from "./dsh-events.ts";
import { currentDshSessionLaunchContext, withDshSessionLaunchContext } from "./session-launch-context.ts";
import { withDshHistoryReplay } from "./history-replay.ts";
import { withDshQuestions } from "./dsh-questions.ts";
import { dshSubagentTransformer, withDshSubagents } from "./dsh-subagents.ts";
import { dshSessionOpenTransformer } from "./session-open.ts";

export type DshLog = (message: string, detail?: unknown) => void;

/**
 * The provider exactly as the plugin registers it.
 *
 * Tests connect through this function instead of re-assembling the wrappers
 * and transformers themselves: a regression in the shipped composition (a
 * dropped transformer, a wrapper left out) then fails a test rather than
 * every session in production.
 */
export function createDshProvider(log: DshLog): ProviderRegistration {
  const acpProvider = runAcpProvider({
    id: "dsh",
    label: "dsh",
    description: "DeepSeek coding agent (dsh) running locally through its ACP interface.",
    icon: "dsh.svg",
    // npx resolution plus first-run acp profile initialization can exceed
    // the 10s default.
    acpOptions: { startupTimeoutMs: 60_000 },
    // dshSessionOpenTransformer must stay: the connector recognises real
    // sessions by the `_meta._paseo` it attaches.
    transformers: [
      dshSessionOpenTransformer,
      dshPtcTransformer,
      dshToolTransformer,
      dshEventTransformer,
      dshSubagentTransformer,
    ],
    connector: createDshConnector(log, currentDshSessionLaunchContext),
  });

  // Subagents sit outside history replay: a reopened parent adopts its
  // children only after its own restored rows have gone out.
  const provider = withDshSessionLaunchContext({
    ...acpProvider,
    getCatalogCacheKey: async (options) => dshCatalogCacheKey(options),
  });
  return withDshQuestions(withDshSubagents(withDshHistoryReplay(provider), { log }));
}
