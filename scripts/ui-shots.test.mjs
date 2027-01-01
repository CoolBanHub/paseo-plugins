import assert from "node:assert/strict";
import vm from "node:vm";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FIXTURES, baseline, fails, fixturesOf, parseArgs, repoRoot, seed, sizesOf, themesOf, verdict, viewsOf } from "./ui-shots/cli.mjs";
import { addEnv, clearFakes, configFor, descendsFrom, extraEnv, init, isolatedEnv, layout, linkTools, missingFake, pluginId, pluginsOf, start, status, withPlugins } from "./ui-shots/instance.mjs";
import { pageCode } from "./ui-shots/driver.mjs";
import { HOST, OVERLAYS, PANEL, SETTINGS, SETTINGS_MARK, SURFACE, settingsUrl } from "./ui-shots/host.mjs";
import { compareHtml, compareMd, galleryHtml, indexMd, introduced, pairsOf, totals } from "./ui-shots/report.mjs";
import { CONTRAST, collectInPage, contrast, findings, summarize, wordsIn } from "./ui-shots/scan.mjs";
import { addressOf, addProjectStep, headOf, readyOf, scopeOf, screenOf, startOf } from "./ui-shots/shoot.mjs";
import { checkTour, loadTours } from "./ui-shots/tours.mjs";

assert.equal(repoRoot(), fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""));

// ---- arguments ----------------------------------------------------------------------------------

test("选项带值、带等号、单独出现都认，位置参数按顺序留着", () => {
  const parsed = parseArgs(["shoot", "--tag", "before", "--size=1280x860,400x860", "--no-contrast", "--tour", "a", "--tour", "b", "paseo-git"]);
  assert.deepEqual(parsed.command, "shoot");
  assert.deepEqual(parsed.args, ["paseo-git"]);
  assert.deepEqual(parsed.options, { tag: ["before"], size: ["1280x860,400x860"], "no-contrast": [true], tour: ["a", "b"] });
  assert.deepEqual(parseArgs([]), { command: undefined, args: [], options: {} });
});

test("选项的值以 -- 开头时，算作没有给值", () => {
  assert.deepEqual(parseArgs(["--tag", "--size"]).options, { tag: [true], size: [true] });
});

test("开关型的选项不带值：后面那个词不是它的，位置参数照常留着", () => {
  // --allow-findings once took the first directory for its value, and compare asked for two.
  assert.deepEqual(parseArgs(["compare", "--allow-findings", "a", "b"]), { command: "compare", args: ["a", "b"], options: { "allow-findings": [true] } });
  assert.deepEqual(parseArgs(["seed", "--conflict", "--fresh", "--out", "x"]), { command: "seed", args: [], options: { conflict: [true], fresh: [true], out: ["x"] } });
  assert.deepEqual(parseArgs(["shoot", "--allow-findings=before"]), { command: "shoot", args: [], options: { "allow-findings": [true] } });
});

test("尺寸和主题写错了就拒掉；点的画面不存在也是错，不是拍了个空", () => {
  assert.deepEqual(sizesOf("1280x860,400x860"), [[1280, 860], [400, 860]]);
  assert.equal(sizesOf(undefined), undefined);
  assert.throws(() => sizesOf("1280"), /--size 要写成 宽x高/);
  assert.throws(() => sizesOf("1280x0"), /--size 要写成 宽x高/);
  assert.deepEqual(themesOf("dark"), ["dark"]);
  assert.throws(() => themesOf("blue"), /--theme 只能是 light、dark/);
  const tour = { id: "a", views: [{ name: "log", run: "" }, { name: "diff", run: "" }] };
  assert.equal(viewsOf(tour, undefined), undefined);
  assert.deepEqual(viewsOf(tour, ["diff", "log"]).map(({ name }) => name), ["log", "diff"]);
  assert.throws(() => viewsOf(tour, ["log", "nope"]), /没有叫 nope 的画面（有：log、diff）/);
});

test("一轮干不干净：两边有没拍成的截图就不算通过；改前就有、改后还在的问题不算在这次改动头上", () => {
  assert.deepEqual(verdict([row("log", "light", 1280)], [row("log", "light", 1280)]), { failed: 0, fresh: [] });
  assert.deepEqual(verdict([row("log", "light", 1280, { findings: found("老问题") })], [row("log", "light", 1280, { findings: found("老问题") })]), { failed: 0, fresh: [] });
  assert.deepEqual(verdict([row("log", "light", 1280)], [row("log", "light", 1280, { findings: found("新问题") })]).fresh.length, 1);
  // The same error on both sides: neither side has the still, so it is not "nothing new".
  assert.deepEqual(verdict([row("log", "light", 1280, { error: "no control 改动" })], [row("log", "light", 1280, { error: "no control 改动" })]), { failed: 2, fresh: [] });
});

test("退出码：没拍成的截图总是不通过；有问题时只有不带 --allow-findings 才不通过", () => {
  assert.equal(fails({ failed: 0, flagged: 0 }, true), false);
  assert.equal(fails({ failed: 0, flagged: 3 }, true), true);
  assert.equal(fails({ failed: 0, flagged: 3 }, false), false);
  assert.equal(fails({ failed: 1, flagged: 0 }, false), true);
});

// ---- the instance ------------------------------------------------------------------------------

test("实例的目录只能是 /tmp/paseo-ui-shots 加后缀，两个端口不能相同", () => {
  assert.equal(layout().home, "/tmp/paseo-ui-shots/home");
  assert.equal(layout({ dir: "/tmp/paseo-ui-shots-dev", port: 6798 }).port, 6798);
  assert.throws(() => layout({ dir: "/tmp/paseo-git-ui-verify" }), /只能是 \/tmp\/paseo-ui-shots/);
  assert.throws(() => layout({ dir: "/tmp/paseo-ui-shots/../other" }), /只能是/);
  assert.throws(() => layout({ dir: process.env.HOME ?? "/nowhere" }), /只能是/);
  assert.throws(() => layout({ port: 9333, debugPort: 9333 }), /同一个端口/);
});

test("配置：回环地址上的端口、中继关掉、网页界面开开、插件按 id 指到目录", () => {
  const place = layout({ port: 6798 });
  const config = configFor(place, [{ id: "git-manager", path: "/x/paseo-git" }]);
  assert.deepEqual(config.daemon, { listen: "127.0.0.1:6798", relay: { enabled: false } });
  assert.deepEqual(config.features, { webUi: { enabled: true } });
  assert.deepEqual(config.plugins, { "git-manager": { source: "directory", path: "/x/paseo-git", enabled: true } });
});

test("换插件时配置里别的设置留着；init 写出来的配置读得回来，沙盒也放好了", (t) => {
  // layout() 只认 /tmp 下这个工具自己的目录：用带进程号的，用完删掉。
  const dir = `/tmp/paseo-ui-shots-test-${process.pid}`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const place = layout({ dir, port: 6798, debugPort: 9334 });
  // 端口跟着这一次的参数走，中继不许开，网页界面不许关：不管之前的配置是谁写的。
  const kept = { ...configFor(place, []), daemon: { listen: "127.0.0.1:1", relay: { enabled: true }, extra: true }, features: { webUi: { enabled: false } } };
  const next = withPlugins(kept, place, [{ id: "a", path: "/a" }]);
  assert.deepEqual(next.daemon, { listen: "127.0.0.1:6798", relay: { enabled: false }, extra: true });
  assert.deepEqual(next.features, { webUi: { enabled: true } });
  assert.deepEqual(Object.keys(next.plugins), ["a"]);
  init(place, [{ id: "a", path: "/a" }]);
  assert.deepEqual(pluginsOf(place), { a: { source: "directory", path: "/a", enabled: true } });
  assert.match(readFileSync(place.sandbox, "utf8"), /\(deny network\*\)/);
});

