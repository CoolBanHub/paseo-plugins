import { useCallback, useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { listFailoverSettingsRpc, saveFailoverSettingsRpc } from "../shared/failover-settings";

type FailoverAccountView = { providerId: string; providerName: string };
type FailoverSettings = { enabled: boolean; accounts: FailoverAccountView[] };

/**
 * Host-level settings screen holding the switch for automatic account
 * failover. It is off until the user turns it on; a change is saved at once
 * and applies to the next decision without a plugin reload.
 */
export function FailoverSettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listFailoverSettingsRpc);
  const saveRpc = useRpc(saveFailoverSettingsRpc);

  const [settings, setSettings] = useState<FailoverSettings>({ enabled: false, accounts: [] });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok) setSettings(result.settings);
      else toast.error(`读取设置失败：${result.error ?? "未知错误"}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [listRpc, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const toggle = useCallback(async (enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await saveRpc({ enabled });
      if (result.ok) {
        setSettings(result.settings);
        toast.show(enabled ? "已开启：额度用完时会话会自动切换账号并继续" : "已关闭：额度用完的会话照常报错");
      } else {
        toast.error(`保存失败：${result.error ?? "未知错误"}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [busy, saveRpc, toast]);

  const names = settings.accounts.map((account) => account.providerName).join("、");

  return (
    <SettingsSection
      title="ZCode 账号切换"
      info="所选的智谱 Coding Plan 账号额度用完时，会话自动切到同模型的其它账号并继续执行；其它使用该账号的会话也会一并换走。请求仍由 ZCode 官方进程发出"
    >
      <View style={{ gap: 8, marginTop: 4 }}>
        <View
          accessibilityLabel="额度用完自动切换账号"
          style={{
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 10,
            padding: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
              额度用完自动切换账号
            </Text>
            <View style={{ flex: 1 }} />
            <Switch
              accessibilityLabel="额度用完自动切换账号"
              value={settings.enabled}
              disabled={busy || !loaded}
              onValueChange={(value) => { void toggle(value); }}
              trackColor={{ true: theme.colors.accent, false: theme.colors.surface2 }}
              thumbColor={theme.colors.foreground}
            />
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6 }}>
            {settings.enabled ? "已开启：切到剩余额度最多的账号，同一轮里接着跑" : "已关闭：额度用尽的会话照常报错，由你手动切换"}
          </Text>
        </View>
        {settings.accounts.length > 1 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            可互相切换的账号（{settings.accounts.length} 个）：{names}
          </Text>
        ) : null}
        {loaded && settings.accounts.length < 2 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            要互相切换，至少需要在 ZCode 桌面版把两个同套餐的 Coding Plan 以 API Key 方式配置为个人 Provider
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
