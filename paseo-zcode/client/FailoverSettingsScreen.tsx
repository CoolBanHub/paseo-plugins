import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { listFailoverSettingsRpc, saveFailoverSettingsRpc } from "../shared/failover-settings";
import { createImmediateSave } from "./immediateSave";
import { Button, KitProvider, Notice } from "./kit";

type FailoverAccountView = { providerId: string; providerName: string };
type FailoverSettings = { enabled: boolean; accounts: FailoverAccountView[] };
/** What a change is: the switch as the page shows it now, and what to say once it is stored. */
type Change = { enabled: boolean; message: string };

/**
 * Host-level settings screen holding the switch for automatic account
 * failover. It is off until the user turns it on; a change is saved at once
 * and applies to the next decision without a plugin reload.
 *
 * The page is drawn with the host's own settings card and rows, so it reads
 * as part of the Settings it sits in.
 */
export function FailoverSettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listFailoverSettingsRpc);
  const saveRpc = useRpc(saveFailoverSettingsRpc);

  const [settings, setSettings] = useState<FailoverSettings>({ enabled: false, accounts: [] });
  const [loaded, setLoaded] = useState(false);
  // Why the settings could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok) {
        setSettings(result.settings);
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

  const saver = useMemo(() => createImmediateSave<Change, FailoverSettings>({
    save: async (change) => {
      const result = await saveRpc({ enabled: change.enabled });
      if (!result.ok) throw new Error(result.error ?? "未知错误");
      return result.settings;
    },
    settled: (outcome, change) => {
      if (!outcome.ok) {
        // The page goes back to what is really stored.
        setSaveFailure(outcome.error);
        void reload();
        return;
      }
      setSaveFailure(null);
      setSettings(outcome.value);
      toast.show(change.message);
    },
  }), [reload, saveRpc, toast]);

  const toggle = useCallback((enabled: boolean) => {
    setSettings((current) => ({ ...current, enabled }));
    saver.ask({
      enabled,
      message: enabled ? "已开启：额度用完时会话会自动切换账号并继续" : "已关闭：额度用完的会话照常报错",
    });
  }, [saver]);

  const names = settings.accounts.map((account) => account.providerName).join("、");

  return (
    <SettingsSection
      title="ZCode 账号切换"
      info="所选的智谱 Coding Plan 账号额度用完时，会话自动切到同模型的其它账号并继续执行；其它使用该账号的会话也会一并换走。请求仍由 ZCode 官方进程发出"
    >
      <KitProvider theme={theme}>
        <View style={{ gap: 8, marginTop: 4 }}>
          {loadFailure ? (
            <Notice
              tone="danger"
              action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}
            >
              {`读取设置失败：${loadFailure}`}
            </Notice>
          ) : null}
          {saveFailure ? <Notice tone="danger">{`保存失败：${saveFailure}`}</Notice> : null}
          {!loaded ? (
            <Loading />
          ) : (
            <>
              <SettingsCard>
                <SettingsSwitch
                  label="额度用完自动切换账号"
                  hint={settings.enabled ? "已开启：切到剩余额度最多的账号，同一轮里接着跑" : "已关闭：额度用尽的会话照常报错，由你手动切换"}
                  value={settings.enabled}
                  onValueChange={toggle}
                />
                {settings.accounts.length > 1 ? (
                  <SettingsRow label={`可互相切换的账号（${settings.accounts.length} 个）`} hint={names} />
                ) : null}
              </SettingsCard>
              {settings.accounts.length < 2 ? (
                <Notice tone="info">
                  要互相切换，至少需要在 ZCode 桌面版把两个同套餐的 Coding Plan 以 API Key 方式配置为个人 Provider
                </Notice>
              ) : null}
            </>
          )}
        </View>
      </KitProvider>
    </SettingsSection>
  );
}