test("隔离的环境里只有实例自己的：假的 HOME、隔离的 PASEO_HOME、不读系统配置也不问密码的 git，没有这个 shell 的任何东西；PATH 上只有实例的 bin 和系统目录", (t) => {
  // An instance directory of this test's own: the default one may hold an instance that is up, with the environment its fixtures asked for.
  const place = instance(t);
  const env = isolatedEnv(place, { paseo: "/tools", node: "/node/bin" });
  assert.equal(env.HOME, place.fakeHome);
  assert.equal(env.PASEO_HOME, place.home);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_ASKPASS, "/usr/bin/false");
  assert.equal(env.TMPDIR, place.tmp);
  assert.equal(place.bin, join(place.dir, "bin"));
  // Not the directories paseo and node were found in: on a developer's machine they hold its other programs too.
  assert.equal(env.PATH, `${place.bin}:/usr/bin:/bin:/usr/sbin:/sbin`);
  // The environment is handed out with the two links in place: there is no step to forget between seeding and starting.
  assert.equal(readlinkSync(join(place.bin, "paseo")), "/tools");
  assert.equal(readlinkSync(join(place.bin, "node")), "/node/bin/node");
  assert.deepEqual(Object.keys(env).sort(), ["GIT_ASKPASS", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "PASEO_HOME", "PATH", "SHELL", "TMPDIR"]);
});

test("paseo 和 node 按名字链进实例的 bin：清空假程序之后，下一次拿到环境时链接就回来了，指向变了也跟着变，别的名字不链", (t) => {
  const place = instance(t);
  const found = { paseo: "/tools/paseo", node: "/node/bin", chrome: "/nowhere/Chrome" };
  linkTools(place, found);
  assert.equal(readlinkSync(join(place.bin, "paseo")), "/tools/paseo");
  assert.equal(readlinkSync(join(place.bin, "node")), "/node/bin/node");
  // The links are made again rather than trusted: a stale one — to a program that moved — would be run all the same.
  rmSync(join(place.bin, "paseo"));
  rmSync(join(place.bin, "node"));
  writeFileSync(join(place.bin, "node"), "not a link");
  linkTools(place, { ...found, paseo: "/elsewhere/paseo" });
  assert.equal(readlinkSync(join(place.bin, "paseo")), "/elsewhere/paseo");
  assert.equal(readlinkSync(join(place.bin, "node")), "/node/bin/node");
  // Seeding empties bin, links included: the next environment handed out puts them back.
  seed(place, ["dsh"]);
  assert.deepEqual(readdirSync(place.bin), []);
  isolatedEnv(place, { ...found, paseo: "/moved/paseo" });
  assert.equal(readlinkSync(join(place.bin, "paseo")), "/moved/paseo");
  assert.equal(readlinkSync(join(place.bin, "node")), "/node/bin/node");
  // The fake a fixture put there is left alone: the two names are the instance's, the rest is the fixtures'.
  seed(place, ["lark-bot"]);
  isolatedEnv(place, found);
  assert.deepEqual(readdirSync(place.bin).sort(), ["lark-cli", "node", "paseo"]);
});

/** An instance directory of this test's own, under the one prefix layout() accepts; removed afterwards. */
function instance(t) {
  const dir = `/tmp/paseo-ui-shots-test-${process.pid}`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const place = layout({ dir, port: 6798, debugPort: 9334 });
  init(place, []);
  return place;
}

test("夹具可以给实例加环境变量，隔离靠的那几个不行：值要是文字，名字要像环境变量，文件要是 JSON", (t) => {
  const place = instance(t);
  assert.deepEqual(extraEnv(place), {});
  addEnv(place, { ZCODE_CLI_PATH: "/tmp/paseo-ui-shots-test-x/bin/fake" });
  addEnv(place, { OTHER: "1" });
  assert.deepEqual(extraEnv(place), { ZCODE_CLI_PATH: "/tmp/paseo-ui-shots-test-x/bin/fake", OTHER: "1" });
  const env = isolatedEnv(place, { paseo: "/tools", node: "/node/bin" });
  assert.equal(env.ZCODE_CLI_PATH, "/tmp/paseo-ui-shots-test-x/bin/fake");
  // Nothing of the shell's leaks in through the file: the variable is exactly what was asked for.
  assert.equal(Object.keys(env).length, 11);
  // What the isolation rests on is refused, whichever fixture asks for it.
  writeFileSync(place.envFile, JSON.stringify({ HOME: "/Users/someone" }));
  assert.throws(() => extraEnv(place), /env\.json 写得不对：HOME 是隔离靠的，夹具不能给/);
  writeFileSync(place.envFile, JSON.stringify({ PATH: "/bin", home: "x", A_NUMBER: 1 }));
  assert.throws(() => extraEnv(place), /PATH 是隔离靠的，夹具不能给；home 不是环境变量的名字；A_NUMBER 的值只能是一段文字/);
  writeFileSync(place.envFile, "{ not json");
  assert.throws(() => extraEnv(place), /env\.json 不是一段 JSON/);
  writeFileSync(place.envFile, "[1, 2]");
  assert.throws(() => extraEnv(place), /env\.json 要是一个对象/);
  // A file that is not right is not ignored either: every call that would start something goes out with this environment.
  assert.throws(() => isolatedEnv(place, { paseo: "/tools", node: "/node/bin" }), /env\.json 要是一个对象/);
});

test("隔离的环境里，隔离靠的那几个值压在最上面：夹具那边就算带着 HOME、PATH，交出去的还是隔离的", (t) => {
  const place = instance(t);
  // The reader refuses these long before they get this far; handed in past it, to see what would stand were it bypassed.
  const extra = () => ({ HOME: "/Users/someone", PATH: "/usr/local/bin", PASEO_HOME: "/Users/someone/.paseo", ZCODE_CLI_PATH: "/nowhere/zcode.cjs" });
  const env = isolatedEnv(place, { paseo: "/tools", node: "/node/bin", extra });
  assert.equal(env.HOME, place.fakeHome);
  assert.equal(env.PATH, `${place.bin}:/usr/bin:/bin:/usr/sbin:/sbin`);
  assert.equal(env.PASEO_HOME, place.home);
  // What is not the isolation's is passed on as it was asked for.
  assert.equal(env.ZCODE_CLI_PATH, "/nowhere/zcode.cjs");
});

