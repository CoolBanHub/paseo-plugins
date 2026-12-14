import assert from "node:assert/strict";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { baseline, fails, parseArgs, repoRoot, sizesOf, themesOf, verdict, viewsOf } from "./ui-shots/cli.mjs";
import { configFor, descendsFrom, init, isolatedEnv, layout, pluginsOf, status, withPlugins } from "./ui-shots/instance.mjs";
import { pageCode } from "./ui-shots/driver.mjs";
import { HOST, OVERLAYS } from "./ui-shots/host.mjs";
import { larkBot } from "./ui-shots/fixtures/lark-bot.mjs";
import { compareHtml, compareMd, galleryHtml, indexMd, introduced, pairsOf, totals } from "./ui-shots/report.mjs";
import { CONTRAST, collectInPage, contrast, findings, summarize, wordsIn } from "./ui-shots/scan.mjs";
import { addProjectStep, scopeOf, startOf } from "./ui-shots/shoot.mjs";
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

test("隔离的环境里只有实例自己的：假的 HOME、隔离的 PASEO_HOME、不读系统配置也不问密码的 git，没有这个 shell 的任何东西", () => {
  const place = layout();
  const env = isolatedEnv(place, { paseo: "/tools", node: "/node/bin" });
  assert.equal(env.HOME, place.fakeHome);
  assert.equal(env.PASEO_HOME, place.home);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_ASKPASS, "/usr/bin/false");
  assert.equal(env.TMPDIR, place.tmp);
  assert.equal(env.PATH, "/tools:/node/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  assert.deepEqual(Object.keys(env).sort(), ["GIT_ASKPASS", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "PASEO_HOME", "PATH", "SHELL", "TMPDIR"]);
});

test("status 只看不动：端口被别的进程占着时写进 notes，不抛错（会动手的命令才拒绝）", () => {
  const place = layout({ port: 6798, debugPort: 9334 });
  assert.deepEqual(status(place, { listening: () => [] }), { dir: place.dir, daemon: [], chrome: [], plugins: [] });
  // Another instance's daemon on the port, and no pid file of this one's: said, and nothing else.
  const taken = status(place, { listening: (port) => (port === 6798 ? ["4242"] : ["4243"]) });
  assert.deepEqual(taken.daemon, []);
  assert.deepEqual(taken.chrome, []);
  assert.deepEqual(taken.notes, ["端口 6798 被 4242 占着，它不是这个隔离实例的守护进程（pid 文件记的是 null）：什么都不动", "端口 9334 被 4243 占着，它不是这个实例的无头 Chrome（profile 不是 /tmp/paseo-ui-shots/chrome-profile）：什么都不动"]);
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

test("导览该有的都要有：ready，panel 要 workspace，screen 要 entry，view 的名字要规整且不重复", () => {
  assert.deepEqual(checkTour({ id: "a", kind: "panel", ready: "x", workspace: "demo-shop", views: [{ name: "log", run: "" }] }, "a"), []);
  assert.deepEqual(checkTour({ id: "b", kind: "panel", views: [{ name: "log", run: "" }] }, "a"), ["id 应该是 a", "要有 ready：画出来之后它说的一句话（正则的 source）", "panel 要有 workspace：它所在工作区的文件夹"]);
  assert.deepEqual(checkTour({ id: "a", kind: "screen", views: [{ name: "x y", run: "" }, { name: "x y" }, { name: "ok" }] }, "a"), [
    "要有 ready：画出来之后它说的一句话（正则的 source）",
    "screen 要有 entry：侧栏里入口的名字",
    "view 的名字只能是字母、数字、-、_、.（x y）",
    "view 的名字重复：x y",
    "view x y 要有 run：一段页面代码",
    "view ok 要有 run：一段页面代码",
  ]);
  assert.deepEqual(checkTour({ id: "a", kind: "screen", entry: "E", views: [], sizes: [[1280]], themes: ["blue"] }, "a"), ["要有 ready：画出来之后它说的一句话（正则的 source）", "至少要有一个 view", "sizes 是 [[宽, 高], …]", "themes 只能有 light 和 dark"]);
});

test("ready 是正则的 source：带斜杠的 String(/…/) 和写坏的正则都拦下，写对了才过", () => {
  const screen = (ready) => ({ id: "a", kind: "screen", entry: "E", ready, views: [{ name: "log", run: "" }] });
  assert.deepEqual(checkTour(screen("添加 Provider|添加第一个 Provider"), "a"), []);
  assert.deepEqual(checkTour(screen(String(/添加 Provider/)), "a"), ["ready 写正则的 source（/…/.source），不带两头的斜杠（现在是 /添加 Provider/）"]);
  assert.deepEqual(checkTour(screen("["), "a"), ["ready 不是一段合法的正则 source：["]);
  // What a correct ready becomes in the page's code: a regular expression, not the start of a comment.
  assert.equal(new RegExp(screen("已加载 \\d").ready).test("已加载 32 / 约 32 条"), true);
});

test("仓库里的导览都能读，格式都对", async () => {
  const tours = await loadTours();
  assert.deepEqual(tours.map((tour) => tour.id).sort(), ["paseo-claude-models", "paseo-git", "paseo-lark-bot"]);
  assert.ok(tours.every((tour) => checkTour(tour, tour.id).length === 0));
  await assert.rejects(loadTours(["paseo-none"]), /没有导览 paseo-none/);
});

test("每份导览的每一步、读页面的那一步，拼出来的页面代码都能编译", async () => {
  // A `ready` written as String(/…/) once turned a line of it into a comment: every still of a round failed.
  for (const tour of await loadTours()) {
    const head = { plugin: tour.id, entry: tour.entry ?? tour.id, ready: tour.ready };
    const start = `${HOST} ${tour.page ?? ""} ${startOf(tour, tour.id)}`;
    for (const view of tour.views) {
      assert.doesNotThrow(() => new vm.Script(pageCode(head, `${start} ${view.run}`)), `${tour.id}/${view.name}`);
    }
    assert.doesNotThrow(() => new vm.Script(pageCode(head, `return (${collectInPage.toString()})(${JSON.stringify(scopeOf(tour))}, ${JSON.stringify(OVERLAYS)});`)), `${tour.id}：读页面`);
  }
  assert.doesNotThrow(() => new vm.Script(pageCode({ plugin: "paseo", entry: "paseo", ready: "x" }, `${HOST} ${addProjectStep("/tmp/x")}`)), "建工作区");
});


test("lark-bot fixture writes a demo binding only under the isolated home", (t) => {
  const dir = "/tmp/paseo-ui-shots-test-lark-" + process.pid;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const place = layout({ dir, port: 6798, debugPort: 9334 });
  const file = larkBot(place);
  const settings = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(file.startsWith(place.home), true);
  assert.equal(settings.version, 4);
  assert.equal(settings.values.chats[0].chatName, "验收演示群");
  assert.equal(settings.values.chats[0].issueTracking, "off");
});
