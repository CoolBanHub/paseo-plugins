import { spawn, type ChildProcess } from "node:child_process";
import { readFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { browserRuntimePath, type RemoteBrowserHttpOutput } from "../shared/contracts.ts";

/** A lease nobody touches (no panel poll, no AI command) for this long releases the helper. */
const IDLE_MS = 15 * 60_000;
/** Old per-lease helper directories (downloads, uploads) are removed after this. */
const STALE_HOME_MS = 7 * 24 * 3600_000;

function withTimeout(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), milliseconds);
  timer.unref();
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return controller.signal;
}

type Lease = { id: string; workspaceId: string; touched: number; viewers: Set<string>; agent: boolean };
type RemoteBrowserRuntimeOptions = {
  /** The `runtime/` directory inside the plugin installation (resolved fresh on each start). */
  runtimeDirectory: () => string;
  /** Where the Host's sign-in identities and per-lease runtime state live. */
  data: string;
  /** Called when an AI session asks the on-screen workspace to show its panel. */
  changed?: (workspaceId: string, requestId: string) => void;
  now?: () => number;
  spawn?: typeof spawn;
  fetch?: typeof fetch;
};

export class RemoteBrowserRuntime {
  private readonly options: RemoteBrowserRuntimeOptions;
  private lease?: Lease;
  private child?: ChildProcess;
  private closing?: Promise<void>;
  private disposed = false;
  private boot?: Promise<{ origin: string; token: string }>;
  private timer: ReturnType<typeof setInterval>;
  private panelRequest?: { id: string; workspaceId: string; at: number };

