import { createElement, useEffect, useRef, useState, type ReactElement } from "react";
import { alpha, useKit, type Palette } from "./kit";
import { browserPoll } from "./poll";

export type BrowserHttpResult = {
  status: number;
  json?: unknown;
  bytes?: string;
  contentType?: string;
};

export type BrowserRpc = {
  open(input: { viewerId: string; workspaceId: string }): Promise<{ leaseId: string }>;
  close(input: { leaseId: string; viewerId?: string }): Promise<{ closed: boolean }>;
  http(input: {
    leaseId: string;
    connectionId: string | null;
    path: string;
    method: "GET" | "POST";
    body?: unknown;
  }): Promise<BrowserHttpResult>;
};

type FrameElement = {
  contentWindow: { postMessage(message: unknown, targetOrigin: string): void } | null;
};
type BrowserWindow = {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
};
type BrowserDocument = {
  hidden: boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};
type BrowserNavigator = {
  userActivation?: { isActive?: boolean };
  clipboard?: { writeText(text: string): Promise<void> };
};
type BrowserGlobals = {
  window: BrowserWindow;
  document: BrowserDocument;
  navigator: BrowserNavigator;
  crypto?: { randomUUID?: () => string };
};

const globals = () => globalThis as unknown as BrowserGlobals;

