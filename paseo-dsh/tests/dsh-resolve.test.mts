import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentPresetIntegrationPatch,
  desktopAppOf,
  resolveDsh,
  resolveDshScript,
  resolveNodePath,
  webPresetPatchPath,
} from "../server/dsh-acp.ts";
import { DSH_SOURCES, dshSourceOrder } from "../server/dsh-cli-order.ts";
import { writeAsar } from "./asar-fixture.mts";

const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  PASEO_HOME: process.env.PASEO_HOME,
  DSH_BIN: process.env.DSH_BIN,
  DSH_NODE_PATH: process.env.DSH_NODE_PATH,
  DSH_WEB_PRESET_ROOT: process.env.DSH_WEB_PRESET_ROOT,
  DSH_DESKTOP_APP: process.env.DSH_DESKTOP_APP,
  npm_config_prefix: process.env.npm_config_prefix,
  NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX,
};
const homes: string[] = [];

/** An empty home whose lookups see only what the test plants in it. */
function fakeHome(): { home: string; pathDir: string } {
  const home = mkdtempSync(join(tmpdir(), "dsh-resolve-test-"));
  homes.push(home);
  const pathDir = join(home, "path-bin");
  mkdirSync(pathDir, { recursive: true });
  process.env.HOME = home;
  process.env.PATH = pathDir;
  // The order file is read from the Paseo home, which is this one here.
  process.env.PASEO_HOME = home;
  for (const name of [
    "DSH_BIN",
    "DSH_NODE_PATH",
    "DSH_WEB_PRESET_ROOT",
    "DSH_DESKTOP_APP",
    "npm_config_prefix",
    "NPM_CONFIG_PREFIX",
  ] as const) {
    delete process.env[name];
  }
  // The DeepSeek Harness app is looked for in /Applications too, which this
  // machine may have one in. A bundle DSH_DESKTOP_APP names replaces that
  // lookup, and one that is not there is no app.
  process.env.DSH_DESKTOP_APP = join(home, "no-such-app");
  return { home, pathDir };
}

test.after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const globalBin = (prefix: string) =>
  join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const nvmPrefix = (home: string, version: string) =>
  join(home, ".nvm", "versions", "node", `v${version}`);
const npxBin = (home: string, slot: string) =>
  join(home, ".npm", "_npx", slot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

/** Write an empty file at `path`; an `ageMs` backdates its mtime. */
function plant(path: string, ageMs = 0): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  const stamp = new Date(Date.now() - ageMs);
  utimesSync(path, stamp, stamp);
  return path;
}

