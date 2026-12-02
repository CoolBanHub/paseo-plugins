import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { proxyEnvFromValues, sshProxyCommand } from "../server/proxy-env.ts";
import { gitProxySettings, isValidProxyUrl } from "../shared/settings.ts";

const execFileAsync = promisify(execFile);

test("isValidProxyUrl 接受 http/https/socks5 与空串", () => {
  assert.equal(isValidProxyUrl(""), true);
  assert.equal(isValidProxyUrl("http://127.0.0.1:7897"), true);
  assert.equal(isValidProxyUrl("https://proxy.corp.example:8443"), true);
  assert.equal(isValidProxyUrl("socks5://192.168.1.2:1080"), true);
});

test("isValidProxyUrl 拒绝非法地址", () => {
  assert.equal(isValidProxyUrl("127.0.0.1:7897"), false, "缺少协议");
  assert.equal(isValidProxyUrl("ftp://127.0.0.1:21"), false, "不支持的协议");
  assert.equal(isValidProxyUrl("http://"), false, "缺少主机");
  assert.equal(isValidProxyUrl("not a url"), false);
});

test("设置 schema 缺省值为直连且校验地址格式", () => {
  const values = gitProxySettings.schema.parse({});
  assert.deepEqual(values, { proxyUrl: "", sshAlsoProxy: false });
  assert.deepEqual(gitProxySettings.schema.parse({ proxyUrl: "http://p:1" }), {
    proxyUrl: "http://p:1",
    sshAlsoProxy: false,
  });
  assert.throws(() => gitProxySettings.schema.parse({ proxyUrl: "127.0.0.1:7897" }), /代理地址/);
});

test("proxyEnvFromValues 空地址与非法地址都返回直连", () => {
  assert.deepEqual(proxyEnvFromValues({ proxyUrl: "", sshAlsoProxy: false }), {});
  assert.deepEqual(proxyEnvFromValues({ proxyUrl: "   ", sshAlsoProxy: true }), {});
  assert.deepEqual(proxyEnvFromValues({ proxyUrl: "127.0.0.1:7897", sshAlsoProxy: false }), {});
});

test("http 代理映射为 curl 代理变量，默认不含 SSH 命令", () => {
  const env = proxyEnvFromValues({ proxyUrl: "http://127.0.0.1:7897", sshAlsoProxy: false });
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.ALL_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.http_proxy, "http://127.0.0.1:7897");
  assert.equal(env.https_proxy, "http://127.0.0.1:7897");
  assert.equal("GIT_SSH_COMMAND" in env, false);
});

test("开启 SSH 走代理时生成 ssh -o ProxyCommand 命令", () => {
  const http = proxyEnvFromValues({ proxyUrl: "http://127.0.0.1:7897", sshAlsoProxy: true });
  assert.equal(http.GIT_SSH_COMMAND, "ssh -o ProxyCommand='nc -X connect -x 127.0.0.1:7897 %h %p'");

  const https = proxyEnvFromValues({ proxyUrl: "https://proxy.example:8443", sshAlsoProxy: true });
  assert.equal(https.GIT_SSH_COMMAND, "ssh -o ProxyCommand='nc -X connect -x proxy.example:8443 %h %p'");

  const socks = proxyEnvFromValues({ proxyUrl: "socks5://192.168.1.2:1080", sshAlsoProxy: true });
  assert.equal(socks.GIT_SSH_COMMAND, "ssh -o ProxyCommand='nc -X 5 -x 192.168.1.2:1080 %h %p'");

  assert.equal(
    sshProxyCommand("http://proxy.example"),
    "ssh -o ProxyCommand='nc -X connect -x proxy.example:80 %h %p'",
  );
  assert.equal(
    sshProxyCommand("https://proxy.example"),
    "ssh -o ProxyCommand='nc -X connect -x proxy.example:443 %h %p'",
  );
  assert.equal(
    sshProxyCommand("socks5://proxy.example"),
    "ssh -o ProxyCommand='nc -X 5 -x proxy.example:1080 %h %p'",
  );
  assert.throws(() => sshProxyCommand("not-a-url"), /无效的代理地址/);
});

test("sshProxyCommand 正确引用 IPv6 字面量与特殊字符主机名，防止 shell 展开或注入", async () => {
  const ipv6 = sshProxyCommand("http://[::1]:7897");
  assert.equal(ipv6, "ssh -o ProxyCommand='nc -X connect -x '\\''[::1]:7897'\\'' %h %p'");

  const ipv6Default = sshProxyCommand("socks5://[2001:db8::1]");
  assert.equal(ipv6Default, "ssh -o ProxyCommand='nc -X 5 -x '\\''[2001:db8::1]:1080'\\'' %h %p'");

  // Verify two-level /bin/sh parsing (git -> sh -> ssh -> sh -> nc): neither
  // globbing nor command separators/substitutions execute, and nc receives the
  // exact literal endpoint as a single argv token.
  const cases: [string, string][] = [
    ["http://[::1]:7897", "[::1]:7897"],
    ["http://a;echo-pwned:8080", "a;echo-pwned:8080"],
    ["http://a$(uname):8080", "a$(uname):8080"],
    ["http://a'b:8080", "a'b:8080"],
  ];
  for (const [url, expectedEndpoint] of cases) {
    const cmd = sshProxyCommand(url);
    // Level 1: simulate git invoking GIT_SSH_COMMAND via /bin/sh, intercepting `ssh`.
    const level1 = await execFileAsync("/bin/sh", [
      "-c",
      `ssh() { printf '%s\\n' "$@"; }; ${cmd}`,
    ]);
    const sshArgs = level1.stdout.trimEnd().split("\n");
    assert.equal(sshArgs[0], "-o");
    assert.ok(sshArgs[1]?.startsWith("ProxyCommand="), `unexpected ssh arg: ${sshArgs[1]}`);
    const proxyCmd = sshArgs[1].slice("ProxyCommand=".length);

    // Level 2: simulate ssh invoking ProxyCommand via /bin/sh with %h/%p expanded.
    const expanded = proxyCmd.replace("%h", "github.com").replace("%p", "22");
    const level2 = await execFileAsync("/bin/sh", [
      "-c",
      `nc() { printf '%s\\n' "$@"; }; ${expanded}`,
    ]);
    assert.deepEqual(level2.stdout.trimEnd().split("\n"), [
      "-X",
      "connect",
      "-x",
      expectedEndpoint,
      "github.com",
      "22",
    ]);
  }
});
