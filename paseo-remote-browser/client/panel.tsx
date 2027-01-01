import { useMemo, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, Text, View } from "react-native";
import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import {
  remoteBrowserCloseRpc,
  remoteBrowserHttpRpc,
  remoteBrowserOpenRpc,
} from "../shared/contracts";
import { Button, EmptyState, KitProvider, type, space } from "./kit";
import { WebBrowserView, type BrowserRpc } from "./web";

type Phase = "connecting" | "ready" | "error";

export function RemoteBrowserPanel({ theme, workspaceId, host }: PluginWorkspacePanelProps) {
  return (
    <KitProvider theme={theme}>
      <RemoteBrowserBody theme={theme} workspaceId={workspaceId} hostLabel={host.label} />
    </KitProvider>
  );
}

function RemoteBrowserBody({
  theme,
  workspaceId,
  hostLabel,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  workspaceId: string;
  hostLabel: string;
}) {
  const openRpc = useRpc(remoteBrowserOpenRpc);
  const closeRpc = useRpc(remoteBrowserCloseRpc);
  const httpRpc = useRpc(remoteBrowserHttpRpc);
  const rpc = useMemo<BrowserRpc>(
    () => ({ open: openRpc, close: closeRpc, http: httpRpc }),
    [openRpc, closeRpc, httpRpc],
  );
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState("");

  if (Platform.OS !== "web") {
    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
        <EmptyState
          icon="Monitor"
          title="请在桌面客户端打开"
          detail="远程浏览器依靠桌面客户端的网页视图显示这台电脑上的 Chrome 画面。"
        />
      </View>
    );
  }

  const retry = () => {
    setError("");
    setPhase("connecting");
    setAttempt((value) => value + 1);
  };
  const status = phase === "ready" ? "显示这台电脑的 Chrome" : phase === "error" ? "连接未完成" : "正在连接…";

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      <View
        style={[
          styles.header,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <Text style={{ ...type.heading, color: theme.colors.foreground }}>远程浏览器</Text>
        <Text style={{ ...type.small, color: theme.colors.foregroundMuted }}>{status}</Text>
      </View>
      <View style={styles.root}>
        {phase !== "error" ? (
          <WebBrowserView
            key={attempt}
            workspaceId={workspaceId}
            hostLabel={hostLabel}
            rpc={rpc}
            onReady={() => setPhase("ready")}
            onError={(message) => {
              setError(message);
              setPhase("error");
            }}
          />
        ) : null}
        {phase === "connecting" ? (
          <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: theme.colors.surface0 }]}>
            <ActivityIndicator color={theme.colors.foregroundMuted} />
            <Text style={{ ...type.body, color: theme.colors.foregroundMuted }}>正在连接这台电脑的浏览器…</Text>
          </View>
        ) : null}
        {phase === "error" ? (
          <View style={[styles.root, styles.center]}>
            <EmptyState
              icon="Monitor"
              title="远程浏览器连接未完成"
              detail={error.slice(0, 500) || "浏览器组件没有返回可用的画面。"}
              action={<Button label="重新连接" tone="primary" onPress={retry} />}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.xs + 2,
    borderBottomWidth: 1,
  },
  center: { alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg },
});
