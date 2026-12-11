import { useCallback, useEffect, useRef, useState } from "react";
import { Image, Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { larkBotAppCreationRpc, type LarkBotAppCreation } from "../shared/contracts.ts";
import { useRpc } from "@getpaseo/plugin/client";
import { Button, ConfirmButton, Notice, useKit, type } from "./kit";
import { errorMessage } from "./store.ts";

/**
 * "Scan with Feishu to create a new app" on the credentials page. Owns the
 * RPC and the polling; the page owns the save that clears the plugin's old
 * credentials and switches the event listeners to the new app.
 */
export function AppCreationSection({
  currentAppId,
  storedAppId,
  tone,
  onCreated,
}: {
  /** App ID lark-cli currently uses (from the status RPC). */
  currentAppId: string | null;
  /** App ID saved in the plugin settings; both override lark-cli. */
  storedAppId: string;
  /** The look of the button that starts it: filled while it is the page's way forward. */
  tone: "primary" | "secondary";
  /** Clears the plugin's credentials and saves; resolves true once the switch is saved. */
  onCreated(appId: string): Promise<boolean>;
}) {
  const c = useKit();
  const toast = useToast();
  const rpc = useRpc(larkBotAppCreationRpc);
  const [creation, setCreation] = useState<LarkBotAppCreation | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activating, setActivating] = useState(false);
  const [activated, setActivated] = useState<boolean | null>(null);
  const [qrFailed, setQrFailed] = useState(false);
  const handledRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await rpc({ action: "status" });
      if (!mountedRef.current) return;
      setCreation(next);
      setLoadError(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(errorMessage(error));
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setQrFailed(false);
  }, [creation?.url]);

  // Poll while the CLI is waiting for the user's scan; the device flow ends
  // with a success/error state and the interval stops.
  useEffect(() => {
    if (creation?.state !== "starting" && creation?.state !== "waiting") return;
    const timer = setInterval(() => {
      void refresh();
    }, 1_500);
    return () => clearInterval(timer);
  }, [creation?.state, refresh]);

  const activate = useCallback(
    async (appId: string) => {
      setActivating(true);
      setActivated(null);
      try {
        const ok = await onCreated(appId);
        if (mountedRef.current) setActivated(ok);
      } catch {
        if (mountedRef.current) setActivated(false);
      } finally {
        if (mountedRef.current) setActivating(false);
      }
    },
    [onCreated],
  );

  // Switch to the new app once per created App ID. The page's save may
  // re-render this section; handledRef keeps it from saving twice.
  useEffect(() => {
    if (creation?.state !== "success" || !creation.appId) return;
    if (handledRef.current === creation.appId) return;
    handledRef.current = creation.appId;
    void activate(creation.appId);
  }, [activate, creation?.appId, creation?.state]);

  const run = useCallback(
    async (action: "start" | "cancel") => {
      setBusy(true);
      try {
        const next = await rpc({ action });
        if (!mountedRef.current) return;
        setCreation(next);
        if (action === "start") {
          setActivated(null);
          handledRef.current = null;
          if (next.state === "error" && next.error) toast.error(next.error);
        } else {
          setActivated(null);
          handledRef.current = null;
        }
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [rpc, toast],
  );

  const copyLink = useCallback(async () => {
    const url = creation?.url;
    if (!url) return;
    try {
      await copyText(url);
      toast.show("链接已复制，可在浏览器或飞书中打开");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [creation?.url, toast]);

  const openLink = useCallback(() => {
    const url = creation?.url;
    if (!url) return;
    void openExternalUrl(url).catch((error) => toast.error(errorMessage(error)));
  }, [creation?.url, toast]);

  if (creation === null) {
    return (
      <View style={{ gap: 8 }}>
        <Text style={{ ...type.body, color: c.muted }}>
          {loadError ? `读取创建状态失败：${loadError}` : "正在读取创建状态…"}
        </Text>
        {loadError ? <Button label="重试" onPress={() => void refresh()} /> : null}
      </View>
    );
  }

  const state = creation.state;
  // Creating replaces lark-cli's default app configuration, so it asks first whenever one is in use.
  const replaces = Boolean(currentAppId || storedAppId.trim());

  return (
    <View style={{ gap: 10 }}>
      {state === "starting" ? (
        <>
          <Text style={{ ...type.body, color: c.muted }}>正在启动飞书应用创建…</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button label="取消" tone="ghost" onPress={() => void run("cancel")} disabled={busy} />
          </View>
        </>
      ) : state === "waiting" ? (
        <>
          {creation.qrDataUrl && !qrFailed ? (
            <Image
              source={{ uri: creation.qrDataUrl }}
              // A QR code only scans on a white field, whatever the theme.
              style={{ width: 220, height: 220, alignSelf: "center", borderRadius: 8, backgroundColor: "#ffffff" }} // ui-rules-allow: the QR code needs a white field
              resizeMode="contain"
              accessibilityLabel="飞书扫码创建应用二维码"
              onError={() => setQrFailed(true)}
            />
          ) : (
            <Text style={{ ...type.body, color: c.dangerText }}>二维码无法显示，请打开下面的链接完成创建。</Text>
          )}
          <Text style={{ ...type.small, color: c.muted, textAlign: "center" }}>
            用飞书扫描二维码并确认创建；二维码 10 分钟内有效。
          </Text>
          <Text selectable style={{ ...type.small, color: c.muted }}>
            {creation.url}
          </Text>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            <Button icon="Copy" label="复制链接" tone="ghost" onPress={() => void copyLink()} />
            <Button icon="ExternalLink" label="在浏览器打开" tone="ghost" onPress={openLink} />
            <Button label="取消" tone="ghost" onPress={() => void run("cancel")} disabled={busy} />
          </View>
        </>
      ) : state === "success" ? (
        <>
          <Notice tone={activated === false ? "danger" : "success"}>已创建应用 {creation.appId}</Notice>
          {activating ? (
            <Text style={{ ...type.small, color: c.muted }}>正在清空插件里的旧凭证、保存设置并切换…</Text>
          ) : activated === true ? (
            <Text style={{ ...type.small, color: c.muted }}>已切换并保存，事件监听正在重启。</Text>
          ) : activated === false ? (
            <Text style={{ ...type.small, color: c.dangerText }}>
              新应用已创建，但自动切换失败。请重试，或在上面清空 App ID 和 App Secret 后保存。
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {activated === false ? (
              <Button
                label="重试切换"
                onPress={() => {
                  if (creation.appId) void activate(creation.appId);
                }}
                disabled={activating}
              />
            ) : null}
            <Button label="完成" tone="ghost" onPress={() => void run("cancel")} disabled={activating || busy} />
          </View>
        </>
      ) : (
        <>
          <Text style={{ ...type.body, color: c.text }}>
            用飞书扫码即可创建一个带机器人能力、长连接事件订阅和常用权限的 PersonalAgent 应用，整个过程约 1 分钟。创建成功后插件会自动改用它。
          </Text>
          {replaces ? (
            <Text style={{ ...type.small, color: c.warningText }}>
              这台机器上已经有应用在用：创建会替换 lark-cli 当前的默认应用配置，其他 profile 也会被清除。
            </Text>
          ) : null}
          {state === "error" && creation.error ? <Notice tone="danger">{creation.error}</Notice> : null}
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {replaces ? (
              <ConfirmButton
                label="扫码创建新应用"
                confirmLabel="确认替换现有配置"
                icon="QrCode"
                onConfirm={() => void run("start")}
                busy={busy}
              />
            ) : (
              <Button icon="QrCode" label="扫码创建新应用" tone={tone} onPress={() => void run("start")} busy={busy} />
            )}
          </View>
          <Text style={{ ...type.small, color: c.muted }}>会调用本机 lark-cli 的 config init --new。</Text>
        </>
      )}
    </View>
  );
}
