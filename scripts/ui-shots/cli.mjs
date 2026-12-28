import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { demoShop } from "./fixtures/demo-shop.mjs";
import { dsh } from "./fixtures/dsh.mjs";
import { larkBot } from "./fixtures/lark-bot.mjs";
import { zcode } from "./fixtures/zcode.mjs";
import { clearFakes, init, layout, pluginId, reload, start, status, stop, teardown, tools } from "./instance.mjs";
import { compareHtml, compareMd, galleryHtml, indexMd, introduced, totals } from "./report.mjs";
import { ensureWorkspace, shoot } from "./shoot.mjs";
import { loadTours } from "./tours.mjs";

// The one command every acceptance round needs, where each round used to write its own scripts:
//
//   node scripts/ui-shots.mjs run --base main        a before and an after of every tour, and the two side by side
//   node scripts/ui-shots.mjs shoot                  stills of every tour in the instance that is up
//   node scripts/ui-shots.mjs start | stop | status  the isolated instance and its headless Chrome
//   node scripts/ui-shots.mjs init | seed | use      the instance's home, its fake data, and the plugins it loads
//   node scripts/ui-shots.mjs workspace              the workspace a panel tour opens in
//   node scripts/ui-shots.mjs reload <plugin id>     one plugin of the instance, after its code changed
//   node scripts/ui-shots.mjs baseline --base main   the plugins as they were at a revision, for the "before"
//   node scripts/ui-shots.mjs compare <before> <after>
//   node scripts/ui-shots.mjs teardown               stop everything and remove the instance's directory
//
//   --dir --port --debug-port     where the instance lives and listens (/tmp/paseo-ui-shots, 6799, 9333)
//   --paseo --chrome              where the two are, when not where this run looks
//   --root                        the checkout whose plugins are the "after" (this one; another
//                                 worktree's, to compare a branch this tool is not on)
//   --out                         where the stills go (artifacts/acceptance/ui-shots, which is not committed)
//   --tour --view --size --theme  a part of the walk: --size 1280x860,400x860 --theme dark
//   --allow-findings              report findings, do not fail on them (a still not taken still fails)
//   --no-contrast                 do not read how faint the text is
//   --targets                     also read whether a control is under 24 x 24 css px
//   --keep                        leave the instance up at the end of a run

export const USAGE = [
  ["run", "--base main：改前（基线）和改后各拍一遍，并排成对比页"],
  ["shoot", "拍当前加载着的插件"],
  ["start", "启动隔离实例和无头 Chrome"],
  ["stop", "停下它们，保留目录"],
  ["status", "什么在跑、插件从哪里加载"],
  ["init", "建实例的目录和配置"],
  ["seed", "建假数据：导览点名的那几份，或 --fixture 另指；--conflict 留一个冲突的合并"],
  ["use", "把配置指到各个插件的目录（--plugin paseo-git[=路径]）"],
  ["workspace", "给面板导览建工作区"],
  ["reload", "reload 一个插件"],
  ["baseline", "把插件在某个版本上的样子准备出来（--base main）"],
  ["compare", "把两次拍摄并排：compare <改前目录> <改后目录>"],
  ["teardown", "停下并删除实例的目录"],
].map(([name, said]) => `  ${name.padEnd(10)}${said}`).join("\n");

/** The options that are switches: they take no value, so the word after one is never theirs. */
const SWITCHES = new Set(["help", "allow-findings", "no-contrast", "targets", "keep", "conflict", "fresh"]);

/** `--name value`, `--name=value`, a switch on its own (true); everything else in order. A name given twice makes a list. */
export function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const cut = arg.indexOf("=");
    const name = arg.slice(2, cut > 0 ? cut : undefined);
    const value = SWITCHES.has(name) ? true : cut > 0 ? arg.slice(cut + 1) : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    (options[name] ??= []).push(value);
  }
  return { command: positional[0], args: positional.slice(1), options };
}

/** The last value of an option, or `fallback`. */
const one = (options, name, fallback) => (options[name] ? options[name].at(-1) : fallback);
/** Every value of an option, commas apart, or `fallback`. */
const many = (options, name, fallback) => (options[name] ? options[name].flatMap((value) => String(value).split(",")).filter(Boolean) : fallback);

/** `1280x860,400x860` as `[[1280, 860], [400, 860]]`, each a width and a height in css px; anything else is refused. */
export function sizesOf(said) {
  if (!said) return undefined;
  const sizes = said.split(",").map((size) => size.split("x").map(Number));
  if (!sizes.length || sizes.some((size) => size.length !== 2 || !size.every((px) => Number.isInteger(px) && px > 0))) {
    throw new Error(`--size 要写成 宽x高，用逗号分开（现在是 ${said}）`);
  }
  return sizes;
}