test("加载着 zcode 或 dsh 的实例没有它们的假程序就不启动：一启动，这两个插件就会去启动这台机器上真的程序", async (t) => {
  const place = instance(t);
  mkdirSync(join(place.dir, "paseo-dsh"));
  mkdirSync(join(place.dir, "paseo-zcode"));
  // The dsh plugin looks for the desktop app at /Applications, and starts the dsh it finds there; nothing is left for it.
  const dsh = { id: "dsh", path: join(place.dir, "paseo-dsh") };
  const zcode = { id: "zcode", path: join(place.dir, "paseo-zcode") };
  init(place, [dsh]);
  assert.match(missingFake(place), /config\.json 里加载着 dsh，实例里却没有它的假程序.*seed --fixture dsh/);
  // A variable that names nothing is as good as none.
  addEnv(place, { DSH_DESKTOP_APP: join(place.dir, "no-such-app") });
  assert.match(missingFake(place), /加载着 dsh/);
  // Both loaded, each is asked for by name, with the fixture that builds its fake.
  init(place, [dsh, zcode]);
  assert.match(missingFake(place), /config\.json 里加载着 zcode、dsh，实例里却没有它的假程序.*seed --fixture zcode --fixture dsh/);
  // Refused before anything is started, and it says what to do.
  await assert.rejects(start(place, { paseo: "/tools/paseo", node: "/node/bin", chrome: "/nowhere/Chrome" }), /加载着 zcode、dsh.*seed --fixture zcode --fixture dsh/);
  assert.equal(existsSync(place.chromePid), false);
  addEnv(place, { ZCODE_CLI_PATH: join(place.bin, "nowhere.cjs") });
  assert.match(missingFake(place), /加载着 zcode、dsh/);
  // Seeded, each may start; seeded over with another fixture, its fake is gone again and it may not.
  seed(place, ["dsh"]);
  assert.match(missingFake(place), /加载着 zcode/);
  seed(place, ["zcode"]);
  assert.match(missingFake(place), /加载着 dsh/);
  seed(place, ["dsh", "zcode"]);
  assert.equal(missingFake(place), null);
});

test("假数据：点名的才建，叫不上名字的就拒绝，拒绝在清掉和动手之前；上一轮留下的假程序和环境变量先清掉，这一轮没点名的不留给实例", (t) => {
  const place = instance(t);
  // Refused before anything is cleared or built: what was there still is, and nothing new is.
  writeFileSync(join(place.bin, "earlier"), "");
  assert.throws(() => seed(place, ["demo-shop", "nope"]), /没有叫 nope 的假数据（有：demo-shop、dsh、lark-bot、zcode）/);
  assert.deepEqual(readdirSync(place.bin), ["earlier"]);
  assert.equal(existsSync(join(place.fakeHome, "Projects")), false);
  assert.deepEqual(fixturesOf([{ fixtures: ["dsh", "zcode"] }, { fixtures: ["zcode"] }, {}]), ["dsh", "zcode"]);
  // Earlier fixtures left a program and a variable; this round names none that writes them.
  writeFileSync(join(place.bin, "left-over"), "#!/bin/sh\n");
  addEnv(place, { LEFT_OVER: "1" });
  assert.match(seed(place, ["dsh"])[0], /13 个上报过的，4 个关着.*来源：/);
  assert.deepEqual(readdirSync(place.bin), []);
  // The one variable the dsh fixture asks for names the stand-in it built; the one left over is gone.
  assert.deepEqual(extraEnv(place), { DSH_DESKTOP_APP: join(place.fakeHome, "Applications", "DeepSeek Harness.app") });
  assert.deepEqual(Object.keys(isolatedEnv(place, { paseo: "/tools", node: "/node/bin" })).sort(), ["DSH_DESKTOP_APP", "GIT_ASKPASS", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "PASEO_HOME", "PATH", "SHELL", "TMPDIR"]);
  // …and the clearing is the fixture's own to do, not something left to whoever calls it.
  writeFileSync(join(place.bin, "left-over"), "");
  clearFakes(place);
  assert.deepEqual(readdirSync(place.bin), []);
});

test("三个插件的假数据各建各的，都在实例目录里：飞书有假的 lark-cli，zcode 和 dsh 的环境把它们各自要启动的程序指到假的上", (t) => {
  const place = instance(t);
  seed(place, ["lark-bot", "dsh", "zcode"]);
  const env = isolatedEnv(place, { paseo: "/tools", node: "/node/bin" });
  // The lark-bot plugin finds its program on the PATH; the fake is the only lark-cli that PATH can reach.
  assert.equal(env.PATH.split(":")[0], place.bin);
  assert.equal(existsSync(join(place.bin, "lark-cli")), true);
  const settings = JSON.parse(readFileSync(join(place.home, "plugin-settings", "lark-bot", "lark_bot.json"), "utf8"));
  assert.deepEqual(settings.values.chats.map(({ chatName }) => chatName), ["设计评审", "故障值班"]);
  // The zcode plugin looks for its program at an absolute path the fake HOME does not reach, and would start the real one;
  // the variable names a file that exists, which is the only thing that makes it look no further.
  assert.equal(env.ZCODE_CLI_PATH, join(place.bin, "zcode-app-server.cjs"));
  assert.equal(existsSync(env.ZCODE_CLI_PATH), true);
  const catalog = JSON.parse(readFileSync(join(place.bin, "zcode-catalog.json"), "utf8"));
  assert.equal(catalog.skills.length, 20);
  // The keys of the accounts are not keys.
  const providers = readFileSync(join(place.fakeHome, ".zcode/v2/provider_config.json"), "utf8");
  assert.equal((providers.match(/not-a-real-key-[abc]{32}/g) ?? []).length, 3);
  // The dsh plugin does the same for the desktop app at /Applications. Its stand-in carries a real archive, which is
  // what the Electron host reads a path into: two pickles, the index behind them, the files behind that.
  const app = join(place.fakeHome, "Applications", "DeepSeek Harness.app");
  assert.equal(env.DSH_DESKTOP_APP, app);
  assert.equal(existsSync(join(app, "Contents", "Resources", "runtime", "cli", "bin", "dsh")), true);
  const archive = readFileSync(join(app, "Contents", "Resources", "app.asar"));
  assert.equal(archive.readUInt32LE(0), 4);
  const index = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)).toString("utf8"));
  assert.deepEqual(Object.keys(index.files.dsh.files["node_modules"].files["@deepseek-ai"].files.dsh.files), ["lib", "package.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(place.home, "plugin-data", "dsh", "cli.json"), "utf8")), { order: ["global", "desktop", "path", "npx"] });
  // Each fixture removes only what it wrote: the others' files are still there after it ran again.
  seed(place, ["dsh"]);
  assert.equal(existsSync(join(place.fakeHome, ".zcode/v2/provider_config.json")), true);
  assert.equal(JSON.parse(readFileSync(join(place.home, "plugin-data", "dsh", "skills.json"), "utf8")).known["dsh-help"].source, "bundled");
});

test("status 只看不动：端口被别的进程占着时写进 notes，不抛错（会动手的命令才拒绝）", (t) => {
  // Read from an instance directory of this test's own: what the default one holds is no concern of this test.
  const place = instance(t);
  assert.deepEqual(status(place, { listening: () => [] }), { dir: place.dir, daemon: [], chrome: [], plugins: [] });
  // Another instance's daemon on the port, and no pid file of this one's: said, and nothing else.
  const taken = status(place, { listening: (port) => (port === 6798 ? ["4242"] : ["4243"]) });
  assert.deepEqual(taken.daemon, []);
  assert.deepEqual(taken.chrome, []);
  assert.deepEqual(taken.notes, ["端口 6798 被 4242 占着，它不是这个隔离实例的守护进程（pid 文件记的是 null）：什么都不动", `端口 9334 被 4243 占着，它不是这个实例的无头 Chrome（profile 不是 ${place.profile}）：什么都不动`]);
});

