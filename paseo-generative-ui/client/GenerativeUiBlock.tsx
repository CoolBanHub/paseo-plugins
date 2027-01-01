import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { openExternalUrl, usePaseo, useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import {
  HtmlFrame,
  Loading,
  ScrollView,
  type HtmlFrameErrorEvent,
  type HtmlFrameHandle,
} from "@getpaseo/plugin/client/ui";
import { CDN_ORIGINS, DEFAULT_TITLE } from "../shared/protocol";
import { DEFAULT_SETTINGS, listGenerativeUiSettingsRpc, type GenerativeUiSettings } from "../shared/settings";
import {
  readWidgetStateRpc,
  writeWidgetStateRpc,
  type StoredWidgetState,
  type WidgetState,
} from "../shared/state";
import {
  composeFollowUp,
  initMessage,
  parseInbound,
  stateResultMessage,
  themeMessage,
  type WidgetInit,
  type WidgetTheme,
} from "./bridge";
import { loadSettings } from "./clientSettings";
import { buildWidgetDocument, fontPxOf, widgetTheme } from "./shell";
import { parseWidget, widgetKey } from "./widget";
import { Button, Dialog, DialogFooter, IconButton, Icon, KitProvider, Notice, height, mono, radius, space, type, useKit } from "./kit";
import { paletteKey } from "./kit/palette";

type Theme = PluginHostProps["theme"];
/** What a widget saved, without the time. */
type Saved = Pick<StoredWidgetState, "model" | "view"> | null;
type StateReader = (input: { key: string }) => Promise<{ ok: boolean; error: string | null; state: StoredWidgetState | null }>;
type StateWriter = (input: { key: string; state: WidgetState }) => Promise<{ ok: boolean; error: string | null }>;

/**
 * Saved states by widget, so a block that left the timeline and came back
 * shows its state at once instead of asking the daemon for it again.
 */
const states = new Map<string, Promise<Saved>>();
const STATES_KEEP = 128;

function forgetOldest(): void {
  const oldest = states.keys().next().value;
  if (states.size > STATES_KEEP && oldest !== undefined) states.delete(oldest);
}

function loadState(read: StateReader, key: string): Promise<Saved> {
  const cached = states.get(key);
  if (cached) return cached;
  const request = read({ key })
    .then((result) => {
      if (!result.ok) throw new Error(result.error || "未知错误");
      const state = result.state;
      return state ? { model: state.model, view: state.view } : null;
    })
    .catch((): Saved => {
      // A read that failed is not kept: the next time the block is shown it asks again.
      states.delete(key);
      return null;
    });
  states.set(key, request);
  forgetOldest();
  return request;
}

function rememberState(key: string, saved: Saved): void {
  states.set(key, Promise.resolve(saved));
  forgetOldest();
}

/** What the host says when the page inside the frame went wrong; null for what is not the widget's fault. */
function failureText(event: HtmlFrameErrorEvent): string | null {
  switch (event.type) {
    case "script":
      return `界面脚本出错：${event.message}`;
    case "navigation":
      return "界面试图跳转到别的页面，已拦下";
    case "load":
      return `界面加载失败：${event.message}`;
    default:
      return null;
  }
}

/**
 * One `paseo-ui` block: the model's fragment running in the host's sandboxed
 * frame, under a header that names it. Everything the fragment posts arrives
 * through `parseInbound` first, and a follow-up it asks for is shown to the
 * user before anything is sent to the agent.
 */
export function GenerativeUiBlock({ code, theme, agentId }: { code: string; theme: Theme; agentId?: string }) {
  const c = useKit();
  const paseo = usePaseo();
  const listSettings = useRpc(listGenerativeUiSettingsRpc);
  const readState = useRpc(readWidgetStateRpc);
  const writeState = useRpc(writeWidgetStateRpc);

  const widget = useMemo(() => parseWidget(code), [code]);
  const key = useMemo(() => widgetKey(agentId, code), [agentId, code]);

  // The theme as the host has it now. The host may hand over a fresh theme
  // object with the same colors, so what changed is told by these three.
  const colorsKey = paletteKey(theme.colors);
  const appearance = theme.appearance;
  const fontPx = fontPxOf(theme);
  const themeNow = useMemo<WidgetTheme>(() => widgetTheme(theme), [appearance, colorsKey, fontPx]);

  const [settings, setSettings] = useState<GenerativeUiSettings>(DEFAULT_SETTINGS);
  // What the widget saved before; the frame waits for it so it starts with it.
  const [state, setState] = useState<Saved>(null);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const [followUp, setFollowUp] = useState<{ prompt: string; title: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [sendFailure, setSendFailure] = useState<string | null>(null);
  const frame = useRef<HtmlFrameHandle>(null);
  /** The state the widget saved last, for the next follow-up. */
  const latest = useRef<Saved>(null);
  /** The theme the frame was last told; its document carries the first one. */
  const posted = useRef<WidgetTheme>(themeNow);

  useEffect(() => {
    let live = true;
    void Promise.all([loadSettings(listSettings), loadState(readState, key)]).then(([nextSettings, nextState]) => {
      if (!live) return;
      setSettings(nextSettings);
      setState(nextState);
      latest.current = nextState;
      setReady(true);
    });
    return () => {
      live = false;
    };
  }, [listSettings, readState, key]);

  useEffect(() => {
    if (posted.current === themeNow) return;
    posted.current = themeNow;
    frame.current?.postMessage(themeMessage(themeNow));
  }, [themeNow]);

  // The document is rebuilt for the widget, its state, or a retry. A theme
  // change is left out on purpose: it reaches the frame as a message, so the
  // widget keeps running instead of loading again. The theme read here is the
  // one current at the time of a build, which is what a frame that is about
  // to mount should start from.
  const frameDocument = useMemo(
    () => (widget ? buildWidgetDocument(widget.html, { ...themeNow, state, canFollowUp: agentId !== undefined, title: widget.title }) : ""),
    [widget, state, agentId, attempt],
  );
  const csp = useMemo(() => ({ resourceDomains: settings.allowCdn ? [...CDN_ORIGINS] : [] }), [settings.allowCdn]);

  const init = useRef<WidgetInit>({ ...themeNow, state, canFollowUp: agentId !== undefined, title: widget?.title ?? DEFAULT_TITLE });
  init.current = { ...themeNow, state, canFollowUp: agentId !== undefined, title: widget?.title ?? DEFAULT_TITLE };
  const sendInit = useCallback(() => {
    frame.current?.postMessage(initMessage(init.current));
  }, []);

  const send = useCallback(async (prompt: string, title: string) => {
    if (agentId === undefined) return;
    setSending(true);
    setSendFailure(null);
    try {
      await paseo.agents
        .ref(agentId)
        .send(composeFollowUp(prompt, title, latest.current?.model ?? null), { activeTurnBehavior: "queue" });
      setFollowUp(null);
    } catch (error) {
      setSendFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }, [agentId, paseo]);

  const onMessage = useCallback((value: unknown) => {
    const message = parseInbound(value);
    if (!message) return;
    if (message.type === "hello") {
      sendInit();
      return;
    }
    if (message.type === "open-external") {
      void openExternalUrl(message.href).catch(() => {});
      return;
    }
    if (message.type === "state-write") {
      void writeState({ key, state: message.state })
        .then((result) => {
          frame.current?.postMessage(stateResultMessage(message.id, result.ok, result.error));
          if (result.ok) {
            latest.current = message.state;
            rememberState(key, message.state);
          }
        })
        .catch(() => {
          frame.current?.postMessage(stateResultMessage(message.id, false, "保存状态失败"));
        });
      return;
    }
    const title = message.title || widget?.title || DEFAULT_TITLE;
    if (settings.confirmFollowUp) {
      setSendFailure(null);
      setFollowUp({ prompt: message.prompt, title });
      return;
    }
    void send(message.prompt, title);
  }, [key, send, sendInit, settings.confirmFollowUp, widget, writeState]);

  const onError = useCallback((event: HtmlFrameErrorEvent) => {
    const text = failureText(event);
    if (text) setFailure(text);
  }, []);

  const retry = useCallback(() => {
    setFailure(null);
    setAttempt((current) => current + 1);
  }, []);

  if (!widget) return null;

  return (
    <KitProvider theme={theme}>
      <View style={{ borderWidth: 1, borderColor: c.line, borderRadius: radius.card, backgroundColor: c.surface, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, paddingRight: space.xs, height: height.md }}>
          <Icon name="AppWindow" size={14} color={c.muted} />
          <Text numberOfLines={1} style={{ ...type.small, fontWeight: "600", color: c.muted, flex: 1 }}>
            {widget.title}
          </Text>
          <IconButton
            icon="Code"
            label={showSource ? "收起源码" : "查看源码"}
            active={showSource}
            onPress={() => setShowSource((open) => !open)}
          />
        </View>
        {failure ? (
          <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
            <Notice tone="warning" action={<Button size="sm" label="重试" onPress={retry} />}>
              {failure}
            </Notice>
          </View>
        ) : null}
        {showSource ? (
          <ScrollView style={{ maxHeight: 320, borderTopWidth: 1, borderTopColor: c.line }} contentContainerStyle={{ padding: space.md }}>
            <Text selectable style={{ ...mono, ...type.small, color: c.text }}>
              {code}
            </Text>
          </ScrollView>
        ) : null}
        {ready ? (
          <HtmlFrame
            key={attempt}
            ref={frame}
            html={frameDocument}
            csp={csp}
            autoHeight={{ min: 80, max: 1400 }}
            onMessage={onMessage}
            onError={onError}
            onLoad={sendInit}
            testID="generative-ui-frame"
          />
        ) : (
          <View style={{ height: 80, alignItems: "center", justifyContent: "center" }}>
            <Loading />
          </View>
        )}
      </View>
      <Dialog
        open={followUp !== null}
        onOpenChange={(open) => {
          if (!open) setFollowUp(null);
        }}
        title={followUp?.title || "界面想向智能体发一条消息"}
        icon="Send"
        footer={(close) => (
          <DialogFooter>
            <Button tone="ghost" label="取消" onPress={close} />
            <Button
              tone="primary"
              label="发送"
              busy={sending}
              onPress={() => {
                if (followUp) void send(followUp.prompt, followUp.title);
              }}
            />
          </DialogFooter>
        )}
      >
        <Text selectable style={{ ...type.body, color: c.text }}>
          {followUp?.prompt}
        </Text>
        {latest.current?.model !== null && latest.current?.model !== undefined ? (
          <Text style={{ ...type.small, color: c.muted, marginTop: space.sm }}>同时带上界面保存的状态</Text>
        ) : null}
        {sendFailure ? (
          <View style={{ marginTop: space.sm }}>
            <Notice
              tone="danger"
              action={
                <Button
                  size="sm"
                  label="重试"
                  onPress={() => {
                    if (followUp) void send(followUp.prompt, followUp.title);
                  }}
                />
              }
            >
              {`发送失败：${sendFailure}`}
            </Notice>
          </View>
        ) : null}
      </Dialog>
    </KitProvider>
  );
}

/** A `paseo-ui` block still being written: the frame waits for the closing fence. */
export function WidgetPlaceholder({ theme }: { theme: Theme }) {
  return (
    <KitProvider theme={theme}>
      <View style={{ paddingVertical: space.sm }}>
        <Notice tone="info" announce={false}>
          正在生成界面…
        </Notice>
      </View>
    </KitProvider>
  );
}
