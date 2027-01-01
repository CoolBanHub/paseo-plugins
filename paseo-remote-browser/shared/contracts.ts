import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const leaseId = z.string().uuid();
const connectionId = z.string().uuid();

export const remoteBrowserOpenRpc = defineRpc({
  name: "remote-browser.open",
  input: z.object({
    viewerId: z.string().uuid(),
    workspaceId: z.string().min(1).max(256),
  }).strict(),
  output: z.object({ leaseId: z.string().uuid() }).strict(),
});

export const remoteBrowserCloseRpc = defineRpc({
  name: "remote-browser.close",
  input: z.object({
    leaseId,
    viewerId: z.string().uuid().optional(),
  }).strict(),
  output: z.object({ closed: z.boolean() }).strict(),
});

export const remoteBrowserHttpOutput = z.object({
  status: z.number().int(),
  json: z.unknown().optional(),
  bytes: z.string().optional(),
  contentType: z.string().optional(),
}).strict();
export type RemoteBrowserHttpOutput = z.infer<typeof remoteBrowserHttpOutput>;

export const remoteBrowserHttpRpc = defineRpc({
  name: "remote-browser.http",
  input: z.object({
    leaseId,
    connectionId: connectionId.nullable(),
    path: z.string().min(1).max(2048),
    method: z.enum(["GET", "POST"]),
    body: z.unknown().optional(),
  }).strict(),
  output: remoteBrowserHttpOutput,
});

/** Tells the app to bring up the workspace panel when an AI session opens the browser. */
export const remoteBrowserPanelSubscription = defineSubscription({
  name: "remote-browser.panel",
  input: z.object({}).strict(),
  event: z.object({
    type: z.literal("panel"),
    id: z.string().uuid(),
    workspaceId: z.string().min(1).max(256),
  }).strict(),
});

/** Only the helper's loopback routes cross the plugin RPC boundary. */
export function browserRuntimePath(path: string, method: "GET" | "POST") {
  const url = new URL(path, "http://127.0.0.1");
  if (!path.startsWith("/") || path.startsWith("//") || url.origin !== "http://127.0.0.1" || url.hash) {
    throw new Error("浏览器请求地址无效");
  }
  const allowed = method === "GET"
    ? ["/state", "/tools", "/poll", "/bridge-viewer", "/artifact"]
    : ["/connect", "/disconnect", "/action", "/control", "/transfer", "/tools/call"];
  if (!allowed.includes(url.pathname) && !(method === "GET" && /^\/downloads\/[a-zA-Z0-9-]+$/.test(url.pathname))) {
    throw new Error("浏览器操作不受支持");
  }
  return url.pathname + url.search;
}
