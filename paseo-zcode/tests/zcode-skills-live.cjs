// Manual check of the Skills switches against the installed ZCode:
//
//   node tests/zcode-skills-live.cjs [工作目录]
//
// It starts its own app-server and opens sessions that are never sent to and
// never persisted. A skill is switched off only through a config in a scratch
// repository: ~/.zcode/cli/config.json is read, never written. The working
// directory, when given, only has its skills listed.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const { ZcodeProtocolClient, resolveNodePath, resolveZcodeCliPath } = require("../server/zcode-protocol.ts");
const {
  ZcodeSkillsRegistry,
  buildSkillViews,
  readSkillOverrides,
  requestSkillCatalog,
} = require("../server/zcode-skills.ts");

const cliPath = resolveZcodeCliPath();
if (!cliPath) {
  console.error("未找到 ZCode CLI：请安装 ZCode 桌面版，或把 ZCODE_CLI_PATH 指向 zcode.cjs");
  process.exit(2);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-skills-live-"));
// A repository of its own: a project config counts from the `.git` root down.
const repo = path.join(scratch, "repo");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", repo]);
const projectConfig = path.join(repo, "zcode.json");
const home = os.homedir();

const client = new ZcodeProtocolClient({ cliPath, nodePath: resolveNodePath(), cwd: scratch });
const request = (method, params) => client.requestOk(method, params, 60_000);
const catalog = (cwd, sessionId) => requestSkillCatalog(request, { cwd, ...(sessionId ? { sessionId } : {}) });
const hasPath = (skills, target) => skills.some((skill) => skill.path === target);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads a session's catalog until `predicate` holds, and says how long that took. */
async function until(label, sessionId, target, present, timeoutMs = 30_000) {
  const started = Date.now();
  for (;;) {
    const skills = await catalog(repo, sessionId);
    if (hasPath(skills, target) === present) {
      console.log(`  ${label}：${Date.now() - started}ms 后生效`);
      return true;
    }
    if (Date.now() - started > timeoutMs) {
      console.log(`  ${label}：${timeoutMs}ms 内未生效`);
      return false;
    }
    await sleep(1000);
  }
}

(async () => {
  const opened = [];
  let failed = false;
  const check = (label, ok) => {
    console.log(`${ok ? "通过" : "失败"}：${label}`);
    if (!ok) failed = true;
  };
  const open = async (extra = {}) => {
    const session = (await request("session/create", {
      workspace: { workspacePath: repo, workspaceKey: repo },
      persistence: "deferred",
      ...extra,
    })).session;
    opened.push(session.sessionId);
    return session.sessionId;
  };
  try {
    // 1. What ZCode offers: the directory given, and the scratch repository.
    for (const cwd of [process.argv[2], repo].filter(Boolean)) {
      const skills = await catalog(path.resolve(cwd));
      const bySource = {};
      const views = buildSkillViews(skills, readSkillOverrides(cwd, home));
      for (const view of views) {
        bySource[view.source] = (bySource[view.source] ?? 0) + 1;
      }
      console.log(`1. ${path.resolve(cwd)}：目录 ${skills.length} 条，列表 ${views.length} 行，按来源 ${JSON.stringify(bySource)}`);
    }
    const base = await catalog(repo);
    const target = base.find((skill) => skill.scope === "user");
    check("目录里有用户级 skill 可用来做项目级开关", target !== undefined);
    if (!target) throw new Error("no user skill to switch off");

    // 1b. A skill reachable from two directories, as through a link, is in the
    // catalog once per path. The list shows it as one row, and a switch-off
    // under one path takes every path of it away. The latter needs such a
    // skill on this machine, still switched on: with none there is nothing to try.
    const lister = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
    lister.addRequester(request);
    const rows = await lister.list({ cwd: repo });
    const doubled = rows.skills.filter((skill) => skill.duplicates.length > 0);
    console.log(`1b. 列表 ${rows.skills.length} 行；从多个位置加载的有 ${doubled.length} 个`);
    for (const skill of doubled.slice(0, 2)) {
      console.log(`    ${skill.name}: ${skill.location}，另从 ${skill.duplicates.map((copy) => copy.location).join("、")} 加载`);
    }
    // The list also carries the skills switched off, which the catalog leaves out.
    const shown = rows.skills.flatMap((skill) => [skill.path, ...skill.duplicates.map((copy) => copy.path)]);
    check("目录里的每条路径在列表里恰好出现一次", new Set(shown).size === shown.length
      && shown.filter((entry) => base.some((skill) => skill.path === entry)).length === base.length);
    console.log(`    其余 ${shown.length - base.length} 条是已停用、只写在配置里的`);
    const linked = doubled.find((skill) => skill.enabled && skill.duplicates.length === 1);
    if (!linked) {
      console.log("    本机没有从多个位置加载、且未停用的 skill，跳过「按一条路径停用」的验证");
    } else {
      fs.writeFileSync(projectConfig, JSON.stringify({ skill: { [linked.duplicates[0].path]: { enable: false } } }));
      const afterLink = await catalog(repo);
      check("按其中一条路径停用后，这个 skill 的所有路径都从目录里消失", !afterLink.some((skill) => skill.name === linked.name));
      fs.rmSync(projectConfig, { force: true });
    }

    // 2. A session opened with the Skill tool denied.
    const denied = await open({ toolDenylist: ["Skill"] });
    check('session/create 接受 toolDenylist: ["Skill"]', typeof denied === "string");
    console.log(`  关闭注入的会话查询 skills/referenceCatalog：${(await catalog(repo, denied)).length} 个`);

    // 3. A project config switches a skill off; a session opened afterwards sees it at once.
    fs.writeFileSync(projectConfig, JSON.stringify({ skill: { [target.path]: { enable: false } } }, null, 2));
    const after = await catalog(repo);
    check("项目配置停用后，工作目录的目录里不再有它", !hasPath(after, target.path));
    check("工作目录的目录比之前少一个", after.length === base.length - 1);
    check("改动之后打开的会话立即看不到它", !hasPath(await catalog(repo, await open()), target.path));

    // 4. A session opened before the change follows it after a while.
    fs.rmSync(projectConfig);
    const earlier = await open();
    check("改动之前打开的会话先看得到它", hasPath(await catalog(repo, earlier), target.path));
    fs.writeFileSync(projectConfig, JSON.stringify({ skill: { [target.path]: { enable: false } } }));
    console.log("  写入项目配置，等运行中的会话跟进…");
    check("改动之前打开的会话过一会儿跟进停用", await until("跟进停用", earlier, target.path, false));

    // 5. The registry, as the Skills list uses it.
    const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
    registry.addRequester(request);
    registry.registerSession("live", {
      cwd: repo,
      injected: () => true,
      catalog: (view) => catalog(repo, view === "session" ? earlier : undefined),
    });
    const listed = await registry.list({ sessionId: "live" });
    const entry = listed.skills.find((skill) => skill.path === target.path);
    console.log(`  登记表列出 ${listed.skills.length} 个；被停用的那个：enabled=${entry?.enabled} disabledBy=${entry?.disabledBy}；pending=${listed.pending}`);
    check("登记表把项目配置停用的 skill 标成「由项目配置决定」",
      entry?.enabled === false && entry?.disabledBy === "project" && entry?.projectControlled === true);
    check("会话跟进之后 pending 为 false", listed.pending === false);
    registry.unregisterSession("live");

    // 6. Removing the switch-off: the open session follows that too.
    fs.rmSync(projectConfig);
    check("移除项目配置后运行中的会话跟进恢复", await until("跟进恢复", earlier, target.path, true));
  } catch (error) {
    failed = true;
    console.error("LIVE FAILED:", error instanceof Error ? error.message : error);
  } finally {
    for (const sessionId of opened) await request("session/close", { sessionId }).catch(() => undefined);
    await client.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log(failed ? "有未通过的检查" : "全部通过");
  process.exit(failed ? 1 : 0);
})();
