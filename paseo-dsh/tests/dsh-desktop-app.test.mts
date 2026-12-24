import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { createDshConnector, desktopAppOf, resolveDshScript } from "../server/dsh-acp.ts";
import { writeAsar } from "./asar-fixture.mts";

// The DeepSeek Harness desktop app carries dsh inside its app.asar and ships
// a shell script as its `dsh` command. A stand-in plays the app here: its
// launcher runs the mock agent, as the real one runs the package in its
// archive on the runtime the app carries.
const mockAgent = join(dirname(fileURLToPath(import.meta.url)), "mock-dsh-agent.cjs");

const home = mkdtempSync(join(tmpdir(), "dsh-desktop-app-test-"));
const app = join(home, "Applications", "DeepSeek Harness.app");
const resources = join(app, "Contents", "Resources");
const scope = join(resources, "app.asar", "dsh", "node_modules", "@deepseek-ai");
const archiveEntry = (pkg: string, ...rest: string[]) => join("dsh", "node_modules", "@deepseek-ai", pkg, ...rest);

writeAsar(join(resources, "app.asar"), {
  [archiveEntry("dsh", "lib", "bin.js")]: "// the dsh the app carries\n",
  [archiveEntry("dsh-tool-cordis", "package.json")]: JSON.stringify({ exports: { ".": "./lib/index.js" } }),
  ...Object.fromEntries(
    ["standard", "ptc", "minimal", "cordis"].map((preset) => [
      archiveEntry("dsh-web-app", "presets", `${preset}.patch.yml`),
      `# ${preset}\n`,
    ]),
  ),
});
const launcher = join(resources, "runtime", "cli", "bin", "dsh");
mkdirSync(dirname(launcher), { recursive: true });
writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${mockAgent}" "$@"\n`);
chmodSync(launcher, 0o755);

for (const profile of ["acp", "web"]) {
  mkdirSync(join(home, "profiles", profile), { recursive: true });
  writeFileSync(join(home, "profiles", profile, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      bai:
        api: openai-completions
        baseURL: https://example.invalid/v1
        apiKeyEnv: BAI_API_KEY
${profile === "web" ? "        models:\n          - id: deepseek-v4.1-flash\n" : ""}`);
}

process.env.PASEO_HOME = home;
process.env.DSH_HOME = home;
process.env.DSH_WEB_PROFILE_ROOT = join(home, "profiles", "web");
process.env.DSH_ACP_PROFILE_ROOT = join(home, "profiles", "acp");
process.env.DSH_DESKTOP_APP = app;
for (const name of ["DSH_BIN", "DSH_NODE_PATH", "DSH_WEB_PRESET_ROOT"]) delete process.env[name];
test.after(() => rmSync(home, { recursive: true, force: true }));

test("dsh comes from the app: its launcher is spawned, with the patches named inside its archive", async () => {
  const script = resolveDshScript();
  assert.ok(script);
  assert.equal(script, join(scope, "dsh", "lib", "bin.js"));
  assert.equal(desktopAppOf(script), app);

  const logged: Array<[message: string, detail: unknown]> = [];
  const log = (message: string, detail?: unknown) => logged.push([message, detail]);
  const stream = await createDshConnector(log, () => ({ cwd: "/tmp", mode: "ptc" }))();
  const client = {
    requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
    sessionUpdate: () => undefined,
  };
  const connection = new ClientSideConnection(() => client as never, stream as never);
  try {
    const initialized = await connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    // The mock agent reports the arguments it was started with.
    const dataDir = join(home, "plugin-data", "dsh");
    const bridgePatch = join(dataDir, "agent-presets", "cordis.patch.yml");
    const version = initialized.agentInfo?.version;
    assert.ok(version, "the launcher's process answered the handshake");
    assert.equal(
      version,
      [
        "ptc|--profile acp",
        `--patch ${bridgePatch}`,
        `--patch ${join(scope, "dsh-web-app", "presets", "ptc.patch.yml")}`,
        `--patch ${join(dataDir, "web-models.patch.yml")}`,
      ].join(" "),
      "the launcher gets the profile and the patches; the package it finds itself",
    );
    assert.equal(
      readFileSync(bridgePatch, "utf8").includes("- id: paseo-cordis-inspect-providers"),
      false,
      "the manifest the archive carries says dsh registers the providers itself",
    );

    const starting = logged.find(([message]) => message === "starting dsh acp")?.[1] as Record<string, unknown>;
    assert.equal(starting?.source, "desktop", "the log says which source the dsh came from");
    assert.equal(starting?.desktopApp, app);
    assert.equal("node" in (starting ?? {}), false, "no node is picked for the app");
    assert.equal(starting?.script, script);
  } finally {
    await stream.writable.close();
  }
});