/** The themes asked for, or both; any other name is refused rather than photographed as light. */
export function themesOf(said) {
  if (!said) return undefined;
  const themes = said.split(",").filter(Boolean);
  if (!themes.length || themes.some((theme) => theme !== "light" && theme !== "dark")) throw new Error(`--theme 只能是 light、dark（现在是 ${said}）`);
  return themes;
}

/** Whether a command fails on how its stills came out: a still nobody could take always — it is evidence that is missing, not a finding —, a finding only without `--allow-findings`. */
export const fails = ({ failed = 0, flagged = 0 }, strict) => failed > 0 || (flagged > 0 && strict);

/** Why a round is not clean: the stills that could not be taken — on either side, for a still nobody took proves nothing on both — and what the later run shows that the earlier one did not. What was wrong before and still is, is not the change's doing. */
export function verdict(beforeRows, afterRows) {
  return { failed: [...beforeRows, ...afterRows].filter((row) => row.error).length, fresh: introduced(beforeRows, afterRows) };
}

const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
/** The checkout this file is in, without a slash at the end. */
export const repoRoot = () => fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

/** `paseo-git`, a plugin of this checkout, or `paseo-git=/elsewhere/paseo-git`, one built somewhere else. */
function named(root, said) {
  const cut = said.indexOf("=");
  const path = cut > 0 ? resolve(said.slice(cut + 1)) : join(root, said);
  const id = pluginId(path);
  if (!id) throw new Error(`${path} 里没有带 id 的 paseo-plugin.json`);
  return { id, path };
}

/** The plugins the tours walk, in this checkout. */
const current = (root, tours) => tours.map((tour) => ({ id: tour.pluginId ?? pluginId(join(root, tour.id)), path: join(root, tour.id) }));

/** Installs a plugin directory's dependencies when it has none: the daemon bundles its client from them. */
function withDependencies(path) {
  if (existsSync(join(path, "node_modules")) || !existsSync(join(path, "package-lock.json"))) return;
  console.log(`装依赖：${path}`);
  const run = spawnSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: path, stdio: "inherit" });
  if (run.status !== 0) throw new Error(`在 ${path} 里 npm ci 失败`);
}

/**
 * The plugins as they were at a revision, under the instance's directory, ready to be loaded instead
 * of this checkout's. Named by the revision's hash, not by what it was called: a `main` that moved on
 * is another baseline, never the one an earlier round left.
 */