function randomUuid(): string {
  const found = globals().crypto?.randomUUID?.();
  if (found) return found;
  const bytes = new Uint8Array(16);
  const cryptoApi = (globalThis as unknown as { crypto?: { getRandomValues?: (value: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function randomChannel(): string {
  return `remote-browser-${randomUuid()}`;
}

function errorText(value: unknown, fallback: string): string {
  if (value instanceof Error && value.message) return value.message;
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return fallback;
}

function themeVariables(palette: Palette): Record<string, string> {
  return {
    "--rb-page": palette.bg,
    "--rb-sidebar": palette.sunken,
    "--rb-card": palette.surface,
    "--rb-sunken": palette.sunken,
    "--rb-line": palette.line,
    "--rb-line-strong": palette.lineStrong,
    "--rb-text": palette.text,
    "--rb-muted": palette.muted,
    "--rb-hover": palette.hover,
    "--rb-selected": palette.selectedWash,
    "--rb-brand": palette.brand,
    "--rb-brand-text": palette.brandText,
    "--rb-accent": palette.accent,
    "--rb-success": palette.success,
    "--rb-warning": palette.warning,
    "--rb-danger": palette.danger,
    "--rb-shadow": `0 18px 55px ${alpha(palette.text, 0.22)}`,
    "--rb-shadow-sm": `0 4px 14px ${alpha(palette.text, 0.16)}`,
    "--rb-backdrop": alpha(palette.bg, 0.9),
    "--rb-overlay": alpha(palette.bg, 0.95),
    "--rb-focus": `0 0 0 1px ${palette.accent}`,
  };
}

const STYLE = `
<style id="remote-browser-layout">
html,body{height:100%;min-height:0;overflow:hidden}
body{display:grid;grid-template-columns:190px minmax(0,1fr);grid-template-rows:52px minmax(0,1fr) 26px;background:var(--rb-page);color:var(--rb-text);font-size:12px;margin:0}
body>header{display:none}
button{cursor:pointer;border:1px solid var(--rb-line);border-radius:6px;background:var(--rb-card);color:var(--rb-text);padding:8px 11px;font:inherit}
button:hover{background:var(--rb-hover)}
button:disabled{opacity:.45;cursor:default}
button.primary{background:var(--rb-brand);border-color:var(--rb-brand);color:var(--rb-brand-text)}
input,textarea{font:inherit}
dialog{border:1px solid var(--rb-line-strong);border-radius:10px;background:var(--rb-card);color:var(--rb-text);padding:20px;box-shadow:var(--rb-shadow);max-width:650px;width:calc(100% - 40px);max-height:80vh}
dialog::backdrop{background:var(--rb-backdrop)}
dialog h2{font-size:16px;margin-top:0}
dialog p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7}
dialog pre{white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.65 ui-monospace,monospace;max-height:50vh;overflow:auto;color:var(--rb-text);background:var(--rb-sunken);padding:10px;border-radius:6px}
.dialogbuttons{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
.dialogbuttons button{min-width:80px}
.tabbar{grid-column:1;grid-row:1/4;display:flex;flex-direction:column;align-items:stretch;min-height:0;padding:12px 8px 8px;gap:8px;border:0;border-right:1px solid var(--rb-line);background:var(--rb-sidebar)}
.tabbar:before{content:'浏览器标签';font-size:11px;color:var(--rb-muted);padding:2px 8px 8px}
#tabs{display:flex;flex-direction:column;flex:1;min-height:0;gap:4px;overflow-y:auto;overflow-x:hidden;width:100%;scrollbar-width:thin}
.tab{flex-shrink:0;min-width:0;max-width:none;width:100%;border:0;border-radius:6px;background:transparent;overflow:hidden}
.tab.active{background:var(--rb-selected);border:0}
.tab .select{padding:10px 8px;font-size:12px;color:var(--rb-muted);border:0;background:transparent;text-align:left;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.tab.active .select{color:var(--rb-text)}
.tab .close{padding:10px 8px;font-size:16px;color:var(--rb-muted);border:0;background:transparent}
.tab .close:hover{background:var(--rb-hover)}
.tabbar>.add{width:100%;align-self:stretch;text-align:left;font-size:12px;border:0;background:transparent;padding:10px;color:var(--rb-muted)}
.tabbar>.add:hover{background:var(--rb-hover)}
.toolbar{grid-column:2;grid-row:1;display:flex;flex-wrap:nowrap;gap:4px;padding:8px 12px;border-bottom:1px solid var(--rb-line);background:var(--rb-card);min-width:0;align-items:center}
.toolbar .nav{border:0;background:transparent;color:var(--rb-muted);padding:6px 8px;font-size:18px}
.toolbar .address{order:0;flex:1;flex-basis:auto;min-width:50px;border:0;border-radius:999px;background:var(--rb-sunken);color:var(--rb-text);padding:10px 14px;font-size:13px}
.toolbar .address:focus{outline:none;box-shadow:var(--rb-focus), var(--rb-shadow-sm)}
.toolbar #go{background:transparent;border:0;color:var(--rb-muted);padding:6px 8px}
.toolbar #browserTools{border:0;background:transparent;color:var(--rb-text);font-size:20px;padding:2px 8px;border-radius:999px}
.toolbar #browserTools[aria-expanded="true"]{background:var(--rb-selected)}
.workspace{grid-column:2;grid-row:2;display:block;position:relative;padding:0;gap:0;min-height:0;overflow:hidden}
.browser{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;border:0;border-radius:0;box-shadow:none;background:var(--rb-page)}
.browser>.caption{display:none}
.surface{flex:1;display:flex;align-items:center;justify-content:center;min-height:0;overflow:hidden;background:var(--rb-page)}
#screen{width:auto;height:auto;min-height:0;max-width:100%;max-height:100%;flex:0 1 auto}
.workspace>aside{position:absolute;right:0;top:0;bottom:0;z-index:15;width:270px;max-height:none;padding:14px;display:none;background:var(--rb-card);border-left:1px solid var(--rb-line);box-shadow:var(--rb-shadow);overflow-y:auto;color:var(--rb-muted);font-size:11px;line-height:1.8}
.workspace>aside[data-open="true"]{display:block}
.workspace aside .box{background:var(--rb-card);border:1px solid var(--rb-line);border-radius:8px;padding:14px;margin-bottom:12px}
.workspace aside .box .label{display:none}
.workspace aside .box h2{color:var(--rb-text);font-size:12px;margin:0 0 10px}
.workspace aside .box b{color:var(--rb-text)}
.workspace aside .box button{min-width:0}
.help{color:var(--rb-muted);font-size:10px;margin-top:8px}
.history{font-size:10px;color:var(--rb-muted);margin-top:8px;line-height:1.7}
.history div{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#activity{margin-top:8px;color:var(--rb-success)}
#message{color:var(--rb-warning);min-height:20px;font-size:11px;line-height:1.5;margin-bottom:12px}
.entry{width:100%;background:var(--rb-page);border:1px solid var(--rb-line);color:var(--rb-text);border-radius:6px;padding:9px;outline:none}
.connectbar{position:fixed;left:calc(50% + 95px);top:50%;transform:translate(-50%,-50%);width:min(620px,calc(100vw - 240px));max-height:85vh;overflow:auto;z-index:10;margin:0;background:var(--rb-card);border:1px solid var(--rb-line-strong);box-shadow:var(--rb-shadow);padding:20px;gap:14px;border-radius:10px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;color:var(--rb-text)}
.connectbar .connectactions{flex-wrap:wrap;display:flex;gap:7px}
.connectbar #connectionTitle{font-size:18px;color:var(--rb-text)}
.connectbar #connectionMessage{font-size:12px;line-height:1.7}
body[data-browser-connected="true"]>.connectbar{display:none}
.footer{grid-column:2;grid-row:3;padding:4px 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:var(--rb-sunken);color:var(--rb-muted);border-top:1px solid var(--rb-line);font-size:10px}
.browser-session-actions{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}
.browser-session-actions button{font-size:11px;flex:1;white-space:nowrap}
.download{display:flex;justify-content:space-between;gap:5px;margin-top:6px;align-items:center}
.download span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--rb-text)}
.download button{flex:0 0 auto;white-space:nowrap;min-width:72px}
#overlay{z-index:1;background:var(--rb-overlay);color:var(--rb-muted);font-size:12px}
#source,#lab{display:none!important}
@media(max-width:650px){body{grid-template-columns:120px minmax(0,1fr)}.tabbar{padding:10px 4px}.tab .select{font-size:11px}.toolbar{padding:6px 6px;gap:2px}.toolbar .nav{padding:6px}.toolbar #go{display:none}.connectbar{left:50%;width:min(360px,calc(100vw - 24px));padding:16px;gap:10px}.workspace>aside{width:min(270px,100%)}}
</style>`;

const BOOTSTRAP = (channel: string) => `<script>
(() => {
  const channel = ${JSON.stringify(channel)}, pending = new Map();
  let sequence = 0, events;
  const ask = (request) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("浏览器面板请求超时")); }, 115000);
    pending.set(id, { resolve, reject, timer });
    parent.postMessage({ channel, id, request }, "*");
  });
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.channel !== channel) return;
    const value = event.data;
    if (value.theme) {
      for (const [name, color] of Object.entries(value.theme)) document.documentElement.style.setProperty(name, color);
      return;
    }
    if (value.event) {
      if (events && !events.closed) events.emit(value.event, value.value);
      return;
    }
    const item = pending.get(value.id);
    if (!item) return;
    pending.delete(value.id);
    clearTimeout(item.timer);
    value.error ? item.reject(new Error(value.error)) : item.resolve(value.result);
  });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: (text) => ask({ kind: "clipboard-write", text: String(text) }) } });
  window.fetch = async (path, options = {}) => {
    if (path === "/frame-ack") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    const headers = new Headers(options.headers);
    const value = await ask({
      path: String(path),
      method: options.method || "GET",
      body: options.body ? JSON.parse(options.body) : undefined,
      connectionId: headers.get("X-Browser-Connection") || null,
    });
    const bytes = value.bytes ? Uint8Array.from(atob(value.bytes), (c) => c.charCodeAt(0)) : JSON.stringify(value.json);
    return new Response(bytes, { status: value.status, headers: { "Content-Type": value.contentType || "application/json" } });
  };
  window.EventSource = class {
    constructor() {
      events = this;
      this.listeners = new Map();
      this.closed = false;
      parent.postMessage({ channel, ready: true }, "*");
    }
    addEventListener(name, handler) {
      const list = this.listeners.get(name) || [];
      list.push(handler);
      this.listeners.set(name, list);
    }
    emit(name, value) {
      if (name === "state") {
        document.body.dataset.browserConnected = String(value.status === "connected");
        const downloads = JSON.stringify(value.downloads || []);
        if (downloads !== this.downloadsKey) {
          this.downloadsKey = downloads;
          this.emit("downloads", value.downloads || []);
        }
        const key = JSON.stringify([value.connection, value.tabs, value.targetId, value.generation, value.toolCount]);
        const activity = JSON.stringify([value.aiPaused, value.activeTool, value.history]);
        if (key === this.stateKey) {
          if (activity === this.activityKey) return;
          name = "activity";
        }
        this.stateKey = key;
        this.activityKey = activity;
      }
      for (const handler of this.listeners.get(name) || []) handler({ data: JSON.stringify(value) });
    }
    close() { this.closed = true; }
  };
  addEventListener("DOMContentLoaded", () => {
    document.querySelector("#lab")?.remove();
    const footer = document.querySelector(".footer");
    if (footer) footer.textContent = "画面与操作来自运行 Paseo 的这台电脑，网站登录状态保存在这台电脑上。";
  });
})();
</script>`;

const SETUP = `<script>
(() => {
  addEventListener("DOMContentLoaded", () => {
    const toolbar = document.querySelector(".toolbar");
    const aside = document.querySelector(".workspace>aside");
    const tabs = document.querySelector("#tabs");
    if (!toolbar || !aside || !tabs) return;
    tabs.setAttribute("aria-orientation", "vertical");
    const add = document.querySelector("#newTab");
    if (add) add.textContent = "\\uFF0B \\u65B0\\u5EFA\\u6807\\u7B7E\\u9875";
    aside.id = "browser-tool-panel";
    aside.setAttribute("aria-label", "浏览器工具与连接");
    const toggle = document.createElement("button");
    toggle.id = "browserTools";
    toggle.textContent = "\\u22EE";
    toggle.title = "浏览器工具与连接";
    toggle.setAttribute("aria-label", "浏览器工具与连接");
    toggle.setAttribute("aria-controls", aside.id);
    toggle.setAttribute("aria-expanded", "false");
    const setOpen = (open) => {
      aside.dataset.open = String(open);
      toggle.setAttribute("aria-expanded", String(open));
    };
    toggle.onclick = () => setOpen(aside.dataset.open !== "true");
    toolbar.append(toggle);
    const box = document.createElement("section");
    box.className = "box";
    const title = document.createElement("h2");
    title.textContent = "连接与操作";
    box.append(title);
    const actions = document.createElement("div");
    actions.className = "browser-session-actions";
    for (const id of ["pause", "reconnect", "disconnect"]) {
      const button = document.getElementById(id);
      if (button) actions.append(button);
    }
    box.append(actions);
    aside.prepend(box);
    addEventListener("keydown", (event) => {
      if (event.key === "Escape" && aside.dataset.open === "true") {
        setOpen(false);
        toggle.focus();
      }
    });
  });
})();
</script>`;

function wrapViewerHtml(html: string, channel: string, variables: Record<string, string>): string {
  const root = Object.entries(variables).map(([name, value]) => `${name}:${value}`).join(";");
  const style = `<style>:root{${root}}</style>` + STYLE;
  return html
    .replace("</head>", style + "</head>")
    .replace("<script>", BOOTSTRAP(channel) + "<script>")
    .replace("</body>", SETUP + "</body>");
}

type BrowserFrame = { sequence: number; targetId?: string; generation?: number };
type BrowserPanelState = {
  status?: string;
  connectionId: string | null;
  targetId?: string | null;
  generation?: number;
  connection?: { status?: string; message?: string } | null;
  tabs?: { targetId: string; title?: string; url?: string; canBack?: boolean; canForward?: boolean }[];
};
type PollResult = { version: number; state: BrowserPanelState; frame?: BrowserFrame | null };
type FrameData = {
  channel?: string;
  ready?: boolean;
  id?: unknown;
  request?: { kind?: unknown; text?: unknown; path?: unknown; method?: unknown; body?: unknown; connectionId?: unknown };
};
type FrameMessage = { source?: unknown; data?: FrameData };

export function WebBrowserView({
  workspaceId,
  hostLabel,
  rpc,
  onReady,
  onError,
}: {
  workspaceId: string;
  hostLabel: string;
  rpc: BrowserRpc;
  onReady(): void;
  onError(message: string): void;
}): ReactElement {
  const palette = useKit();
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const callbacksRef = useRef({ onReady, onError });
  callbacksRef.current = { onReady, onError };
  const iframe = useRef<FrameElement | null>(null);
  const [content, setContent] = useState<{ channel: string; html: string } | null>(null);
  const themeKey = JSON.stringify(themeVariables(palette));

  useEffect(() => {
    if (content) {
      const frame = iframe.current;
      frame?.contentWindow?.postMessage({ channel: content.channel, theme: themeVariables(paletteRef.current) }, "*");
    }
  }, [content?.channel, themeKey]);

  useEffect(() => {
    const g = globals();
    let alive = true;
    let leaseId: string | undefined;
    let released = false;
    let polling: ReturnType<typeof browserPoll<PollResult>> | undefined;
    const channel = randomChannel();
    const viewerId = randomUuid();
    let ready = false;
    let after = 0;
    let connectionId: string | null = null;

    const send = (value: unknown) => {
      iframe.current?.contentWindow?.postMessage({ channel, ...(value as Record<string, unknown>) }, "*");
    };
    const release = (id: string) => {
      if (released) return;
      released = true;
      void rpcRef.current.close({ leaseId: id, viewerId }).catch(() => undefined);
    };
    const fail = (value: unknown) => {
      if (!alive) return;
      polling?.stop();
      setContent(null);
      callbacksRef.current.onError(errorText(value, "远程浏览器连接未完成"));
    };
    const onFrameMessage = (event: FrameMessage) => {
      void (async () => {
        const frame = iframe.current;
        if (!frame || event.source !== frame.contentWindow || event.data?.channel !== channel) return;
        const data = event.data!;
        if (data.ready === true) {
          ready = true;
          after = 0;
          polling?.wake();
          return;
        }
        if (!Number.isInteger(data.id)) return;
        const id = data.id as number;
        const request = data.request ?? {};
        try {
          if (!alive || !leaseId || released) throw new Error("远程浏览器面板已关闭，请重新打开");
          if (request.kind === "clipboard-write") {
            if (typeof request.text !== "string" || request.text.length > 1_000_000) throw new Error("复制内容过大");
            // The page comes from this computer and may write the clipboard only
            // right after the person acted in the panel.
            if (!g.navigator.userActivation?.isActive) throw new Error("只有在浏览器面板里操作复制时才能写入剪贴板");
            if (!g.navigator.clipboard) throw new Error("当前环境不支持写入剪贴板");
            await g.navigator.clipboard.writeText(request.text);
            send({ id, result: { ok: true } });
            return;
          }
          const output = await rpcRef.current.http({
            leaseId,
            connectionId: typeof request.connectionId === "string" && request.connectionId ? request.connectionId : null,
            path: typeof request.path === "string" ? request.path : "",
            method: request.method === "POST" ? "POST" : "GET",
            ...(request.body === undefined ? {} : { body: request.body }),
          }).catch((value) => {
            fail(value);
            throw value;
          });
          if (!alive || released) throw new Error("远程浏览器面板已关闭");
          send({ id, result: output });
        } catch (value) {
          send({ id, error: errorText(value, "浏览器操作失败") });
        }
      })();
    };
    const onMessageEvent = (event: unknown) => onFrameMessage(event as FrameMessage);
    const wake = () => polling?.wake();
    g.window.addEventListener("message", onMessageEvent);
    g.window.addEventListener("focus", wake);
    g.document.addEventListener("visibilitychange", wake);

    void (async () => {
      try {
        const opened = await rpcRef.current.open({ viewerId, workspaceId });
        leaseId = opened.leaseId;
        if (!alive) {
          release(leaseId);
          return;
        }
        const viewer = await rpcRef.current.http({
          leaseId,
          connectionId: null,
          path: "/bridge-viewer",
          method: "GET",
        });
        const html = (viewer.json as { html?: string } | undefined)?.html;
        if (!html) throw new Error("浏览器组件未能加载，请重新安装插件");
        if (!alive) {
          release(leaseId);
          return;
        }
        setContent({
          channel,
          html: wrapViewerHtml(html, channel, themeVariables(paletteRef.current)),
        });
        const activeLease = leaseId;
        polling = browserPoll<PollResult>(
          async () => {
            if (!alive || released) throw new Error("远程浏览器面板已关闭");
            if (!ready) return;
            const result = await rpcRef.current.http({
              leaseId: activeLease,
              connectionId: null,
              path: `/poll?after=${after}&connectionId=${connectionId || ""}`,
              method: "GET",
            });
            if (!alive || released) throw new Error("远程浏览器面板已关闭");
            return result.json as PollResult;
          },
          (value) => {
            if (!alive) return;
            send({ event: "state", value: value.state });
            if (value.state.connectionId !== connectionId) after = 0;
            connectionId = value.state.connectionId;
            const frame = value.frame;
            if (frame && frame.sequence > after) {
              after = frame.sequence;
              send({ event: "frame", value: frame });
            }
          },
          (value) => fail(value),
          () => !g.document.hidden,
        );
        polling.wake();
        callbacksRef.current.onReady();
      } catch (value) {
        fail(value);
      }
    })();

    return () => {
      alive = false;
      polling?.stop();
      g.window.removeEventListener("message", onMessageEvent);
      g.window.removeEventListener("focus", wake);
      g.document.removeEventListener("visibilitychange", wake);
      if (leaseId) release(leaseId);
    };
    // Reconnect only when the workspace changes; the RPC and callbacks are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  if (!content) return createElement("div", { style: { flex: 1, minHeight: 0 } });
  return createElement("div", {
    style: { flex: 1, minHeight: 0, display: "flex" },
    children: createElement("iframe", {
      ref: iframe,
      title: `远程浏览器 · ${hostLabel}`,
      sandbox: "allow-scripts allow-downloads allow-forms allow-modals",
      srcDoc: content.html,
      style: { width: "100%", height: "100%", flex: 1, border: 0, background: palette.bg },
    }),
  });
}