test("是不是这次启动的进程：本身，或者最多往上三代；再远或者 pid 文件没记，就不算", () => {
  const parents = { 10: "5", 5: "2", 2: "1", 7: "10" };
  const parent = (pid) => parents[pid] ?? null;
  assert.equal(descendsFrom(10, 5, parent), true);
  assert.equal(descendsFrom(7, 5, parent), true);
  assert.equal(descendsFrom(7, 2, parent), true);
  assert.equal(descendsFrom(10, 1, parent), false);
  assert.equal(descendsFrom(10, null, parent), false);
  assert.equal(descendsFrom(10, 99, parent), false);
});

test("基线按版本的哈希存放：git 里的内容解到实例目录下，版本变了就是另一份，旧的那份不留", (t) => {
  const dir = `/tmp/paseo-ui-shots-test-${process.pid}`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = `${dir}/repo`;
  const plugin = `${repo}/paseo-git`;
  mkdirSync(plugin, { recursive: true });
  const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  writeFileSync(`${plugin}/paseo-plugin.json`, '{ "id": "git-manager" }\n');
  writeFileSync(`${plugin}/client.js`, "before\n");
  const init = git("init", "-q", "-b", "main");
  assert.equal(init.status, 0, init.stderr);
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const place = layout({ dir, port: 6798, debugPort: 9334 });
  const tour = { id: "paseo-git" };
  const hash = (ref) => git("rev-parse", ref).stdout.trim();
  // What is committed is the baseline, and only that.
  writeFileSync(`${plugin}/client.js`, "uncommitted\n");
  assert.deepEqual(baseline(repo, place, [tour], { base: "main" }).map(({ id, path }) => [id, path === join(place.dir, "baseline", hash("main"), "paseo-git")]), [["git-manager", true]]);
  assert.equal(readFileSync(`${place.dir}/baseline/${hash("main")}/paseo-git/client.js`, "utf8"), "before\n");
  git("add", "-A");
  git("commit", "-q", "-m", "b");
  baseline(repo, place, [tour], { base: "main" });
  assert.equal(readFileSync(`${place.dir}/baseline/${hash("main")}/paseo-git/client.js`, "utf8"), "uncommitted\n");
  assert.deepEqual(readdirSync(`${place.dir}/baseline`), [hash("main")]);
  assert.throws(() => baseline(repo, place, [tour], { base: "no-such-rev" }), /找不到版本 no-such-rev/);
});

// ---- the scan ----------------------------------------------------------------------------------

test("不该出现的文字：每种都认得出，前后挨着字母数字的不算", () => {
  const rules = (text) => wordsIn(text).map(({ rule }) => rule);
  assert.deepEqual(rules("已加载 undefined 条"), ["undefined"]);
  assert.deepEqual(rules("[object Object]"), ["object"]);
  assert.deepEqual(rules("共 NaN 个"), ["NaN"]);
  assert.deepEqual(rules("值是 null"), ["null"]);
  assert.deepEqual(rules("${item.name}"), ["template"]);
  assert.deepEqual(rules("TypeError: x is not a function"), ["error name"]);
  assert.deepEqual(rules("ECONNREFUSED"), ["error code"]);
  assert.deepEqual(rules("git.pull.failed"), ["untranslated key"]);
  assert.deepEqual(rules('{"id": "a"}'), ["raw JSON"]);
  assert.deepEqual(rules("Invalid Date"), ["Invalid Date"]);
  assert.deepEqual(rules("TODO 写完这段"), ["placeholder copy"]);
  assert.deepEqual(rules("分支（）"), ["empty brackets"]);
  assert.deepEqual(rules("去 platform.deepseek.com 创建 API Key，或 api.openai.com"), []);
  assert.deepEqual(rules("共 32 个提交，main 领先 2 落后 1"), []);
  assert.deepEqual(rules("v1.0.0 和 release/1.0"), []);
  assert.deepEqual(rules("ConnectionError 是这个类"), []);
});

test("等宽字体的文字不读：代码、哈希、差异里这些词是应该出现的", () => {
  const page = { texts: [{ text: "undefined", mono: true }, { text: "undefined", mono: false }], unnamed: [], small: [], cut: [], faint: [], notices: [], retry: true };
  assert.deepEqual(findings(page).map(({ rule }) => rule), ["undefined"]);
});

test("对比度：黑白是 21，同样的颜色是 1；不到 4.5 的小字算问题，够大的字 3 就够", () => {
  assert.equal(Math.round(contrast([0, 0, 0], [255, 255, 255])), 21);
  assert.equal(contrast([10, 10, 10], [10, 10, 10]), 1);
  const page = (size, weight) => ({ texts: [], unnamed: [], small: [], cut: [], faint: [{ text: "行号", color: [120, 120, 120], background: [255, 255, 255], size, weight }], notices: [], retry: true });
  assert.equal(contrast([120, 120, 120], [255, 255, 255]) < CONTRAST.text, true);
  assert.equal(findings(page(12, 400)).length, 1);
  assert.equal(findings(page(CONTRAST.largePx, 400)).length, 0);
  assert.equal(findings(page(CONTRAST.largeBoldPx, CONTRAST.bold)).length, 0);
  assert.equal(findings(page(CONTRAST.largeBoldPx, 400)).length, 1);
  assert.equal(findings(page(12, 400), { contrast: false }).length, 0);
});

test("没名字的控件、被截掉的文字、被盖住的文字、说了失败却没有重试，各说一条；同一句只说一次", () => {
  const page = {
    texts: [{ text: "undefined", mono: false }, { text: "undefined", mono: false }],
    unnamed: [{ tag: "button", role: null, width: 24, height: 24, placeholder: null }],
    small: [{ tag: "button", role: null, width: 16, height: 16, name: "全选" }],
    cut: [{ text: "被截掉的那一行", x: 12, y: 0 }],
    covered: [{ text: "作者", width: 2, height: 10 }, { text: "作者", width: 2, height: 10 }],
    faint: [],
    notices: ["加载失败：ECONNREFUSED"],
    retry: false,
  };
  const found = findings(page);
  assert.deepEqual(found.map(({ rule }) => rule), ["undefined", "unnamed control", "cut off", "covered text", "failure without retry"]);
  assert.match(found.find(({ rule }) => rule === "covered text").message, /文字被盖住了："作者" 的最边上压着一个 2×10 的色块/);
  // A page read before there was such a rule has no list of it.
  assert.deepEqual(findings({ ...page, covered: undefined }).map(({ rule }) => rule), ["undefined", "unnamed control", "cut off", "failure without retry"]);
  assert.equal(findings(page, { targets: true }).filter(({ rule }) => rule === "small target").length, 1);
  assert.match(summarize(found), /^undefined ×1、/);
  assert.equal(summarize([]), "没有发现问题");
});

// ---- the reports ------------------------------------------------------------------------------

const row = (view, theme, width, rest = {}) => ({ tour: "paseo-git", view, theme, width, still: `paseo-git/${view}-${theme}-${width}.png`, ...rest });
const found = (...messages) => messages.map((message) => ({ rule: "faint text", message }));

