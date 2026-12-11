import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { LarkBotStatus } from "../shared/contracts.ts";
import type { BotValues } from "../shared/settings.ts";
import { AppCreationSection } from "./AppCreation.tsx";
import { Button, Card, ConfirmButton, Notice, PaneHeader, TextField, useKit, type } from "./kit";
import { Fact, PageBody } from "./forms.tsx";
import { appSource, type Outcome, type PageSettings } from "./store.ts";

/**
 * Which Feishu app the bot speaks as. Three ways forward — keep what lark-cli
 * is configured with, type an app's credentials, scan to create a new app —
 * and one of them is the page's filled button at a time. The typed pair is
 * one change, so it is saved by the button next to it and nothing else;
 * everything else on the page saves as it is used.
 */
export function CredentialsPage({
  settings,
  status,
  narrow,
}: {
  settings: PageSettings;
  status: LarkBotStatus | null;
  /** Whether the window is too narrow for the rail; the header then puts its actions on a second row. */
  narrow: boolean;
}) {
  const c = useKit();
  const values = settings.values;
  const [form, setForm] = useState({ appId: values.appId, appSecret: values.appSecret });
  const [busy, setBusy] = useState(false);
  // Credentials saved from elsewhere — another window, one of the buttons below — replace what was typed.
  useEffect(() => {
    setForm({ appId: values.appId, appSecret: values.appSecret });
  }, [values.appId, values.appSecret]);

  const currentAppId = status?.currentAppId ?? null;
  /** Credentials saved in the plugin override the ones in lark-cli's keychain. */
  const stored = Boolean(values.appId.trim() || values.appSecret);
  const manualReady = Boolean(form.appId.trim() && form.appSecret);

  /** The one filled button on the page: whatever is the way forward from where it stands. */
  const primary: "enable" | "manual" | "scan" | null = !values.enabled
    ? "enable"
    : manualReady
      ? "manual"
      : !stored && !currentAppId
        ? "scan"
        : null;

  const act = async (build: (latest: BotValues) => BotValues, said: string): Promise<Outcome> => {
    setBusy(true);
    try {
      return await settings.commit(build, said);
    } finally {
      setBusy(false);
    }
  };

  /** Keep lark-cli's app and its keychain secret; drop the plaintext copy the plugin may have saved. */
  const useCurrentApp = async () => {
    const appId = currentAppId;
    if (!appId) return;
    if ((await act((latest) => ({ ...latest, appId: "", appSecret: "", enabled: true }), `已改用 lark-cli 当前应用 ${appId}`)).ok) {
      setForm({ appId: "", appSecret: "" });
    }
  };

  /** Use the typed App ID and Secret, and make sure listening resumes. */
  const useManualApp = async () => {
    const appId = form.appId.trim();
    const appSecret = form.appSecret;
    if (!appId || !appSecret) return;
    await act((latest) => ({ ...latest, appId, appSecret, enabled: true }), "已保存应用凭证，服务端验证通过后会切换到这个应用");
  };

  /** Stop listening and clear the plugin's credentials; the Feishu app and lark-cli's own configuration stay. */
  const unbind = async () => {
    if ((await act((latest) => ({ ...latest, enabled: false, appId: "", appSecret: "" }), "已解绑当前机器人：事件监听已停止，lark-cli 配置保持不变")).ok) {
      setForm({ appId: "", appSecret: "" });
    }
  };

  const reenable = async () => {
    await act((latest) => ({ ...latest, enabled: true }), "已重新启用事件监听");
  };

  /**
   * Switch to the app the scan just created. Only saved credentials override
   * lark-cli; when none do, the server has already moved the listeners over
   * and there is nothing to save.
   */
  const applyScannedApp = async (appId: string): Promise<boolean> => {
    const latest = settings.current();
    if (!latest) return false;
    const outcome = !latest.appId.trim() && !latest.appSecret && latest.enabled
      ? ({ ok: true } as Outcome)
      : await act(
          (now) => ({ ...now, appId: "", appSecret: "", enabled: true }),
          `已创建并切换到新应用 ${appId}；旧凭证已清空，监听已启用`,
        );
    // Typed credentials belong to the app that was just replaced: a later save must not switch back to it.
    if (outcome.ok) setForm({ appId: "", appSecret: "" });
    return outcome.ok;
  };

  const currentLine = status
    ? status.currentAppId
      ? `${status.currentAppId} · ${appSource(status, values)}`
      : "未配置"
    : "正在读取…";

  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <PaneHeader
        title="应用凭证"
        subtitle="机器人用哪个飞书应用收发消息"
        stacked={narrow}
      />
      <PageBody>
        {!values.enabled ? (
          <Notice
            tone="info"
            action={<Button tone="primary" label="重新启用事件监听" onPress={() => void reenable()} busy={busy} />}
          >
            事件监听已停止。飞书应用和会话绑定都还在，重新启用后恢复接收消息。
          </Notice>
        ) : null}
        <Card title="手动填写凭证" hint="已经在飞书开放平台创建过应用时，填它的 App ID 和 App Secret">
          <Fact label="当前生效" value={currentLine} problem={Boolean(status && !status.currentAppId)} />
          <TextField
            label="App ID（cli_ 开头）"
            placeholder="cli_xxxxxxxx"
            autoCapitalize="none"
            autoCorrect={false}
            mono
            value={form.appId}
            onChangeText={(appId) => setForm((now) => ({ ...now, appId }))}
          />
          <TextField
            label="App Secret（明文显示）"
            placeholder="与 App ID 一起填写才生效"
            autoCapitalize="none"
            autoCorrect={false}
            value={form.appSecret}
            onChangeText={(appSecret) => setForm((now) => ({ ...now, appSecret }))}
            hint="按当前本地使用的场景，这份值会明文保存在 Paseo 设置中并明文显示，请确保本机账户与备份安全。"
          />
          {status?.currentAppId && form.appId.trim() && form.appId.trim() !== status.currentAppId ? (
            <Text style={{ ...type.small, color: c.muted }}>
              保存后将切换到 {form.appId.trim()}（当前 {status.currentAppId}）。
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              tone={primary === "manual" ? "primary" : "secondary"}
              label={values.enabled ? "保存并使用这个应用" : "保存、启用并使用这个应用"}
              disabled={!manualReady || busy}
              onPress={() => void useManualApp()}
            />
            {stored && currentAppId ? (
              <Button label="改用 lark-cli 当前应用" disabled={busy} onPress={() => void useCurrentApp()} />
            ) : null}
          </View>
          {stored && currentAppId ? (
            <Text style={{ ...type.small, color: c.muted }}>
              「改用 lark-cli 当前应用」会清空插件里保存的凭证，改用 lark-cli 钥匙串里的 App Secret（应用 {currentAppId}
              ）；不会改动飞书应用。
            </Text>
          ) : null}
          <Text style={{ ...type.small, color: c.muted }}>
            App Secret 在飞书开发者后台「凭证与基础信息」页复制。用 lark-cli 配置过的应用，Secret 存在系统钥匙串里，无法回显。
          </Text>
        </Card>
        <Card title="扫码创建新应用" hint="没有可用的应用时，用飞书扫码创建一个新的 PersonalAgent 应用">
          <AppCreationSection
            currentAppId={currentAppId}
            storedAppId={values.appId}
            tone={primary === "scan" ? "primary" : "secondary"}
            onCreated={applyScannedApp}
          />
        </Card>
        <Card title="解绑" hint="停止接收新消息并清空插件里保存的凭证；不删除飞书应用，也不改动 lark-cli 配置。已开始的轮次可能仍会完成并回复">
          {values.enabled ? (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <ConfirmButton icon="Unlink" label="解绑并停止监听" confirmLabel="确认解绑" busy={busy} onConfirm={() => void unbind()} />
            </View>
          ) : (
            <Text style={{ ...type.body, color: c.muted }}>现在没有在监听。飞书应用和 lark-cli 配置都还在，随时可以重新启用。</Text>
          )}
        </Card>
      </PageBody>
    </View>
  );
}
