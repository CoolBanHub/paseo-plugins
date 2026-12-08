import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createZcodeProvider } from "./server/zcode-provider";
import { createZcodeUsageSource, discoverUsageAccounts } from "./server/zcode-usage";
import { readHiddenUsageAccounts, writeHiddenUsageAccounts } from "./server/usage-account-store";
import { listUsageAccountsRpc, saveUsageAccountsRpc } from "./shared/usage-accounts";
import type { UsageAccountView } from "./shared/usage-accounts";
import { readFailoverEnabled, writeFailoverEnabled } from "./server/failover-settings-store";
import { groupFailoverPools, readFailoverAccounts } from "./server/zcode-failover";
import { listFailoverSettingsRpc, saveFailoverSettingsRpc } from "./shared/failover-settings";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createZcodeProvider({ failoverEnabled: () => readFailoverEnabled() }));
  server.registerUsageSource(createZcodeUsageSource({ hiddenAccounts: () => readHiddenUsageAccounts() }));

  // Settings screen state: every discovered plan, with whether it is reported.
  const accountViews = (): UsageAccountView[] => {
    const hidden = new Set(readHiddenUsageAccounts());
    return discoverUsageAccounts().map((account) => ({
      key: account.key,
      label: account.label,
      reported: !hidden.has(account.key),
    }));
  };

  server.handle(listUsageAccountsRpc, async () => {
    try {
      return { ok: true, error: null, accounts: accountViews() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), accounts: [] };
    }
  });

  // Hidden = discovered but not reported; newly discovered accounts stay visible.
  server.handle(saveUsageAccountsRpc, async (input) => {
    try {
      const reported = new Set(input.reportedKeys);
      const hidden = discoverUsageAccounts()
        .filter((account) => !reported.has(account.key))
        .map((account) => account.key);
      await writeHiddenUsageAccounts(hidden);
      return { ok: true, error: null, accounts: accountViews() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), accounts: accountViews() };
    }
  });

  // Failover state: the switch, and the plans that can stand in for one another.
  const failoverSettings = () => {
    // The largest pool is the one a session fails over within.
    const pool = groupFailoverPools(readFailoverAccounts()).sort((a, b) => b.length - a.length)[0] ?? [];
    return {
      enabled: readFailoverEnabled(),
      accounts: pool.map(({ providerId, providerName }) => ({ providerId, providerName })),
    };
  };

  server.handle(listFailoverSettingsRpc, async () => {
    try {
      return { ok: true, error: null, settings: failoverSettings() };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        settings: { enabled: false, accounts: [] },
      };
    }
  });

  server.handle(saveFailoverSettingsRpc, async (input) => {
    try {
      await writeFailoverEnabled(input.enabled);
      return { ok: true, error: null, settings: failoverSettings() };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        settings: { enabled: readFailoverEnabled(), accounts: [] },
      };
    }
  });

  return () => {};
}