test("索引和图册：一张一行，出错的和有问题的标出来，数字对得上", () => {
  const rows = [row("log", "light", 1280), row("diff", "light", 1280, { findings: found("文字对比度只有 3.67:1：\"1\"", "文字对比度只有 4.4:1：\"@@\"") }), row("diff", "dark", 400, { error: "no control 改动" })];
  assert.deepEqual(totals(rows), { stills: 3, flagged: 1, failed: 1, findings: 2 });
  const md = indexMd("试拍", rows);
  assert.match(md, /截图 3 张 · 有问题的 1 张（共 2 处）· 出错的 1 张/);
  assert.match(md, /\[图\]\(.\/paseo-git\/diff-light-1280\.png\)/);
  assert.match(md, /faint text ×2/);
  const html = galleryHtml("试拍", rows);
  assert.match(html, /src="paseo-git\/log-light-1280\.png"/);
  assert.equal(html.match(/class="flagged"/g).length, 2);
  assert.match(html, /没有发现问题/);
});

test("前后对比：同一张并排，只有一边有的说一声；新出现的问题单独挑出来", () => {
  const before = [row("log", "light", 1280, { findings: found("老问题") }), row("diff", "light", 1280, { findings: found("老问题") }), row("gone", "light", 1280)];
  const after = [row("log", "light", 1280, { findings: found("老问题") }), row("diff", "light", 1280, { findings: found("老问题", "新问题") }), row("new", "light", 1280)];
  const pairs = pairsOf(before, after);
  assert.deepEqual(pairs.map(({ key }) => key), ["paseo-git/log/light/1280", "paseo-git/diff/light/1280", "paseo-git/gone/light/1280", "paseo-git/new/light/1280"]);
  assert.equal(pairs[2].after, undefined);
  assert.equal(pairs[3].before, undefined);
  assert.deepEqual(introduced(before, after), [{ key: "paseo-git/diff/light/1280", findings: ["faint text|新问题"] }]);
  assert.deepEqual(introduced(after, after), []);
  const page = { before: { root: "..", tag: "before（main）", rows: before }, after: { root: ".", tag: "after", rows: after }, title: "main → 当前" };
  const html = compareHtml(page);
  assert.match(html, /src="\.\.\/paseo-git\/log-light-1280\.png"/);
  assert.match(html, /src="paseo-git\/new-light-1280\.png"/);
  assert.equal(html.match(/没有这一张/g).length, 2);
  assert.match(compareMd(page), /\| 改前 \| 改后 \|/);
});

test("图册里的文字都转义了", () => {
  const html = galleryHtml("<script>", [row("log", "light", 1280, { error: '<img src=x onerror="alert(1)">', findings: [] })]);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /&lt;script&gt;/);
});

// ---- the tours --------------------------------------------------------------------------------

const VIEW = { name: "log", run: "" };

test("导览该有的都要有：ready，panel 要 workspace，screen 要 entry，settings 要 screen，view 的名字要规整且不重复", () => {
  assert.deepEqual(checkTour({ id: "a", kind: "panel", ready: "x", workspace: "demo-shop", views: [VIEW] }, "a"), []);
  assert.deepEqual(checkTour({ id: "b", kind: "panel", views: [VIEW] }, "a"), ["id 应该是 a", "要有 ready：画出来之后它说的一句话（正则的 source）", "panel 要有 workspace：它所在工作区的文件夹"]);
  assert.deepEqual(checkTour({ id: "a", kind: "screen", views: [{ name: "x y", run: "" }, { name: "x y" }, { name: "ok" }] }, "a"), [
    "要有 ready：画出来之后它说的一句话（正则的 source）",
    "screen 要有 entry：侧栏里入口的名字",
    "view 的名字只能是字母、数字、-、_、.（x y）",
    "view 的名字重复：x y",
    "view x y 要有 run：一段页面代码",
    "view ok 要有 run：一段页面代码",
  ]);
  assert.deepEqual(checkTour({ id: "a", kind: "screen", entry: "E", views: [], sizes: [[1280]], themes: ["blue"] }, "a"), ["要有 ready：画出来之后它说的一句话（正则的 source）", "至少要有一个 view", "sizes 是 [[宽, 高], …]", "themes 只能有 light 和 dark"]);
  // A tour of the host's Settings: the page it starts from is named by the id the plugin registered it with.
  assert.deepEqual(checkTour({ id: "a", kind: "settings", ready: "x", views: [VIEW] }, "a"), ["settings 要有 screen：这一页的 id（插件 addSettingsScreen 时给的那个）"]);
  assert.deepEqual(checkTour({ id: "a", kind: "settings", ready: "x", screen: "z x", views: [VIEW] }, "a"), ["screen 只能是字母、数字、-、_、.（z x）"]);
  assert.deepEqual(checkTour({ id: "a", kind: "tablet", ready: "x", views: [VIEW] }, "a"), ["kind 只能是 panel、screen 或 settings"]);
  // On the tour itself, a page is where every view starts: that is a settings tour, not a panel's.
  assert.deepEqual(checkTour({ id: "a", kind: "panel", ready: "x", workspace: "demo-shop", screen: "git-manager-view", views: [VIEW] }, "a"), ["screen 写在导览上只有 settings 的导览能这么写：别的导览写在要点名设置页的那个 view 里"]);
  assert.deepEqual(checkTour({ id: "a", kind: "settings", ready: "x", screen: "zcode-skills", views: [VIEW, { name: "usage", screen: "zcode-usage", ready: "套餐", run: "" }] }, "a"), []);
});

test("画面点名了设置页就能自带 ready；别的时候写 ready 不算数，要说出来；ready 和 screen 的写法照样查", () => {
  const panel = (view) => ({ id: "a", kind: "panel", ready: "x", workspace: "demo-shop", views: [view] });
  // A view of a panel's tour may start from one of the plugin's settings pages, and then says what that page says once drawn.
  assert.deepEqual(checkTour(panel({ name: "settings", screen: "git-manager-view", ready: "密度", run: "" }), "a"), []);
  assert.deepEqual(checkTour(panel({ name: "log", ready: "别的", run: "" }), "a"), ["view log 的 ready 只在从设置页开始的画面里能写"]);
  assert.deepEqual(checkTour(panel({ name: "s", screen: "a b", ready: "x", run: "" }), "a"), ["view s 的 screen 只能是字母、数字、-、_、.（a b）"]);
  assert.deepEqual(checkTour(panel({ name: "s", screen: "a-b", ready: String(/密度/), run: "" }), "a"), ["view s 的 ready 写正则的 source（/…/.source），不带两头的斜杠（现在是 /密度/）"]);
  assert.deepEqual(checkTour(panel({ name: "s", screen: "a-b", ready: "[", run: "" }), "a"), ["view s 的 ready 不是一段合法的正则 source：["]);
  assert.deepEqual(checkTour(panel({ name: "s", screen: "a-b", ready: "", run: "" }), "a"), ["view s 的 ready 要有内容：这一页画出来之后它说的一句话（正则的 source）"]);
});

test("ready 是正则的 source：带斜杠的 String(/…/) 和写坏的正则都拦下，写对了才过", () => {
  const screen = (ready) => ({ id: "a", kind: "screen", entry: "E", ready, views: [VIEW] });
  assert.deepEqual(checkTour(screen("添加 Provider|添加第一个 Provider"), "a"), []);
  assert.deepEqual(checkTour(screen(String(/添加 Provider/)), "a"), ["ready 写正则的 source（/…/.source），不带两头的斜杠（现在是 /添加 Provider/）"]);
  assert.deepEqual(checkTour(screen("["), "a"), ["ready 不是一段合法的正则 source：["]);
  // What a correct ready becomes in the page's code: a regular expression, not the start of a comment.
  assert.equal(new RegExp(screen("已加载 \\d").ready).test("已加载 32 / 约 32 条"), true);
});

