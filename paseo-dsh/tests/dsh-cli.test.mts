import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveDsh } from "../server/dsh-acp.ts";
import { dshCliView, dshVersionOf, saveDshCli } from "../server/dsh-cli.ts";
import { completeSourceOrder, dshCliOrderFile, dshSourceOrder, readDshSourceOrder } from "../server/dsh-cli-order.ts";
import { DSH_SOURCES, listDshCliRpc, saveDshCliRpc, type DshSource } from "../shared/dsh-cli.ts";
import { writeAsar } from "./asar-fixture.mts";

const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  PASEO_HOME: process.env.PASEO_HOME,
  DSH_BIN: process.env.DSH_BIN,
  npm_config_prefix: process.env.npm_config_prefix,
  NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX,
  DSH_DESKTOP_APP: process.env.DSH_DESKTOP_APP,
};
const homes: string[] = [];

/** An empty home whose lookups see only what the test plants in it. */
function fakeHome(): { home: string; pathDir: string } {
  const home = mkdtempSync(join(tmpdir(), "dsh-cli-test-"));
  homes.push(home);
  const pathDir = join(home, "path-bin");
  mkdirSync(pathDir, { recursive: true });
  process.env.HOME = home;
  process.env.PATH = pathDir;
  // The order file is read from the Paseo home, which is this one here.
  process.env.PASEO_HOME = home;
  for (const name of ["DSH_BIN", "npm_config_prefix", "NPM_CONFIG_PREFIX", "DSH_DESKTOP_APP"] as const) {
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

/** Writes `text` at `path`, the folders on the way too. */
function writeText(path: string, text = ""): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const globalBin = (prefix: string) => join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const nvmPrefix = (home: string, version: string) => join(home, ".nvm", "versions", "node", `v${version}`);
const npxBin = (home: string, slot: string) =>
  join(home, ".npm", "_npx", slot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
/** The home directory, as the page writes a path under it. */
const shown = (path: string) => `~${path.slice((process.env.HOME ?? "").length)}`;

/** A stand-in for the DeepSeek Harness app: the `dsh` command it ships, and the dsh package in its archive. */
function plantDesktopApp(app: string) {
  const resources = join(app, "Contents", "Resources");
  writeAsar(join(resources, "app.asar"), {
    "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js": "// the app's dsh\n",
    "dsh/node_modules/@deepseek-ai/dsh/package.json": JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.5" }),
  });
  writeText(join(resources, "runtime", "cli", "bin", "dsh"));
  return app;
}

// A dsh installed machine-wide would be found before the test says nothing is.
const systemWideGlobal = ["/opt/homebrew", "/usr/local"].some((prefix) => existsSync(globalBin(prefix)));
const noGlobalHere = systemWideGlobal ? "this machine has a dsh under /opt/homebrew or /usr/local" : false;

test("with nothing installed and no order file, the page sees the default order and four sources without a dsh", { skip: noGlobalHere }, () => {
  fakeHome();
  const view = dshCliView();
  assert.deepEqual(view, {
    order: [...DSH_SOURCES],
    custom: false,
    file: "~/plugin-data/dsh/cli.json",
    fileProblem: null,
    unknown: [],
    envBin: null,
    active: null,
    sources: DSH_SOURCES.map((source) => ({ source, found: null })),
  });
  // What the handler answers is what the screen's contract says it will.
  assert.deepEqual(listDshCliRpc.output.parse({ ok: true, error: null, cli: view }).cli, view);
});

test("each source says where its dsh is and which version it is", { skip: noGlobalHere }, () => {
  const { home, pathDir } = fakeHome();
  const app = plantDesktopApp(join(home, "Apps", "DeepSeek Harness.app"));
  process.env.DSH_DESKTOP_APP = app;
  const prefix = nvmPrefix(home, "26.13.1");
  writeText(globalBin(prefix));
  writeText(join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.4" }));
  // A command that is no package's own: where it is, is all there is to say.
  const onPath = writeText(join(pathDir, "dsh"));
  writeText(npxBin(home, "cache-slot"));
  writeText(join(home, ".npm", "_npx", "cache-slot", "node_modules", "@deepseek-ai", "dsh", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.3" }));

  const appDsh = { location: shown(app), version: "0.3.0-rc.5" };
  assert.deepEqual(dshCliView(), {
    order: [...DSH_SOURCES],
    custom: false,
    file: "~/plugin-data/dsh/cli.json",
    fileProblem: null,
    unknown: [],
    envBin: null,
    active: { source: "desktop", found: appDsh },
    sources: [
      { source: "desktop", found: appDsh },
      { source: "global", found: { location: shown(prefix), version: "0.3.0-rc.4" } },
      { source: "path", found: { location: realpathSync(onPath), version: null } },
      { source: "npx", found: { location: shown(join(home, ".npm", "_npx", "cache-slot")), version: "0.3.0-rc.3" } },
    ],
  });
});

test("a manifest of another package names no version", () => {
  const { home } = fakeHome();
  const prefix = nvmPrefix(home, "26.13.1");
  writeText(globalBin(prefix));
  const manifest = join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "package.json");
  writeText(manifest, JSON.stringify({ name: "something-else", version: "1.0.0" }));
  assert.equal(dshVersionOf(globalBin(prefix)), undefined);
  assert.deepEqual(dshCliView().sources[1], { source: "global", found: { location: shown(prefix), version: null } });

  // A manifest that is not one either.
  writeText(manifest, "{ not json");
  assert.equal(dshVersionOf(globalBin(prefix)), undefined);
  writeText(manifest, "null");
  assert.equal(dshVersionOf(globalBin(prefix)), undefined);
});

test("preferring a source puts it first and the others keep their order; the default order leaves no file", () => {
  const { home } = fakeHome();
  delete process.env.DSH_DESKTOP_APP;
  plantDesktopApp(join(home, "Applications", "DeepSeek Harness.app"));
  writeText(globalBin(nvmPrefix(home, "26.13.1")));
  const file = dshCliOrderFile();

  // The desktop app is already looked in first: asking for it changes nothing, so nothing is written.
  assert.equal(saveDshCli("desktop").custom, false);
  assert.equal(existsSync(file), false);

  const preferred = saveDshCli("global");
  assert.deepEqual(preferred.order, ["global", "desktop", "path", "npx"]);
  assert.equal(preferred.custom, true);
  // The next session is started from the source asked for.
  assert.equal(preferred.active?.source, "global");
  assert.equal(resolveDsh()?.source, "global");
  assert.equal(readFileSync(file, "utf8"), '{\n  "order": ["global","desktop","path","npx"]\n}\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // Whatever was asked for before, the others keep their order.
  assert.deepEqual(saveDshCli("npx").order, ["npx", "global", "desktop", "path"]);

  const reset = saveDshCli(null);
  assert.deepEqual(reset.order, [...DSH_SOURCES]);
  assert.equal(reset.custom, false);
  assert.equal(existsSync(file), false);
  assert.equal(resolveDsh()?.source, "desktop");
});

test("an order file that is no order is reported and not followed; naming a source writes it anew", () => {
  const { home } = fakeHome();
  plantDesktopApp(join(home, "Applications", "DeepSeek Harness.app"));
  delete process.env.DSH_DESKTOP_APP;
  const file = dshCliOrderFile();

  writeText(file, "{ not json");
  let view = dshCliView();
  assert.equal(view.fileProblem, "notJson");
  assert.equal(view.custom, true);
  assert.deepEqual(view.order, [...DSH_SOURCES]);

  writeText(file, JSON.stringify({ order: "global" }));
  assert.equal(dshCliView().fileProblem, "noOrder");

  // Names that are no source are skipped, and said.
  writeText(file, JSON.stringify({ order: ["bogus", "npx", "deskop", "npx"] }));
  view = dshCliView();
  assert.deepEqual(view.order, ["npx", "desktop", "global", "path"]);
  assert.deepEqual(view.unknown, ["bogus", "deskop"]);
  assert.deepEqual(readDshSourceOrder(file), { listed: ["npx"], problem: null, unknown: ["bogus", "deskop"] });
  // A source with nothing installed is passed over, whichever is asked for.
  assert.equal(resolveDsh()?.source, "desktop");

  const written = saveDshCli("path");
  assert.deepEqual(written.order, ["path", "npx", "desktop", "global"]);
  assert.equal(written.fileProblem, null);
  assert.deepEqual(written.unknown, []);
  assert.equal(readFileSync(file, "utf8"), '{\n  "order": ["path","npx","desktop","global"]\n}\n');
  assert.equal(resolveDsh()?.source, "desktop");
});

test("the dsh DSH_BIN names is the one run; the page says so, and says when it names nothing", () => {
  const { home } = fakeHome();
  plantDesktopApp(join(home, "Applications", "DeepSeek Harness.app"));
  delete process.env.DSH_DESKTOP_APP;

  // A variable naming a file that is not there is not followed.
  process.env.DSH_BIN = join(home, "no-such", "bin.js");
  let view = dshCliView();
  assert.equal(view.envBin, "~/no-such/bin.js");
  assert.equal(view.active?.source, "desktop");

  const pinned = writeText(join(home, "pinned", "bin.js"));
  process.env.DSH_BIN = pinned;
  view = dshCliView();
  assert.equal(view.envBin, "~/pinned/bin.js");
  // Its real path, as the command would be run.
  assert.deepEqual(view.active, { source: "DSH_BIN", found: { location: realpathSync(pinned), version: null } });
  assert.equal(view.sources[0].found?.location, shown(join(home, "Applications", "DeepSeek Harness.app")));
});

test("an order completed names every source once, whatever else is in what it was given", () => {
  // Handed more than sources, or a source twice: the others keep their places.
  assert.deepEqual(completeSourceOrder(["bogus", "path", "npx", "npx"] as unknown as DshSource[]), ["path", "npx", "desktop", "global"]);
  assert.deepEqual(completeSourceOrder([]), [...DSH_SOURCES]);
  assert.deepEqual(completeSourceOrder(["npx"]), ["npx", "desktop", "global", "path"]);
});

test("an order that cannot be stored says which file, leaves nothing half-written, and changes nothing", () => {
  const { home } = fakeHome();
  plantDesktopApp(join(home, "Applications", "DeepSeek Harness.app"));
  delete process.env.DSH_DESKTOP_APP;
  // A folder where the file goes: nothing can be renamed over it, nor can it be removed as a file.
  const file = dshCliOrderFile();
  mkdirSync(file, { recursive: true });

  assert.throws(
    () => saveDshCli("global"),
    (error: unknown) => error instanceof Error && /the order could not be stored in ~\/plugin-data\/dsh\/cli\.json: E\w+: /.test(error.message),
  );
  assert.deepEqual(readdirSync(file), []);
  // No order is stored, so the default is what a new session goes by.
  assert.deepEqual(dshSourceOrder(), [...DSH_SOURCES]);
  assert.equal(resolveDsh()?.source, "desktop");
});

test("the contract takes a source to prefer, or null for the default order, and nothing else", () => {
  assert.deepEqual(saveDshCliRpc.input.parse({ prefer: "npx" }), { prefer: "npx" });
  assert.deepEqual(saveDshCliRpc.input.parse({ prefer: null }), { prefer: null });
  assert.equal(saveDshCliRpc.input.safeParse({ prefer: "bogus" }).success, false);
  assert.equal(saveDshCliRpc.input.safeParse({}).success, false);
});

const appInstalled = existsSync("/Applications/DeepSeek Harness.app");

test("the dsh the installed DeepSeek Harness app carries says its version", { skip: !appInstalled && "the DeepSeek Harness app is not installed" }, () => {
  const script = join("/Applications/DeepSeek Harness.app", "Contents", "Resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  assert.match(dshVersionOf(script) ?? "", /^\d+\.\d+\.\d+/);
});
