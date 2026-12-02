import type { GitProxyValues } from "../shared/settings";

/**
 * Derive the environment variables that make git's network transports use
 * the configured proxy. Empty object = direct connection (the daemon's own
 * environment is then passed through untouched).
 *
 * - HTTP(S) remotes: curl-style proxy variables; libcurl also accepts
 *   socks5:// URLs in these.
 * - SSH remotes (opt-in): GIT_SSH_COMMAND invoking `ssh` with an OpenSSH
 *   `ProxyCommand` that tunnels through `nc` (supporting HTTP CONNECT and
 *   SOCKS5 on both macOS and Linux OpenBSD nc). The proxy endpoint is
 *   shell-quoted for two levels of `/bin/sh` parsing (git -> ssh -> nc) so
 *   IPv6 literals like `[::1]:7897` and special characters are passed safely.
 *
 * The URL check mirrors `isValidProxyUrl` in shared/settings.ts (which the
 * schema already enforces) rather than importing it: runtime cross-module
 * imports here would need `.ts` extensions for the node test runner while
 * the daemon loader expects extensionless ones.
 */

const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:"]);
const DEFAULT_PORTS: Record<string, string> = {
  "http:": "80",
  "https:": "443",
  "socks5:": "1080",
};

function parseProxyUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Wrap a string in POSIX single quotes so /bin/sh treats it verbatim. */
function shSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Quote a shell argument whenever it contains characters outside a safe ASCII set. */
function shQuoteArg(value: string): string {
  return /^[A-Za-z0-9._:-]+$/.test(value) ? value : shSingleQuote(value);
}

/** Build the full `GIT_SSH_COMMAND` value (`ssh -o ProxyCommand='nc …'`). */
export function sshProxyCommand(proxyUrl: string): string {
  const parsed = parseProxyUrl(proxyUrl);
  if (parsed === null) throw new Error(`无效的代理地址: ${proxyUrl}`);
  const port = parsed.port || DEFAULT_PORTS[parsed.protocol] || "8080";
  const proxyType = parsed.protocol === "socks5:" ? "5" : "connect";
  // Escape `%` as `%%` so OpenSSH ProxyCommand token expansion passes literal `%` through.
  const endpoint = `${parsed.hostname}:${port}`.replaceAll("%", "%%");
  const proxyCommand = `nc -X ${proxyType} -x ${shQuoteArg(endpoint)} %h %p`;
  return `ssh -o ProxyCommand=${shSingleQuote(proxyCommand)}`;
}

export function proxyEnvFromValues(values: GitProxyValues): Record<string, string> {
  const url = values.proxyUrl.trim();
  if (url === "" || parseProxyUrl(url) === null) return {};

  const env: Record<string, string> = {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
  };
  if (values.sshAlsoProxy) {
    env.GIT_SSH_COMMAND = sshProxyCommand(url);
  }
  return env;
}