test("仓库里的八份导览都能读，格式都对；点名的假数据都存在，每份假数据也都有导览用到", async () => {
  const tours = await loadTours();
  assert.deepEqual(tours.map((tour) => tour.id).sort(), ["paseo-claude-models", "paseo-dsh", "paseo-generative-ui", "paseo-git", "paseo-lark-bot", "paseo-remote-browser", "paseo-token-usage", "paseo-zcode"]);
  assert.ok(tours.every((tour) => checkTour(tour, tour.id).length === 0));
  await assert.rejects(loadTours(["paseo-none"]), /没有导览 paseo-none/);
  // A tour that names a fixture there is not is refused when the data is to be built; a fixture no tour names is never built.
  assert.deepEqual([...fixturesOf(tours)].sort(), Object.keys(FIXTURES).sort());
  // Each tour is of the plugin its file is named for, and that plugin is in this checkout; a tour that spells the id out spells it as the manifest does.
  for (const tour of tours) {
    const id = pluginId(fileURLToPath(new URL(`../${tour.id}/`, import.meta.url)));
    assert.ok(id, `${tour.id} 的插件清单里要有 id`);
    if (tour.pluginId) assert.equal(tour.pluginId, id, tour.id);
  }
});

// ---- where a view starts, and what is read ----------------------------------------------------------------

test("从哪里开始、读哪一块：面板、页面、设置页各不相同；画面自己点了名，就是那一页、等那一句话", () => {
  const panel = { id: "paseo-git", kind: "panel", workspace: "demo-shop", ready: "perf" };
  assert.equal(startOf(panel, "git-manager", VIEW), 'await openPanel("git-manager", "perf");');
  assert.equal(scopeOf(panel, VIEW), `${PANEL}, ${OVERLAYS}`);
  const screen = { id: "paseo-lark-bot", kind: "screen", entry: "飞书机器人", ready: "话题会话" };
  assert.equal(startOf(screen, "lark-bot", VIEW), "await openScreen();");
  assert.equal(scopeOf(screen, VIEW), `${SURFACE}, ${OVERLAYS}`);
  const settings = { id: "paseo-zcode", kind: "settings", screen: "zcode-skills", ready: "共 \\d+ 个" };
  assert.equal(startOf(settings, "zcode", VIEW), "await openSettings();");
  // The plugin's part of a settings page carries no test id of its own: openSettings marks it once it is drawn, and it is read by the mark.
  assert.equal(SETTINGS, `[data-ui-shots-root="${SETTINGS_MARK}"]`);
  assert.equal(scopeOf(settings, VIEW), `${SETTINGS}, ${OVERLAYS}`);
  // A view's own page and sentence come over the tour's.
  const usage = { name: "usage", screen: "zcode-usage", ready: "套餐", run: "" };
  assert.equal(screenOf(settings, usage), "zcode-usage");
  assert.equal(screenOf(settings, VIEW), "zcode-skills");
  assert.equal(readyOf(settings, usage), "套餐");
  assert.equal(readyOf(settings, VIEW), "共 \\d+ 个");
  assert.deepEqual(headOf(settings, "zcode", usage), { plugin: "zcode", entry: "zcode", ready: "套餐" });
  // A view of a panel's tour that names a settings page starts there, and is read as one.
  const page = { name: "settings-view", screen: "git-manager-view", ready: "密度", run: "" };
  assert.equal(screenOf(panel, page), "git-manager-view");
  assert.equal(screenOf(panel, VIEW), null);
  assert.equal(startOf(panel, "git-manager", page), "await openSettings();");
  assert.equal(scopeOf(panel, page), `${SETTINGS}, ${OVERLAYS}`);
  assert.deepEqual(headOf(screen, "lark-bot", VIEW), { plugin: "lark-bot", entry: "飞书机器人", ready: "话题会话" });
});

test("设置页的地址按实例、插件、页面拼，是宿主设置的那一条，不带 h/", (t) => {
  const place = instance(t);
  writeFileSync(join(place.home, "server-id"), "srv_abc\n");
  assert.equal(settingsUrl(place, "zcode", "zcode-skills"), "http://127.0.0.1:6798/settings/hosts/srv_abc/plugins/zcode/zcode-skills");
});

test("每个画面打开的地址：点了名就是那一页设置；不然是插件页面自己的地址，或者面板所在的工作区", (t) => {
  const place = instance(t);
  writeFileSync(join(place.home, "server-id"), "srv_abc\n");
  const where = { place, workspaces: { "demo-shop": "wks_1" }, ui: { screenUrl: "http://127.0.0.1:6798/h/srv_abc/plugin/lark-bot/surface/lark-bot" } };
  const panel = { id: "paseo-git", kind: "panel", workspace: "demo-shop", ready: "perf" };
  assert.equal(addressOf(panel, where, "git-manager", VIEW), "http://127.0.0.1:6798/h/srv_abc/workspace/wks_1");
  assert.equal(addressOf(panel, where, "git-manager", { name: "settings", screen: "git-manager-view", ready: "密度", run: "" }), "http://127.0.0.1:6798/settings/hosts/srv_abc/plugins/git-manager/git-manager-view");
  const settings = { id: "paseo-zcode", kind: "settings", screen: "zcode-skills", ready: "共" };
  assert.equal(addressOf(settings, where, "zcode", VIEW), "http://127.0.0.1:6798/settings/hosts/srv_abc/plugins/zcode/zcode-skills");
  assert.equal(addressOf(settings, where, "zcode", { name: "usage", screen: "zcode-usage", ready: "套餐", run: "" }), "http://127.0.0.1:6798/settings/hosts/srv_abc/plugins/zcode/zcode-usage");
  assert.equal(addressOf({ id: "paseo-lark-bot", kind: "screen", entry: "飞书机器人", ready: "x" }, where, "lark-bot", VIEW), where.ui.screenUrl);
});

/**
 * A settings page as the host draws it, as plain objects — enough of an element for `openSettings`
 * to find its way: text that runs down from the children, a parent, what follows, `contains`,
 * attributes, and the mark the tool leaves.
 *
 * `content` is what the plugin's page says; `null` when the host has drawn no place for it yet.
 * `tabbed` is a plugin with several pages, whose pages sit under a strip of tabs; `flat` the row
 * of the title without the wrapper the button was measured in (0.21.1); `nested` the button in a
 * wrapper of its own with the title beside it, as 0.23.2 draws it.
 */
