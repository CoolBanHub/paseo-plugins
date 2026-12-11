import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import {
  listUsageAccountsRpc,
  saveUsageAccountsRpc,
  type UsageAccountView,
} from "../shared/usage-accounts";
import { createImmediateSave } from "./immediateSave";
import { Button, EmptyState, KitProvider, Notice } from "./kit";

/** What a change to the list is: the accounts as the page shows them now, and what to say once it is stored. */
type Change = { accounts: UsageAccountView[]; message: string };

/**
 * Host-level settings screen listing every API-key coding plan found on this
 * machine. Accounts switched off are not reported to Paseo's usage view, so
 * their bars disappear from the usage summary on the next usage query.
 *
 * The page is drawn with the host's own settings card and switch rows, so it
 * reads as part of the Settings it sits in. A switch moves when it is pressed;
 * what it asked for is saved right away, one save at a time.
 */
export function UsageSettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listUsageAccountsRpc);
  const saveRpc = useRpc(saveUsageAccountsRpc);

  const [accounts, setAccounts] = useState<UsageAccountView[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Why the list could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok) {
        setAccounts(result.accounts);
        setLoadFailure(null);
      } else {
        setLoadFailure(result.error ?? "未知错误");
      }
    } catch (err) {
      setLoadFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [listRpc]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const saver = useMemo(() => createImmediateSave<Change, UsageAccountView[]>({
    // Every save names all the accounts that are shown, as the page shows them now.
    save: async (change) => {
      const result = await saveRpc({
        reportedKeys: change.accounts.filter((entry) => entry.reported).map((entry) => entry.key),
      });
      if (!result.ok) throw new Error(result.error ?? "未知错误");
      return result.accounts;
    },
    settled: (outcome, change) => {
      if (!outcome.ok) {
        // The page goes back to what is really stored.
        setSaveFailure(outcome.error);
        void reload();
        return;
      }
      setSaveFailure(null);
      setAccounts(outcome.value);
      toast.show(change.message);
    },
  }), [reload, saveRpc, toast]);

  const toggle = useCallback((account: UsageAccountView, reported: boolean) => {
    const flip = (list: UsageAccountView[]) => list.map((entry) => entry.key === account.key ? { ...entry, reported } : entry);
    setAccounts((current) => flip(current));
    // Made on top of a change not stored yet, when there is one: two switches pressed in a row both count.
    saver.ask((latest) => ({
      accounts: flip(latest?.accounts ?? accounts),
      message: reported ? `已显示 ${account.label}` : `已隐藏 ${account.label}，其用量条将在下次刷新后消失`,
    }));
  }, [accounts, saver]);

  return (
    <SettingsSection
      title="ZCode 用量显示"
      info="选择哪些智谱 coding plan 出现在 Paseo 的用量显示里（侧边栏与设置中的进度条）。改动立即保存，下一次用量查询即生效；新发现的套餐默认显示"
    >
      <KitProvider theme={theme}>
        <View style={{ gap: 8, marginTop: 4 }}>
          {loadFailure ? (
            <Notice
              tone="danger"
              action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}
            >
              {`读取套餐列表失败：${loadFailure}`}
            </Notice>
          ) : null}
          {saveFailure ? <Notice tone="danger">{`保存失败：${saveFailure}`}</Notice> : null}
          {!loaded ? (
            <Loading />
          ) : accounts.length > 0 ? (
            <SettingsCard>
              {accounts.map((account) => (
                <SettingsSwitch
                  key={account.key}
                  label={account.label}
                  hint={account.reported ? "显示在用量里" : "已从用量里隐藏"}
                  value={account.reported}
                  onValueChange={(reported) => toggle(account, reported)}
                />
              ))}
            </SettingsCard>
          ) : loadFailure ? null : (
            <SettingsCard>
              <EmptyState
                icon="Gauge"
                title="未发现智谱 API key 套餐"
                detail="先在 ZCode 桌面版把 Coding Plan 以 API Key 方式配置为个人 Provider，再重新打开这个页面"
              />
            </SettingsCard>
          )}
        </View>
      </KitProvider>
    </SettingsSection>
  );
}