export function baseline(root, place, tours, { base = "main", fresh = false } = {}) {
  const revision = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${base}^{commit}`], { encoding: "utf8" });
  if (revision.status !== 0) throw new Error(`在这个检出里找不到版本 ${base}`);
  const hash = revision.stdout.trim();
  const baselines = join(place.dir, "baseline");
  const directory = join(baselines, hash);
  // What another revision left is not the baseline of this round; its dependencies take room.
  if (existsSync(baselines)) {
    for (const other of readdirSync(baselines)) if (other !== hash) rmSync(join(baselines, other), { recursive: true, force: true });
  }
  const plugins = [];
  for (const tour of tours) {
    const target = join(directory, tour.id);
    if (fresh && existsSync(target)) rmSync(target, { recursive: true, force: true });
    if (!existsSync(join(target, "paseo-plugin.json"))) {
      mkdirSync(target, { recursive: true });
      // Read through git, so what is uncommitted in a worktree never leaks into the baseline.
      const archive = spawnSync("git", ["-C", root, "archive", hash, tour.id], { maxBuffer: 512 * 1024 * 1024 });
      if (archive.status !== 0) throw new Error(`git archive ${base} ${tour.id} 失败：${archive.stderr.toString().trim().slice(0, 200)}`);
      // The archive holds the plugin's directory as its top folder: its contents are what goes into the target.
      const untar = spawnSync("tar", ["-x", "-C", target, "--strip-components=1"], { input: archive.stdout });
      if (untar.status !== 0) throw new Error(`解不开 ${base} 上的 ${tour.id}`);
    }
    const id = pluginId(target);
    if (!id) throw new Error(`${target} 里没有带 id 的 paseo-plugin.json：基线没建好（--fresh 重建）`);
    withDependencies(target);
    plugins.push({ id, path: target });
  }
  return plugins;
}

/** The fake data there is, by the name a tour asks for. Each builds under the instance's directory and nowhere else. */
export const FIXTURES = { "demo-shop": demoShop, "lark-bot": larkBot, dsh, zcode };

/** Builds the fake data the tours name — and only that: what earlier fixtures left for the instance to run goes first. */
export function seed(place, names, { conflict = false } = {}) {
  // Asked for first: a name there is no fixture for is refused before anything is cleared or built.
  const unknown = names.filter((name) => !FIXTURES[name]);
  if (unknown.length) throw new Error(`没有叫 ${unknown.join("、")} 的假数据（有：${Object.keys(FIXTURES).sort().join("、")}）`);
  mkdirSync(place.dir, { recursive: true });
  // The programs in bin and the environment of env.json are there for the daemon when it starts; a round that does not
  // name the fixture that wrote them must not run with them still there.
  clearFakes(place);
  const built = [];
  for (const name of names) {
    const said = FIXTURES[name](place, { conflict });
    built.push(said);
    console.log(`假数据 ${name}：${said}`);
  }
  return built;
}

/** The fake data the given tours name, each once, in the order they are first named. */
export const fixturesOf = (tours) => [...new Set(tours.flatMap((tour) => tour.fixtures ?? []))];

/** The stills of one tour asked for: the views `--view` names, or all of them; none is a mistake, not an empty round. */
export function viewsOf(tour, names) {
  if (!names) return undefined;
  const views = tour.views.filter((view) => names.includes(view.name));
  const missing = names.filter((name) => !views.some((view) => view.name === name));
  if (missing.length) throw new Error(`导览 ${tour.id} 里没有叫 ${missing.join("、")} 的画面（有：${tour.views.map((view) => view.name).join("、")}）`);
  return views;
}

/** Takes the stills of the tours and writes what came of them. */
async function walk({ tours, place, root, out, tag, options, workspaces = {} }) {
  const rows = [];
  // Asked for first, so a wrong option is refused before anything is started or connected.
  const sizes = sizesOf(one(options, "size", undefined));
  const themes = themesOf(one(options, "theme", undefined));
  const views = many(options, "view", undefined);
  for (const tour of tours) viewsOf(tour, views);
  for (const tour of tours) {
    if (tour.workspace) {
      workspaces = await ensureWorkspace(place, tour.workspace, workspaces);
      writeFileSync(join(place.dir, "workspaces.json"), `${JSON.stringify(workspaces, null, 2)}\n`);
    }
    rows.push(...(await shoot(tour, {
      place, root, out, tag, workspaces,
      sizes,
      themes,
      views: viewsOf(tour, views),
      scan: { contrast: !options["no-contrast"], targets: Boolean(options.targets) },
    })));
  }
  mkdirSync(join(out, tag), { recursive: true });
  writeFileSync(join(out, tag, "results.json"), `${JSON.stringify(rows, null, 1)}\n`);
  writeFileSync(join(out, tag, "index.md"), indexMd(`${tag}：${totals(rows).stills} 张`, rows));
  writeFileSync(join(out, tag, "index.html"), galleryHtml(`${tag}：${totals(rows).stills} 张`, rows));
  return rows;
}

/** Says the totals of a walk. */
function say(tag, rows) {
  const { stills, flagged, failed, findings } = totals(rows);
  console.log(`${tag}：${stills} 张，有问题的 ${flagged} 张（${findings} 处），出错的 ${failed} 张`);
}

/** Of two runs, the page and the table that put them side by side, written into the later one; then why the round is not clean. */
function compareDirs(before, after, title) {
  const page = {
    before: { root: relative(after, before) || ".", tag: `${basename(before)}（基线）`, rows: readJson(join(before, "results.json"), null) },
    after: { root: ".", tag: basename(after), rows: readJson(join(after, "results.json"), null) },
    title,
  };
  for (const run of [page.before, page.after]) {
    if (!run.rows) throw new Error(`${run.tag} 不是一次拍摄留下的目录（里面没有 results.json）`);
  }
  writeFileSync(join(after, "compare.html"), compareHtml(page));
  writeFileSync(join(after, "compare.md"), compareMd(page));
  console.log(`${join(after, "compare.html")}`);
  return verdict(page.before.rows, page.after.rows);
}

/** Says a verdict, and answers whether the command fails on it. */
function judged(verdict, strict) {
  const { failed, fresh } = verdict;
  console.log(`改后新出现的问题 ${fresh.length} 处${fresh.length ? `：${fresh.map(({ key, findings }) => `${key}（${findings.length} 处）`).join("、")}` : ""}`);
  if (failed) console.log(`有 ${failed} 张截图没拍成：这两边都没有证据，不算通过`);
  return fails({ failed, flagged: fresh.length }, strict);
}

export async function main(argv, { cwd = process.cwd(), root: rootSaid } = {}) {
  const { command, args, options } = parseArgs(argv);
  const root = resolve(cwd, rootSaid ?? one(options, "root", repoRoot()));
  if (!command || options.help) {
    console.log(`用法：node scripts/ui-shots.mjs <命令> [选项]\n\n${USAGE}\n\n  --help                      这段话`);
    return 0;
  }
  const place = layout({ dir: one(options, "dir", undefined), port: Number(one(options, "port", 6799)), debugPort: Number(one(options, "debug-port", 9333)) });
  const out = resolve(cwd, one(options, "out", "artifacts/acceptance/ui-shots"));
  const tours = await loadTours(many(options, "tour", []));
  const workspacesFile = join(place.dir, "workspaces.json");
  const needsTools = ["run", "start", "stop", "status", "teardown", "reload", "workspace", "shoot"].includes(command);
  const found = needsTools ? tools({ paseo: one(options, "paseo", undefined), chrome: one(options, "chrome", undefined) }) : null;
  // `--allow-findings`: findings are reported, but do not make the command fail. A still that could not be taken still does.
  const strict = !options["allow-findings"];
  const round = { tours, place, root, out, options };

  switch (command) {
    case "init":
    case "use": {
      const plugins = options.plugin ? many(options, "plugin").map((said) => named(root, said)) : current(root, tours);
      for (const { path } of plugins) withDependencies(path);
      init(place, plugins);
      console.log(`${place.home}/config.json 指到了：${plugins.map((plugin) => `${plugin.id} ← ${plugin.path}`).join("，")}（重启实例才生效）`);
      return 0;
    }
    case "seed":
      seed(place, many(options, "fixture", fixturesOf(tours)), { conflict: Boolean(options.conflict) });
      return 0;
    case "start":
      await start(place, found);
      return 0;
    case "stop":
      await stop(place, found);
      return 0;
    case "teardown":
      await teardown(place, found);
      return 0;
    case "status":
      console.log(JSON.stringify(status(place), null, 1));
      return 0;
    case "reload":
      if (!args[0]) throw new Error("reload 要一个插件的 id");
      await reload(place, found, args[0]);
      return 0;
    case "workspace": {
      const folder = one(options, "project", tours.find((tour) => tour.workspace)?.workspace);
      if (!folder) throw new Error("不知道给哪个文件夹建工作区：用 --project 指出来");
      const known = await ensureWorkspace(place, folder, readJson(workspacesFile, {}));
      writeFileSync(workspacesFile, `${JSON.stringify(known, null, 2)}\n`);
      console.log(`${folder} 的工作区：${known[folder]}`);
      return 0;
    }
    case "shoot": {
      const tag = one(options, "tag", "latest");
      const rows = await walk({ ...round, tag, workspaces: readJson(workspacesFile, {}) });
      say(tag, rows);
      return fails(totals(rows), strict) ? 1 : 0;
    }
    case "baseline":
      console.log(baseline(root, place, tours, { base: one(options, "base", "main"), fresh: Boolean(options.fresh) }).map((plugin) => `${plugin.id} ← ${plugin.path}`).join("\n"));
      return 0;
    case "compare": {
      const [before, after] = args.map((dir) => resolve(cwd, dir));
      if (!after) throw new Error("compare 要两个目录：compare <改前目录> <改后目录>");
      return judged(compareDirs(before, after, `${basename(before)} → ${basename(after)}`), strict) ? 1 : 0;
    }
    case "run": {
      const base = one(options, "base", "main");
      // Whatever was up before is stopped first: it may hold another config, and the fake data is about to be
      // rebuilt under it. Which directories the instance loads is said in its config, which it reads when it starts.
      await stop(place, found);
      seed(place, fixturesOf(tours), { conflict: Boolean(options.conflict) });
      const earlier = baseline(root, place, tours, { base, fresh: Boolean(options.fresh) });
      for (const { path } of current(root, tours)) withDependencies(path);
      try {
        init(place, earlier);
        await start(place, found);
        say("改前", await walk({ ...round, tag: "before", workspaces: readJson(workspacesFile, {}) }));
        // Always, whatever --keep says: which plugins the instance loads is said in its config, which it reads
        // when it starts. Without this the "after" would be photographed with the "before" still loaded.
        await stop(place, found);
        // The baseline ran on the fake data and, as it unloaded, may have saved its stores back in the
        // shape it knew — dropping fields a newer plugin reads. The "after" starts from the data as
        // written, not from what the "before" left behind.
        seed(place, fixturesOf(tours), { conflict: Boolean(options.conflict) });
        init(place, current(root, tours));
        await start(place, found);
        say("改后", await walk({ ...round, tag: "after", workspaces: readJson(workspacesFile, {}) }));
      } finally {
        // Up only while it is walked: it is not left running because a step threw.
        if (!options.keep) await stop(place, found);
      }
      return judged(compareDirs(join(out, "before"), join(out, "after"), `${base} → ${root === repoRoot() ? "当前" : root}`), strict) ? 1 : 0;
    }
    default:
      throw new Error(`没有命令 ${command}。\n\n${USAGE}`);
  }
}