function settingsDom({ tabbed, flat = false, nested = false, content = "密度 标准", sidebar = false, hostSaid = "详情 git-manager" }) {
  const element = (own, attrs = {}) => ({
    own,
    attrs,
    marks: {},
    children: [],
    parentElement: null,
    get innerText() {
      return [this.own, ...this.children.map((child) => child.innerText)].filter(Boolean).join(" ");
    },
    get nextElementSibling() {
      const siblings = this.parentElement?.children ?? [];
      return siblings[siblings.indexOf(this) + 1] ?? null;
    },
    contains(other) {
      for (let node = other; node; node = node.parentElement) if (node === this) return true;
      return false;
    },
    setAttribute(name, value) {
      this.marks[name] = value;
    },
  });
  const under = (parent, ...children) => {
    for (const child of children) {
      child.parentElement = parent;
      parent.children.push(child);
    }
    return parent;
  };
  const name = element("Git 管理", { "data-testid": "plugin-page-name" });
  const title = element("Git 面板");
  const about = element("", { "aria-label": "关于 Git 面板" });
  const drawn = content === null ? null : element(content);
  // Measured on every plugin, at 1280 and at 400: the button and the title sit together in the row of the title, and what the
  // plugin draws follows that row. On 0.21.1 both are in a small wrapper inside the row; on 0.23.2 the button is in a wrapper
  // of its own, beside the title.
  const pair = flat ? [title, about] : nested ? [title, under(element(""), about)] : [under(element(""), title, about)];
  const row = under(element(""), ...pair);
  const screen = under(element(""), row, ...(drawn ? [drawn] : []));
  // What the host draws round the plugin's page, under the plugin's name: the strip of tabs above it when the plugin has
  // several pages, and its own block of details after it — other words than the plugin's, which may say what a drawn page
  // says all the same.
  const details = element(hostSaid);
  const wrapper = tabbed ? under(element(""), under(element(""), element("Git 代理 Git 面板"), screen), details) : under(element(""), screen, details);
  // Up from the plugin's name: its two lines, the row with the icon, then the column its pages are in.
  const column = under(element(""), under(element(""), under(element(""), under(element(""), name))), under(element(""), wrapper));
  const page = { name, title, about, drawn, row, screen, wrapper, details, column, all: [] };
  // The page without its settings sidebar: the column alone.
  const roots = [column];
  if (sidebar) {
    // Another "关于 …" elsewhere on the page, before the plugin's part, as the host's settings sidebar is — over a part of
    // the same shape (a row, and what follows it) that says what a drawn page says, whether or not the page has drawn.
    // Between it and the column, as measured, three wrappers: the detail pane, what scrolls in it, and what is scrolled.
    page.decoyButton = element("", { "aria-label": "关于 此设备" });
    page.decoy = under(element(""), under(element(""), page.decoyButton), element("密度 标准"));
    page.shell = under(element(""), under(element(""), under(element(""), under(element(""), page.decoy))), under(element(""), under(element(""), under(element(""), column))));
    roots.splice(0, 1, page.shell);
  }
  const walk = function* (node) {
    yield node;
    for (const child of node.children) yield* walk(child);
  };
  for (const root of roots) for (const node of walk(root)) page.all.push(node);
  return page;
}

/**
 * Runs `openSettings` from the page code over such a page, with time passing at once: what it
 * settled on. With `drawsAfter`, the page says what a drawn page says only once that many waits
 * have gone by — the second attempt's, at 60.
 */
const openSettingsOver = async (page, { plugin = "git-manager", ready = "密度", drawsAfter = 0, path = `/settings/hosts/srv_abc/plugins/${plugin}/git-manager-view` } = {}) => {
  const by = (selector) => {
    const [, attr, how, value] = /^\[([\w-]+)(\^?=)"(.*)"\]$/.exec(selector) ?? [];
    if (!attr) return [];
    return page.all.filter((node) => (how === "=" ? node.attrs[attr] === value : (node.attrs[attr] ?? "").startsWith(value)));
  };
  let waits = 0;
  const settled = await vm.runInNewContext(pageCode({ plugin, entry: plugin, ready }, "return await openSettings();"), {
    location: { pathname: path },
    document: { querySelector: (selector) => by(selector)[0] ?? null, querySelectorAll: (selector) => by(selector), body: { innerText: "整页的文字" } },
    setTimeout: (run) => {
      waits += 1;
      if (drawsAfter && waits === drawsAfter) page.drawn.own = "密度 标准";
      queueMicrotask(run);
      return 0;
    },
  });
  // What came back was made in the page's own world: brought over as plain values.
  return JSON.parse(JSON.stringify(settled));
};

test("在假的设置页上走一遍「等它画好」：有页签条的、只有一个页面的、按钮直接在标题行里的、按钮自己包了一层的（0.23.2），都认出插件那一块并做上标记；别处的「关于」不认；没画出来就说没画出来", async () => {
  for (const [shape, of] of [
    ["有页签条的插件", { tabbed: true }],
    ["只有一个页面的插件", { tabbed: false }],
    ["按钮直接在标题行里的", { tabbed: true, flat: true }],
    ["按钮自己包了一层的（0.23.2）", { tabbed: false, nested: true }],
  ]) {
    const page = settingsDom({ ...of, sidebar: true });
    assert.deepEqual(await openSettingsOver(page), { url: "/settings/hosts/srv_abc/plugins/git-manager/git-manager-view" }, shape);
    // The block that holds the row of the title and what the plugin draws: not the row alone, not the whole column, nor
    // what the host draws round it.
    assert.deepEqual(page.screen.marks, { "data-ui-shots-root": SETTINGS_MARK }, shape);
    assert.deepEqual(page.row.marks, {}, shape);
    assert.deepEqual(page.wrapper.marks, {}, shape);
    assert.deepEqual(page.column.marks, {}, shape);
    // The same words elsewhere on the page, under another "关于 …", are not the plugin's.
    assert.deepEqual(page.decoy.marks, {}, shape);
    assert.deepEqual(page.shell.marks, {}, shape);
  }
  // A page that takes a moment to draw is asked again, not given up on: this one draws on the second attempt.
  const slow = settingsDom({ tabbed: true, content: "" });
  assert.deepEqual(await openSettingsOver(slow, { drawsAfter: 60 }), { url: "/settings/hosts/srv_abc/plugins/git-manager/git-manager-view" });
  assert.deepEqual(slow.screen.marks, { "data-ui-shots-root": SETTINGS_MARK });
  // Not drawn yet, however long it is asked: it says so, and where it was.
  await assert.rejects(openSettingsOver(settingsDom({ tabbed: true, content: "" })), /the settings page of git-manager did not draw; at \/settings\/hosts\/srv_abc\/plugins\/git-manager\/git-manager-view; it says: 整页的文字/);
  // Nor do the host's own words round the plugin's page, though they say what a drawn page says — while the page is blank,
  // and when no place for it has been drawn at all: what is marked is never a block of the host's.
  for (const [tabbed, nested] of [[true, false], [false, false], [false, true]]) {
    for (const content of ["", null]) {
      const page = settingsDom({ tabbed, nested, content, hostSaid: "详情 密度 标准" });
      await assert.rejects(openSettingsOver(page), /did not draw/);
      const shape = `${tabbed ? "有页签条的插件" : "只有一个页面的插件"}${nested ? "，按钮自己包了一层" : ""}，${content === null ? "还没画出放内容的地方" : "内容还空着"}`;
      assert.deepEqual(page.screen.marks, {}, shape);
      assert.deepEqual(page.wrapper.marks, {}, shape);
      assert.deepEqual(page.details.marks, {}, shape);
    }
  }
  // Nor does the same words somewhere else on the page make it drawn: the search stops where the plugin's part ends.
  await assert.rejects(openSettingsOver(settingsDom({ tabbed: true, content: "", sidebar: true })), /did not draw/);
  // Another plugin's page is not this one's, whatever it says, on either address.
  await assert.rejects(openSettingsOver(settingsDom({ tabbed: true }), { path: "/settings/hosts/srv_abc/plugins/other/some-page" }), /did not draw/);
  await assert.rejects(openSettingsOver(settingsDom({ tabbed: true }), { path: "/plugins/hosts/srv_abc/other/some-page" }), /did not draw/);
  // The address 0.23.2 writes, reached from the one the tool opens, is this page too.
  const moved = "/plugins/hosts/srv_abc/git-manager/git-manager-view";
  assert.deepEqual(await openSettingsOver(settingsDom({ tabbed: true, nested: true }), { path: moved }), { url: moved });
  // A page that says something else than what was waited for is not drawn yet either: the sentence is the view's.
  await assert.rejects(openSettingsOver(settingsDom({ tabbed: true }), { ready: "代理地址" }), /did not draw/);
});

