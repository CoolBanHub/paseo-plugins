// Host-runtime probe (not part of `npm test`): the plugin's own discovery,
// run under the binary Paseo starts plugin hosts with, Electron in Node
// mode. Its `fs` differs from Node's around asar archives, so a dsh found
// under Node need not be found in the daemon: the desktop app was passed
// over there for exactly that reason once. With the DeepSeek Harness app
// installed, the probe checks that it is the dsh found, that the files the
// plugin reads out of its archive are read, and that dsh answers the ACP
// handshake through its launcher. It uses a scratch PASEO_HOME, so no order
// file of yours takes part, and opens no session.
//
//   PASEO_PLUGIN_HOST_BINARY="/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)" \
//     node --experimental-strip-types tests/dsh-host-runtime-probe.mts
//
// The binary is what a running plugin host was started with; `ps` shows it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { agentPresetIntegrationPatch, createDshConnector, resolveDsh, webPresetPatchPath } from "../server/dsh-acp.ts";
import { dshFileExists } from "../server/dsh-files.ts";

function say(verdict: "PASS" | "FAILED" | "SKIPPED", what: string): never {
  console.log(`HOST RUNTIME PROBE: ${verdict} — ${what}`);
  process.exit(verdict === "FAILED" ? 1 : 0);
}

if (!process.versions.electron) {
  const hostBinary = process.env.PASEO_PLUGIN_HOST_BINARY;
  if (!hostBinary || !existsSync(hostBinary)) {
    say("FAILED", "run this under Paseo's plugin host: set PASEO_PLUGIN_HOST_BINARY to the binary a plugin host runs");
  }
  // The host is that binary started as Node; start it the same way.
  const child = spawnSync(
    hostBinary,
    ["--experimental-strip-types", fileURLToPath(import.meta.url)],
    { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
  );
  process.exit(child.status ?? 1);
}

const paseoHome = mkdtempSync(join(tmpdir(), "paseo-dsh-host-probe-"));
process.env.PASEO_HOME = paseoHome;
delete process.env.DSH_BIN;
delete process.env.DSH_DESKTOP_APP;
console.log(`runtime: electron ${process.versions.electron}, node ${process.version}`);

const launcher = (folder: string) =>
  join(folder, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh");
if (![join(homedir(), "Applications"), "/Applications"].some((folder) => existsSync(launcher(folder)))) {
  say("SKIPPED", "the DeepSeek Harness app is not installed");
}

const found = resolveDsh();
if (found?.source !== "desktop") say("FAILED", `the desktop app is not the dsh found: ${JSON.stringify(found)}`);
const { script } = found;
const preset = webPresetPatchPath(script, "standard");
if (!dshFileExists(preset)) say("FAILED", `the app's preset patch is not read: ${preset}`);
// The integration patch drops a row where dsh no longer ships a module;
// whichever way, that is decided by the manifest read out of the archive.
if (!agentPresetIntegrationPatch(script).includes("- id: paseo-agent-preset-registry")) {
  say("FAILED", "the app's dsh-tool-cordis manifest is not read");
}
console.log("found:", JSON.stringify(found));

const stream = await createDshConnector(() => undefined, () => ({ cwd: tmpdir() }))();
const client = {
  requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
  sessionUpdate: () => undefined,
};
const connection = new ClientSideConnection(() => client as never, stream as never);
let agent: string;
try {
  const initialized = await connection.initialize({
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "paseo-host-probe", version: "1" },
  });
  agent = `${initialized.agentInfo?.name} ${initialized.agentInfo?.version}`;
} finally {
  await stream.writable.close();
}
rmSync(paseoHome, { recursive: true, force: true });
if (agent !== "deepseek-harness-acp 0.0.1") say("FAILED", `dsh did not answer the handshake as expected: ${agent}`);
say("PASS", `the desktop app's dsh is found and answers the ACP handshake (${agent})`);