  constructor(options: RemoteBrowserRuntimeOptions) {
    this.options = options;
    this.timer = setInterval(() => {
      if (this.lease && this.now() - this.lease.touched > IDLE_MS) void this.close();
    }, 5000);
    this.timer.unref();
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private fetchHelper(
    session: { origin: string; token: string },
    path: string,
    init: RequestInit & { headers?: Record<string, string> },
  ) {
    const url = session.origin + path;
    const requestInit: RequestInit = {
      ...init,
      redirect: "error",
      headers: { ...init.headers, "X-Browser-Session": session.token },
    };
    return (this.options.fetch ?? fetch)(url, requestInit);
  }

  private check(id: string) {
    if (this.disposed || !this.lease || this.lease.id !== id) {
      throw new Error("浏览器连接已结束，请在当前工作区重新打开远程浏览器");
    }
    this.lease.touched = this.now();
    return this.lease;
  }

  /** A panel joins the workspace's browser, or opens it. */
  open(viewerId: string, workspaceId: string) {
    const lease = this.acquire(workspaceId);
    lease.viewers.add(viewerId);
    return lease.id;
  }

  /** An AI session opens or adopts the workspace's browser; it then outlives the panels until idle or closed. */
  openForAgent(workspaceId: string) {
    const lease = this.acquire(workspaceId);
    lease.agent = true;
    return lease.id;
  }

  private acquire(workspaceId: string) {
    if (this.disposed) throw new Error("远程浏览器组件已关闭");
    if (this.closing) throw new Error("浏览器正在断开，请稍后重试");
    if (this.lease && this.lease.workspaceId !== workspaceId) {
      throw new Error("这台电脑的浏览器正在另一个工作区使用，请先在那边关闭远程浏览器，或让那边的 AI 关闭浏览器");
    }
    this.lease ??= {
      id: randomUUID(),
      workspaceId,
      touched: this.now(),
      viewers: new Set(),
      agent: false,
    };
    this.lease.touched = this.now();
    return this.lease;
  }

  /** A panel leaves (all panels when `viewerId` is absent); the browser stays while an AI session or another panel holds it. */
  async release(id: string, viewerId?: string) {
    const lease = this.lease;
    if (!lease || lease.id !== id) return;
    if (viewerId) lease.viewers.delete(viewerId);
    else lease.viewers.clear();
    if (!lease.viewers.size && !lease.agent) await this.close(id);
  }

  /** Asks this workspace's on-screen window to show the remote browser panel. */
  requestPanel(workspaceId: string) {
    const request = { id: randomUUID(), workspaceId, at: this.now() };
    this.panelRequest = request;
    this.options.changed?.(workspaceId, request.id);
  }

  pendingPanelRequest() {
    const value = this.panelRequest;
    return value && this.now() - value.at < 60_000
      ? { id: value.id, workspaceId: value.workspaceId }
      : null;
  }

  private async start(id: string) {
    this.check(id);
    if (!this.boot) {
      const runtimeDirectory = this.options.runtimeDirectory();
      const home = join(this.options.data, id);
      this.boot = (async () => {
        const nodeMajor = Number(process.versions.node.split(".")[0]);
        if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
          throw new Error(`远程浏览器需要 Node 24 或更新版本（当前 ${process.versions.node}），请升级 Paseo`);
        }
        void this.pruneHomes(id);
        await mkdir(home, { recursive: true, mode: 0o700 });
        this.check(id);
        const entry = join(runtimeDirectory, "src", "server.mjs");
        await readFile(entry);
        this.check(id);
        const env: NodeJS.ProcessEnv = {
          ELECTRON_RUN_AS_NODE: "1",
          REMOTE_BROWSER_HOME: home,
          REMOTE_BROWSER_PORT: "0",
          REMOTE_BROWSER_PACKAGED: "1",
          REMOTE_BROWSER_DEDICATED_PROFILE: join(this.options.data, "dedicated-profile"),
          REMOTE_BROWSER_CHROME_PROFILES: join(this.options.data, "chrome-profiles"),
          REMOTE_BROWSER_EGO_PROFILES: join(this.options.data, "ego-profiles"),
        };
        for (const key of [
          "PATH", "HOME", "USER", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES",
          "SystemRoot", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP", "DISPLAY", "XDG_CONFIG_HOME",
          "REMOTE_BROWSER_PROFILE", "REMOTE_BROWSER_CHROME",
        ]) {
          if (process.env[key]) env[key] = process.env[key];
        }
        const child = (this.options.spawn ?? spawn)(process.execPath, [entry], {
          env,
          cwd: runtimeDirectory,
          stdio: ["ignore", "pipe", "ignore", "ipc"],
        });
        this.child = child;
        child.once("exit", () => {
          if (this.child === child) void this.close(id);
        });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("浏览器组件启动超时")), 15000);
          const lines = createInterface({ input: child.stdout! });
          const fail = () => {
            clearTimeout(timer);
            reject(new Error("浏览器组件未能启动，请重新安装插件或更新 Paseo"));
          };
          child.once("error", fail);
          child.once("exit", fail);
          lines.once("line", () => {
            clearTimeout(timer);
            lines.close();
            resolve();
          });
        });
        this.check(id);
        const session = JSON.parse(await readFile(join(home, "agent-session.json"), "utf8")) as {
          origin: string;
          token: string;
        };
        this.check(id);
        const url = new URL(session.origin);
        if (
          url.protocol !== "http:" ||
          url.hostname !== "127.0.0.1" ||
          !/^\d+$/.test(url.port) ||
          !/^[a-f0-9]{48}$/.test(session.token)
        ) {
          throw new Error("浏览器组件连接无效");
        }
        return session;
      })();
      this.boot.catch(() => {
        if (this.lease?.id === id) void this.close();
      });
    }
    return this.boot;
  }

  async request(
    id: string,
    path: string,
    method: "GET" | "POST",
    body: unknown,
    connectionId: string | null,
    signal?: AbortSignal,
  ): Promise<RemoteBrowserHttpOutput> {
    const target = browserRuntimePath(path, method);
    this.check(id);
    const session = await this.start(id);
    this.check(id);
    const response = await this.fetchHelper(session, target, {
      method,
      signal: withTimeout(signal, 100_000),
      headers: { "Content-Type": "application/json", "X-Browser-Connection": connectionId || "" },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    this.check(id);
    const contentType = response.headers.get("Content-Type") || "application/octet-stream";
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 24 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("文件超过单次传输大小，请在运行 Paseo 的这台电脑上处理");
        }
        chunks.push(chunk.value);
      }
    }
    const bytes = Buffer.concat(chunks);
    this.check(id);
    if (contentType.includes("application/json")) {
      return { status: response.status, json: JSON.parse(bytes.toString("utf8")), contentType };
    }
    return { status: response.status, bytes: bytes.toString("base64"), contentType };
  }

  /** The sign-in identities the computer's own Chrome and Ego have, by name; Chrome's first is the AI profile ("默认"). */
  profiles() {
    return remoteBrowserProfiles(this.options.data);
  }

  private async pruneHomes(current: string) {
    const entries = await readdir(this.options.data).catch(() => [] as string[]);
    for (const name of entries) {
      if (name === current || !/^[0-9a-f-]{36}$/.test(name)) continue;
      const path = join(this.options.data, name);
      const info = await stat(path).catch(() => null);
      if (info?.isDirectory() && this.now() - info.mtimeMs > STALE_HOME_MS) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  currentLease() {
    return this.lease ? { id: this.lease.id, workspaceId: this.lease.workspaceId } : null;
  }

  async close(id?: string) {
    if (this.closing) return this.closing;
    if (id && this.lease?.id !== id) return;
    const child = this.child;
    this.child = undefined;
    this.lease = undefined;
    this.boot = undefined;
    this.panelRequest = undefined;
    const closing = (async () => {
      if (!child || child.exitCode !== null || child.signalCode) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 5000);
          timer.unref();
          void exited.then(() => clearTimeout(timer));
        }),
      ]);
    })();
    this.closing = closing;
    try {
      await closing;
    } finally {
      if (this.closing === closing) this.closing = undefined;
    }
  }

  async dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    await this.close();
  }
}

/** The sign-in identities kept under the plugin's data directory, by name; Chrome's first is the AI profile ("默认"). */
export async function remoteBrowserProfiles(data: string): Promise<{ chrome: string[]; ego: string[] }> {
  const names = (directory: string) =>
    readdir(join(data, directory), { withFileTypes: true }).then(
      (entries) => entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort(),
      () => [] as string[],
    );
  const chromeDefault = await stat(join(data, "dedicated-profile")).then(() => ["默认"], () => [] as string[]);
  return { chrome: [...chromeDefault, ...await names("chrome-profiles")], ego: await names("ego-profiles") };
}