test("等设置页画好的那段页面代码：认这一页的地址、认插件自己那一块、等的就是那句话，画面自带的 ready 用画面的", () => {
  const settings = { id: "paseo-zcode", kind: "settings", screen: "zcode-skills", ready: "共 \\d+ 个" };
  const view = { name: "usage", screen: "zcode-usage", ready: "套餐（一）", run: "" };
  const code = pageCode(headOf(settings, "zcode", view), "await openSettings();");
  assert.match(code, /const openSettings = async \(\) =>/);
  // Where it must be, and whose part it waits for: the address as it was up to 0.21.1 and as 0.23.2 writes it, this plugin's either way.
  assert.match(code, /new RegExp\('\/\(\?:settings\/hosts\/\[\^\/\]\+\/plugins\|plugins\/hosts\/\[\^\/\]\+\)\/zcode\/'\)\.test\(location\.pathname\)/);
  // The sentence of the view, not of the tour — and inside a regular expression, where the brackets of a group mean what they say.
  assert.match(code, /const said = \/套餐（一）\/;/);
  assert.doesNotMatch(code, /const said = \/共/);
  // Marked the moment it is drawn, with what the scan then looks for.
  assert.ok(code.includes(`setAttribute('data-ui-shots-root', "${SETTINGS_MARK}")`));
  // The plugin's page is found from the button the host names "关于 <title>", never above the plugin's name.
  assert.match(code, /\[aria-label\^="关于 "\]/);
  assert.match(code, /\[data-testid="plugin-page-name"\]/);
});

test("每份导览的每个画面、读页面的那一步，拼出来的页面代码都能编译", async () => {
  // A `ready` written as String(/…/) once turned a line of it into a comment: every still of a round failed.
  for (const tour of await loadTours()) {
    const page = `${HOST} ${tour.page ?? ""}`;
    for (const view of tour.views) {
      const head = headOf(tour, tour.id, view);
      assert.doesNotThrow(() => new vm.Script(pageCode(head, `${page} ${startOf(tour, tour.id, view)} ${view.run}`)), `${tour.id}/${view.name}`);
      assert.doesNotThrow(() => new vm.Script(pageCode(head, `return (${collectInPage.toString()})(${JSON.stringify(scopeOf(tour, view))}, ${JSON.stringify(OVERLAYS)});`)), `${tour.id}/${view.name}：读页面`);
    }
  }
  assert.doesNotThrow(() => new vm.Script(pageCode({ plugin: "paseo", entry: "paseo", ready: "x" }, `${HOST} ${addProjectStep("/tmp/x")}`)), "建工作区");
});

// ---- the fakes --------------------------------------------------------------------------------

const BIN = fileURLToPath(new URL("./ui-shots/fixtures/bin/", import.meta.url));
const fake = (script, args, input) => spawnSync(process.execPath, [join(BIN, script), ...args], { encoding: "utf8", input, timeout: 10_000 });

test("假的 lark-cli：只回答看页面用得上的那几条，其余一律报错；消费事件时说一声就绪，然后一直等到标准输入关上", async (t) => {
  assert.match(fake("lark-cli.mjs", ["version"]).stdout, /1\.2\.0/);
  assert.deepEqual(JSON.parse(fake("lark-cli.mjs", ["config", "show"]).stdout), { appId: "cli_fake_app_0001", brand: "feishu" });
  const chats = JSON.parse(fake("lark-cli.mjs", ["im", "+chat-list", "--as", "bot", "--page-all", "--format", "json"]).stdout);
  assert.equal(chats.ok, true);
  assert.equal(chats.data.chats.length, 9);
  assert.ok(chats.data.chats.every(({ chat_id }) => chat_id.startsWith("oc_fake_")), "群 id 都是自己编的");
  const members = JSON.parse(fake("lark-cli.mjs", ["im", "+chat-members-list", "--chat-id", chats.data.chats[0].chat_id, "--member-types", "user", "--page-all", "--format", "json"]).stdout);
  assert.deepEqual(members.data.users.map(({ name }) => name).slice(0, 2), ["张三", "李四"]);
  // Sending, creating, anything that would reach Feishu or change what lark-cli holds: refused, so no step of a tour can do it.
  for (const args of [["api", "POST", "/open-apis/im/v1/messages"], ["config", "init"], ["auth", "login"]]) {
    const refused = fake("lark-cli.mjs", args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stdout, "", args.join(" "));
    assert.match(refused.stderr, /没有实现这条命令/);
  }

  // `event consume`: ready on stderr, as the real one says it is; then it waits, and leaves when stdin is closed.
  const child = spawn(process.execPath, [join(BIN, "lark-cli.mjs"), "event", "consume", "im.message.receive_v1", "--as", "bot"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const said = new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => reject(new Error(`假的 lark-cli 什么都没说：${err}`)), 8000);
    child.stderr.on("data", (chunk) => {
      err += chunk;
      if (err.includes("ready")) {
        clearTimeout(timer);
        resolve(err.trim());
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`假的 lark-cli 没有等，退出了（${code}）：${err}`));
    });
  });
  assert.equal(await said, "[event] ready event_key=im.message.receive_v1");
  const ended = new Promise((resolve) => child.on("exit", resolve));
  child.stdin.end();
  assert.equal(await ended, 0);
});

test("假的 zcode app-server：只认 app-server --stdio，只答应 skills/referenceCatalog，别的都说没这个方法，每一步都记在旁边的日志里", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-ui-shots-fake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(BIN, "zcode-app-server.cjs"), join(dir, "zcode-app-server.cjs"));
  const catalog = { skills: [{ name: "pdf", path: "/nowhere/pdf/SKILL.md" }] };
  writeFileSync(join(dir, "zcode-catalog.json"), JSON.stringify(catalog));
  // Started with any other words, it refuses: the plugin starts it with exactly these.
  assert.equal(spawnSync(process.execPath, [join(dir, "zcode-app-server.cjs"), "app-server"], { encoding: "utf8" }).status, 2);
  const child = spawn(process.execPath, [join(dir, "zcode-app-server.cjs"), "app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  // "close", not "exit": only then has everything it said arrived.
  const closed = new Promise((resolve) => child.on("close", resolve));
  const ask = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  ask({ id: 1, method: "skills/referenceCatalog", params: {} });
  // What the plugin asks for as soon as the host connects — a session, on the real one — is declined here.
  ask({ id: 2, method: "session/create", params: {} });
  // A notification carries no id and is given no answer.
  ask({ method: "initialized", params: {} });
  child.stdin.end();
  assert.equal(await closed, 0);
  assert.deepEqual(
    out.trim().split("\n").map((line) => JSON.parse(line)),
    [
      { id: 1, result: catalog },
      { id: 2, error: { code: -32601, message: "Method not found: session/create" } },
    ],
  );
  assert.match(readFileSync(join(dir, "zcode-app-server.log"), "utf8"), /\d+ start\n.*request skills\/referenceCatalog\n.*request session\/create\n$/);
});