function writeText(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

// A dsh installed machine-wide would answer the fallback case before
// anything the test plants.
const systemWideGlobal = ["/opt/homebrew", "/usr/local"].some((prefix) => existsSync(globalBin(prefix)));
const noGlobalHere = systemWideGlobal ? "this machine has a dsh under /opt/homebrew or /usr/local" : false;

test("a global install wins over PATH and the npx cache, newest node first", () => {
  const { home, pathDir } = fakeHome();
  plant(globalBin(nvmPrefix(home, "22.19.0")));
  plant(globalBin(nvmPrefix(home, "26.13.1")));
  plant(npxBin(home, "cache-slot"));
  plant(join(pathDir, "dsh"));
  assert.equal(resolveDshScript(), globalBin(nvmPrefix(home, "26.13.1")));
});

test("the configured npm prefix wins over nvm", () => {
  const { home } = fakeHome();
  const configured = join(home, "npm-global");
  process.env.npm_config_prefix = configured;
  plant(globalBin(configured));
  plant(globalBin(nvmPrefix(home, "26.13.1")));
  assert.equal(resolveDshScript(), globalBin(configured));
});

test("DSH_BIN wins over a global install", () => {
  const { home } = fakeHome();
  plant(globalBin(nvmPrefix(home, "26.13.1")));
  const pinned = plant(join(home, "pinned", "bin.js"));
  process.env.DSH_BIN = pinned;
  assert.equal(resolveDshScript(), realpathSync(pinned));
});

test("without a global install, PATH wins and the npx cache is the fallback", { skip: noGlobalHere }, () => {
  const { home, pathDir } = fakeHome();
  plant(npxBin(home, "cache-slot"), 7_200_000);
  const onPath = plant(join(pathDir, "dsh"));
  assert.equal(resolveDshScript(), realpathSync(onPath));

  rmSync(onPath);
  plant(npxBin(home, "older-slot"), 3_600_000);
  const newest = plant(npxBin(home, "newest-slot"));
  assert.equal(resolveDshScript(), newest);
});

test("a global install runs on the node beside it unless DSH_NODE_PATH says otherwise", () => {
  const { home } = fakeHome();
  const prefix = nvmPrefix(home, "22.19.0");
  const script = plant(globalBin(prefix));
  // A newer node exists elsewhere in nvm; the install still gets its own.
  plant(join(nvmPrefix(home, "26.13.1"), "bin", "node"));
  const own = plant(join(prefix, "bin", "node"));
  assert.equal(resolveNodePath(script), own);

  const pinned = plant(join(home, "pinned", "node"));
  process.env.DSH_NODE_PATH = pinned;
  assert.equal(resolveNodePath(script), pinned);
});

const webPreset = (scope: string, preset = "standard") =>
  join(scope, "dsh-web-app", "presets", `${preset}.patch.yml`);

test("the web preset patch is found in a flat npx cache and in a nested global install", () => {
  const { home } = fakeHome();
  // npx flattens every @deepseek-ai package into one scope directory.
  const flatScope = join(home, "cache", "node_modules", "@deepseek-ai");
  const flatScript = plant(join(flatScope, "dsh", "lib", "bin.js"));
  const flatPreset = plant(webPreset(flatScope));
  assert.equal(webPresetPatchPath(flatScript, "standard"), flatPreset);

  // A global install keeps dsh's dependencies under dsh's own node_modules.
  const prefix = join(home, "global-prefix");
  const nestedScript = plant(globalBin(prefix));
  const nestedPreset = plant(
    webPreset(join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai")),
  );
  assert.equal(webPresetPatchPath(nestedScript, "standard"), nestedPreset);

  // A preset that dsh does not ship names the first place looked.
  assert.equal(
    webPresetPatchPath(nestedScript, "ptc"),
    webPreset(join(prefix, "lib", "node_modules", "@deepseek-ai"), "ptc"),
  );

  const override = plant(join(home, "presets", "ptc.patch.yml"));
  process.env.DSH_WEB_PRESET_ROOT = join(home, "presets");
  assert.equal(webPresetPatchPath(nestedScript, "ptc"), override);
});

const cordisManifest = (scope: string, withHost: boolean) =>
  writeText(
    join(scope, "dsh-tool-cordis", "package.json"),
    JSON.stringify({
      exports: withHost ? { ".": "./lib/index.js", "./host": "./lib/types/host.js" } : { ".": "./lib/index.js" },
    }),
  );
const hasInspectRow = (patch: string) => patch.includes("- id: paseo-cordis-inspect-providers");

test("the cordis inspect providers row only goes in where dsh still ships its module", () => {
  const { home } = fakeHome();
  // dsh 0.2 in an npx cache: the row is what registers the providers.
  const flatScope = join(home, "cache", "node_modules", "@deepseek-ai");
  const flatScript = plant(join(flatScope, "dsh", "lib", "bin.js"));
  cordisManifest(flatScope, true);
  assert.equal(hasInspectRow(agentPresetIntegrationPatch(flatScript)), true);
  cordisManifest(flatScope, false);
  assert.equal(hasInspectRow(agentPresetIntegrationPatch(flatScript)), false);

  // dsh 0.3 as a global install: the package sits nested and the runner
  // registers the providers itself, so the row would only fail to import.
  const prefix = join(home, "global-prefix");
  const nestedScope = join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai");
  const nestedScript = plant(globalBin(prefix));
  cordisManifest(nestedScope, false);
  const patch = agentPresetIntegrationPatch(nestedScript);
  assert.equal(hasInspectRow(patch), false);
  assert.match(
    patch,
    /- id: paseo-cordis-host-runner\n {6}name: "@deepseek-ai\/dsh-cordis-host-runner"\n {4}- id: paseo-agent-preset-selection\n/,
  );

  cordisManifest(nestedScope, true);
  assert.equal(hasInspectRow(agentPresetIntegrationPatch(nestedScript)), true);
});

const DESKTOP_APP = "DeepSeek Harness.app";

/**
 * A stand-in for the DeepSeek Harness app: the `dsh` command it ships, and
 * the dsh package in its archive beside the `scope` gives beside it.
 */
function plantDesktopApp(app: string, scope: Record<string, string> = {}) {
  const resources = join(app, "Contents", "Resources");
  writeAsar(join(resources, "app.asar"), {
    "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js": "// the app's dsh\n",
    ...scope,
  });
  const launcher = plant(join(resources, "runtime", "cli", "bin", "dsh"));
  const archive = join(resources, "app.asar");
  return {
    app,
    launcher,
    archive,
    script: join(archive, "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
  };
}

test("the DeepSeek Harness app wins over a global install", () => {
  const { home } = fakeHome();
  const installed = globalBin(nvmPrefix(home, "26.13.1"));
  plant(installed);

  // Looked for where this user keeps apps, ahead of the system-wide folder.
  const own = plantDesktopApp(join(home, "Applications", DESKTOP_APP));
  delete process.env.DSH_DESKTOP_APP;
  assert.equal(resolveDshScript(), own.script);
  assert.equal(desktopAppOf(own.script), own.app);

  // A bundle DSH_DESKTOP_APP names replaces the lookup, not joins it.
  const named = plantDesktopApp(join(home, "Elsewhere", "Renamed.app"));
  process.env.DSH_DESKTOP_APP = named.app;
  assert.equal(resolveDshScript(), named.script);

  // An install on disk needs a node; the app, whose launcher runs dsh on the
  // runtime it carries, does not.
  assert.equal(desktopAppOf(installed), undefined);
});

test("an app that carries no dsh package, or no command for it, is passed over", () => {
  const { home } = fakeHome();
  const installed = globalBin(nvmPrefix(home, "26.13.1"));
  plant(installed);

  // The command, with no package behind it in the archive.
  const bare = join(home, "Bare.app");
  plant(join(bare, "Contents", "Resources", "runtime", "cli", "bin", "dsh"));
  process.env.DSH_DESKTOP_APP = bare;
  assert.equal(resolveDshScript(), installed);

  // The package, with no command to run it.
  process.env.DSH_DESKTOP_APP = join(home, "Silent.app");
  writeAsar(join(home, "Silent.app", "Contents", "Resources", "app.asar"), {
    "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js": "// the app's dsh\n",
  });
  assert.equal(resolveDshScript(), installed);
});

test("the command the app offers to install stands for the app, from PATH and from DSH_BIN", () => {
  const { home, pathDir } = fakeHome();
  const app = join(home, "Applications", DESKTOP_APP);
  const { launcher } = plantDesktopApp(app);
  // The app links `dsh` into a bin directory; resolving follows the link,
  // and the link's target names the app by its real path.
  const real = realpathSync(app);
  const script = join(real, "Contents", "Resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  symlinkSync(launcher, join(pathDir, "dsh"));
  assert.equal(resolveDshScript(), script);
  assert.equal(desktopAppOf(script), real);

  process.env.DSH_BIN = join(pathDir, "dsh");
  assert.equal(resolveDshScript(), script);
});

test("the app's preset patch and package manifest are read out of its archive", () => {
  const { home } = fakeHome();
  const { script, archive } = plantDesktopApp(join(home, "Applications", DESKTOP_APP), {
    "dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml": "# standard\n",
    "dsh/node_modules/@deepseek-ai/dsh-tool-cordis/package.json": JSON.stringify({
      exports: { ".": "./lib/index.js", "./host": "./lib/types/host.js" },
    }),
  });
  const scope = join(archive, "dsh", "node_modules", "@deepseek-ai");

  // The app keeps every package flat in its archive, as an npx cache does.
  assert.equal(webPresetPatchPath(script, "standard"), join(scope, "dsh-web-app", "presets", "standard.patch.yml"));
  assert.equal(webPresetPatchPath(script, "ptc"), join(scope, "dsh-web-app", "presets", "ptc.patch.yml"));
  assert.equal(hasInspectRow(agentPresetIntegrationPatch(script)), true);
});

const orderFile = (home: string) => join(home, "plugin-data", "dsh", "cli.json");
const plantOrder = (home: string, order: unknown) =>
  writeText(orderFile(home), JSON.stringify({ order }));

test("with no order file the sources are looked in as they are listed, and each says its name", () => {
  const { home, pathDir } = fakeHome();
  delete process.env.DSH_DESKTOP_APP;
  plantDesktopApp(join(home, "Applications", DESKTOP_APP));
  plant(globalBin(nvmPrefix(home, "26.13.1")));
  plant(join(pathDir, "dsh"));
  plant(npxBin(home, "cache-slot"));

  assert.deepEqual(dshSourceOrder(), [...DSH_SOURCES]);
  assert.equal(resolveDsh()?.source, "desktop");
  assert.equal(resolveDshScript(), resolveDsh()?.script);
});

test("the order file moves a source to the front; the others follow as they do by default", () => {
  const { home, pathDir } = fakeHome();
  process.env.DSH_DESKTOP_APP = join(home, "Applications", DESKTOP_APP);
  plantDesktopApp(process.env.DSH_DESKTOP_APP);
  const installed = plant(globalBin(nvmPrefix(home, "26.13.1")));
  const onPath = realpathSync(plant(join(pathDir, "dsh")));
  const cached = plant(npxBin(home, "cache-slot"));

  // Only the sources named move; those left out keep their order.
  plantOrder(home, ["global"]);
  assert.deepEqual(dshSourceOrder(), ["global", "desktop", "path", "npx"]);
  assert.deepEqual(resolveDsh(), { script: installed, source: "global" });

  plantOrder(home, ["path", "npx", "global", "desktop"]);
  assert.deepEqual(dshSourceOrder(), ["path", "npx", "global", "desktop"]);
  assert.deepEqual(resolveDsh(), { script: onPath, source: "path" });
  // A source with nothing installed is passed over, whichever it is.
  rmSync(onPath);
  assert.deepEqual(resolveDsh(), { script: cached, source: "npx" });
  rmSync(cached);
  assert.deepEqual(resolveDsh(), { script: installed, source: "global" });

  // DSH_BIN still names the dsh outright, whatever the order.
  const pinned = plant(join(home, "pinned", "bin.js"));
  process.env.DSH_BIN = pinned;
  assert.deepEqual(resolveDsh(), { script: realpathSync(pinned), source: "DSH_BIN" });
});

test("a name the order file does not know, a repeat, or a file that is no order leaves the default", () => {
  const { home } = fakeHome();
  plantOrder(home, ["npx", "bogus", "npx"]);
  assert.deepEqual(dshSourceOrder(), ["npx", "desktop", "global", "path"]);
  writeText(orderFile(home), "{ not json");
  assert.deepEqual(dshSourceOrder(), [...DSH_SOURCES]);
  plantOrder(home, "global");
  assert.deepEqual(dshSourceOrder(), [...DSH_SOURCES]);
  writeText(orderFile(home), JSON.stringify({ order: ["global", 7, null, "GLOBAL"] }));
  assert.deepEqual(dshSourceOrder(), ["global", "desktop", "path", "npx"]);
});
