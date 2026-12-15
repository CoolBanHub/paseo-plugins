const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const {
  ZcodeSkillsRegistry,
  buildSkillViews,
  parseSkillCatalog,
  readSkillOverrides,
  saveUserSkillOverrides,
  sessionSkillsPending,
  zcodeUserConfigPath,
} = require("../server/zcode-skills.ts");

const resolve = (value) => path.resolve(value);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** A scratch home with a ZCode config path, a workspace, and a Paseo home for the plugin's own files. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-skills-test-"));
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = path.join(root, "paseo-home");
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
  });
  const config = zcodeUserConfigPath(home);
  return { home, work, config, write: (value) => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify(value, null, 4) + "\n");
  } };
}

function skillFile(root, relative, description = "Does things.") {
  const file = path.join(root, relative, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${path.basename(path.dirname(file))}\ndescription: ${description}\n---\n\n# Body\n`);
  return file;
}

const entries = (...paths) => paths.map((file) => ({
  path: file, name: path.basename(path.dirname(file)), description: `About ${path.basename(path.dirname(file))}.`, scope: "user",
}));

/** A skill under ~/.agents/skills that ~/.zcode/skills links to, as the lark skills are installed. */
function linkedSkill(home, name) {
  const file = skillFile(home, `.agents/skills/${name}`, "Docs.");
  fs.mkdirSync(path.join(home, ".zcode", "skills"), { recursive: true });
  fs.symlinkSync(path.join("..", "..", ".agents", "skills", name), path.join(home, ".zcode", "skills", name));
  return { file, link: path.join(home, ".zcode", "skills", name, "SKILL.md") };
}

test("a config sets `enable` per SKILL.md path; the user config, then the project's on top", (t) => {
  const { home, work, config, write } = scratch(t);
  const alpha = skillFile(home, ".zcode/skills/alpha");
  const beta = skillFile(home, ".agents/skills/beta");
  const gamma = skillFile(home, ".zcode/skills/gamma");
  write({
    theme: "dark",
    skill: { [alpha]: { enable: false }, [beta]: { enable: true }, "skills/relative": { enable: false }, [gamma]: { enable: true } },
    // The older spelling wins over `skill` in the same file.
    skills: { [gamma]: { enable: false }, directories: ["/opt/skills"] },
  });
  let overrides = readSkillOverrides(work, home);
  assert.deepEqual([...overrides.user], [[resolve(alpha), false], [resolve(beta), true], [resolve(gamma), false]]);
  assert.equal(overrides.project.size, 0);

  const project = path.join(work, "zcode.json");
  fs.writeFileSync(project, JSON.stringify({ skill: { [alpha]: { enable: true } } }));
  overrides = readSkillOverrides(work, home);
  assert.deepEqual(overrides.project.get(resolve(alpha)), { enable: true, config: project });
  // The user config is still read as it was written.
  assert.equal(overrides.user.get(resolve(alpha)), false);
});

test("the catalog of an app-server is read, and an entry without a path or a name is left out", () => {
  const skills = parseSkillCatalog({ authority: "user", skills: [
    { path: "/skills/one/SKILL.md", name: "one", description: "One.", scope: "workspace" },
    { path: "/skills/two/SKILL.md", name: "two", scope: "plugin", pluginName: "pdf" },
    { path: "/skills/three/SKILL.md", name: "three", scope: "somewhere-else", pluginName: "" },
    { name: "no-path" },
    { path: "/skills/no-name/SKILL.md" },
    "not an entry",
  ] });
  assert.deepEqual(skills, [
    { path: "/skills/one/SKILL.md", name: "one", description: "One.", scope: "workspace" },
    { path: "/skills/two/SKILL.md", name: "two", description: "", scope: "plugin", pluginName: "pdf" },
    // A scope ZCode has not told this plugin about reads as a user skill.
    { path: "/skills/three/SKILL.md", name: "three", description: "", scope: "user" },
  ]);
  assert.deepEqual(parseSkillCatalog({}), []);
});

test("the list says where each skill comes from, and keeps a switched-off skill the catalog left out", (t) => {
  const { home, work, config, write } = scratch(t);
  const zcode = skillFile(home, ".zcode/skills/lark-doc", "Docs.");
  const agents = skillFile(home, ".agents/skills/lark-doc", "Docs too.");
  const off = skillFile(home, ".zcode/skills/old-one", "An old skill.");
  const plugin = skillFile(home, ".zcode/cli/plugins/cache/zcode-plugins-official/pdf/0.2.11/skills/pdf", "PDF.");
  const elsewhere = skillFile(home, "elsewhere/skills/other", "Elsewhere.");
  const workspace = skillFile(work, ".zcode/skills/project-one", "Ours.");
  const gone = path.join(home, ".zcode/skills/gone", "SKILL.md");
  write({ skill: { [off]: { enable: false }, [gone]: { enable: false } } });
  const catalog = parseSkillCatalog({ skills: [
    ...entries(zcode, agents, elsewhere),
    { path: plugin, name: "pdf", description: "PDF.", scope: "plugin", pluginName: "pdf" },
    { path: workspace, name: "project-one", description: "Ours.", scope: "workspace" },
  ] });
  const views = buildSkillViews(catalog, readSkillOverrides(work, home));
  assert.deepEqual(views.map(({ name, source, location, enabled, disabledBy, projectControlled, pluginName, description }) => [
    name, source, location, enabled, disabledBy, projectControlled, pluginName, description,
  ]), [
    // Same name, two folders: both are listed, each by where it is.
    ["lark-doc", "agents", "~/.agents/skills/lark-doc", true, null, false, null, "About lark-doc."],
    ["lark-doc", "zcode", "~/.zcode/skills/lark-doc", true, null, false, null, "About lark-doc."],
    // Absent from the catalog because it is switched off, and listed from the config and its file.
    ["old-one", "zcode", "~/.zcode/skills/old-one", false, "user", false, null, "An old skill."],
    // A folder of the user's that is neither of ZCode's own.
    ["other", "user", "~/elsewhere/skills/other", true, null, false, null, "About other."],
    ["pdf", "plugin", "~/.zcode/cli/plugins/cache/zcode-plugins-official/pdf/0.2.11/skills/pdf", true, null, false, "pdf", "PDF."],
    ["project-one", "workspace", `${work}/.zcode/skills/project-one`, true, null, false, null, "Ours."],
  ]);
});

test("two paths that lead to one file are one skill: the file's own place leads, and a switch-off under either takes it off", (t) => {
  const { home, work, write } = scratch(t);
  const { file: agents, link: zcode } = linkedSkill(home, "lark-doc");
  const mail = skillFile(home, ".agents/skills/lark-mail", "Mail.");
  // ZCode lists the skill once per path, the linked one first.
  const catalog = parseSkillCatalog({ skills: [...entries(zcode, agents), ...entries(mail)] });
  const pick = ({ path, name, source, location, duplicates, enabled, disabledBy }) => [name, source, location, path, duplicates, enabled, disabledBy];
  assert.deepEqual(buildSkillViews(catalog, readSkillOverrides(work, home)).map(pick), [
    ["lark-doc", "agents", "~/.agents/skills/lark-doc", resolve(agents), [{ path: resolve(zcode), location: "~/.zcode/skills/lark-doc" }], true, null],
    ["lark-mail", "agents", "~/.agents/skills/lark-mail", resolve(mail), [], true, null],
  ]);
  // ZCode takes the whole skill away when any of its paths is switched off.
  for (const key of [zcode, agents]) {
    write({ skill: { [key]: { enable: false } } });
    const [doc] = buildSkillViews(catalog, readSkillOverrides(work, home));
    assert.deepEqual([doc.enabled, doc.disabledBy], [false, "user"]);
  }
  // Absent from the catalog, the skill is listed from the config alone, by the path the config names.
  write({ skill: { [zcode]: { enable: false } } });
  const [gone] = buildSkillViews([], readSkillOverrides(work, home));
  assert.deepEqual(pick(gone), ["lark-doc", "zcode", "~/.zcode/skills/lark-doc", resolve(zcode), [], false, "user"]);
  // A session that still lists the skill through one of its places has not caught up.
  assert.equal(sessionSkillsPending([gone], entries(zcode)), true);
  assert.equal(sessionSkillsPending([gone], []), false);
  // A project config decides the skill, whichever of its paths it sets.
  fs.writeFileSync(path.join(work, "zcode.json"), JSON.stringify({ skill: { [zcode]: { enable: true } } }));
  const [decided] = buildSkillViews(catalog, readSkillOverrides(work, home));
  assert.deepEqual([decided.enabled, decided.disabledBy, decided.projectControlled], [true, null, true]);
});

test("a skill the project config decides is marked, whichever way it decides", (t) => {
  const { home, work, write } = scratch(t);
  const mine = skillFile(home, ".zcode/skills/mine");
  const theirs = skillFile(home, ".zcode/skills/theirs");
  write({ skill: { [mine]: { enable: false }, [theirs]: { enable: false } } });
  fs.mkdirSync(path.join(work, ".zcode"), { recursive: true });
  fs.writeFileSync(path.join(work, ".zcode", "config.json"), JSON.stringify({ skill: { [theirs]: { enable: true } } }));
  const overrides = readSkillOverrides(work, home);
  const views = buildSkillViews(entries(mine, theirs), overrides);
  assert.deepEqual(views.map(({ name, enabled, disabledBy, projectControlled }) => [name, enabled, disabledBy, projectControlled]), [
    ["mine", false, "user", false],
    ["theirs", true, null, true],
  ]);
});

test("a list is pending while the catalog a session applies differs from what the config says", () => {
  const one = { path: "/skills/one/SKILL.md", enabled: true, duplicates: [] };
  const two = { path: "/skills/two/SKILL.md", enabled: false, duplicates: [] };
  assert.equal(sessionSkillsPending([one, two], [one]), false);
  // The session has not dropped a skill switched off since.
  assert.equal(sessionSkillsPending([one, two], [one, two]), true);
  // The session has not picked a skill switched on since.
  assert.equal(sessionSkillsPending([one, { ...two, enabled: true }], [one]), true);
});

test("switching a skill off keeps the rest of ZCode's user config and a copy of the first file it changes", async (t) => {
  const { home, config } = scratch(t);
  // A config that does not exist yet is created, and there is nothing to copy.
  const first = skillFile(home, ".zcode/skills/one");
  await saveUserSkillOverrides([first], home);
  assert.deepEqual(read(config), { skill: { [first]: { enable: false } } });
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ["config.json"]);

  const rest = { theme: "dark", mcp: { servers: { filesystem: { command: "npx" } } } };
  fs.writeFileSync(config, JSON.stringify({ ...rest, skill: { [first]: { enable: false } } }, null, 4) + "\n");
  fs.chmodSync(config, 0o644);
  const before = fs.readFileSync(config, "utf8");
  const second = skillFile(home, ".agents/skills/two");
  await saveUserSkillOverrides([first, second], home);
  assert.deepEqual(read(config), { ...rest, skill: { [first]: { enable: false }, [second]: { enable: false } } });
  assert.equal(fs.statSync(config).mode & 0o777, 0o644);
  const backup = path.join(process.env.PASEO_HOME, "plugin-data", "zcode", "zcode-config.backup.json");
  assert.equal(fs.readFileSync(backup, "utf8"), before);
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600);

  // A later change leaves that first copy as it was.
  await saveUserSkillOverrides([], home);
  assert.equal(fs.readFileSync(backup, "utf8"), before);
  assert.deepEqual(read(config), { ...rest, skill: {} });
});

test("a ZCode config that is not a JSON object is left as it was", async (t) => {
  const { home, config } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  for (const text of ["{not json", "[1, 2]", "null"]) {
    fs.writeFileSync(config, text);
    await assert.rejects(saveUserSkillOverrides([one], home), /未做修改/);
    assert.equal(fs.readFileSync(config, "utf8"), text);
    assert.deepEqual(fs.readdirSync(path.dirname(config)), ["config.json"]);
  }
});

test("switches written as path keys of `skills` move to `skill`; the other keys of `skills` stay", async (t) => {
  const { home, config, write } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const two = skillFile(home, ".agents/skills/two");
  write({ skills: { [one]: { enable: false }, directories: ["/opt/skills"] } });
  await saveUserSkillOverrides([one, two], home);
  assert.deepEqual(read(config), { skills: { directories: ["/opt/skills"] }, skill: { [one]: { enable: false }, [two]: { enable: false } } });
  // Nothing else under `skills`: the key goes with its path keys.
  write({ skills: { [one]: { enable: false } } });
  await saveUserSkillOverrides([one], home);
  assert.deepEqual(read(config), { skill: { [one]: { enable: false } } });
  // A save replaces the whole list of switched-off skills.
  write({ skill: { [one]: { enable: false } } });
  await saveUserSkillOverrides([two], home);
  assert.deepEqual(read(config).skill, { [two]: { enable: false } });
});

test("a skill switched on again by hand stays as written, and a switch-off no longer asked for goes", async (t) => {
  const { home, config, write } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const two = skillFile(home, ".zcode/skills/two");
  const three = skillFile(home, ".zcode/skills/three");
  write({ skill: { [one]: { enable: false }, [two]: { enable: true }, [three]: { enable: false } } });
  await saveUserSkillOverrides([one], home);
  assert.deepEqual(read(config).skill, { [one]: { enable: false }, [two]: { enable: true } });
});

test("nothing is written when the switches are already as asked for", async (t) => {
  const { home, config } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  await saveUserSkillOverrides([one], home);
  const text = fs.readFileSync(config, "utf8");
  const { ino, mtimeMs } = fs.statSync(config);
  await saveUserSkillOverrides([`${path.dirname(one)}/SKILL.md`], home);
  assert.deepEqual([fs.statSync(config).ino, fs.statSync(config).mtimeMs, fs.readFileSync(config, "utf8")], [ino, mtimeMs, text]);
});

test("the registry lists a session's skills through its own app-server, and says whether it injects them", async (t) => {
  const { home, work, config, write } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const two = skillFile(home, ".agents/skills/two");
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  const views = [];
  let injected = true;
  let applied = [one];
  registry.registerSession("paseo-1", {
    cwd: work,
    injected: () => injected,
    catalog: async (view) => {
      views.push(view);
      return view === "session" ? entries(...applied) : entries(one, two);
    },
  });

  let result = await registry.list({ sessionId: "paseo-1" });
  assert.deepEqual(views, ["workspace", "session"]);
  assert.deepEqual(result, {
    skills: buildSkillViews(entries(one, two), readSkillOverrides(work, home)),
    pending: true,
    injected: true,
    supported: true,
  });

  // A switched-off skill stays listed, as switched off.
  write({ skill: { [one]: { enable: false } } });
  result = await registry.list({ sessionId: "paseo-1" });
  assert.deepEqual(result.skills.map(({ name, enabled, disabledBy }) => [name, enabled, disabledBy]), [["one", false, "user"], ["two", true, null]]);
  assert.equal(result.pending, true);

  // A session that injects no skills has no list to bring up to date.
  injected = false;
  result = await registry.list({ sessionId: "paseo-1" });
  assert.deepEqual([result.pending, result.injected], [false, false]);

  // The session has caught up: it applies what the config says.
  injected = true;
  applied = [two];
  result = await registry.list({ sessionId: "paseo-1" });
  assert.deepEqual([result.pending, result.injected], [false, true]);

  registry.unregisterSession("paseo-1");
  await assert.rejects(registry.list({ sessionId: "paseo-1" }), /会话尚未打开/);
});

test("a deleted skill leaves the list even while the session catalog still lists it", async (t) => {
  const { home, work } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const gone = skillFile(home, ".zcode/skills/gone");
  fs.rmSync(path.dirname(gone), { recursive: true, force: true });
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  registry.registerSession("paseo-1", {
    cwd: work,
    injected: () => true,
    catalog: async (view) => entries(...(view === "session" ? [one, gone] : [one])),
  });
  const result = await registry.list({ sessionId: "paseo-1" });
  assert.deepEqual(result.skills.map(({ name }) => name), ["one"]);
  assert.equal(result.pending, false, "the vanished skill is not treated as a pending difference");
});

test("a session the daemon no longer holds falls back to its directory", async (t) => {
  const { home, work } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const asked = [];
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: async () => ({
    request: async (method, params) => {
      asked.push([method, params]);
      return { skills: entries(one) };
    },
    close: async () => asked.push("closed"),
  }) });
  const result = await registry.list({ sessionId: "paseo-gone", cwd: work });
  assert.deepEqual(asked, [["skills/referenceCatalog", { workspace: { workspacePath: work, workspaceKey: work } }], "closed"]);
  assert.deepEqual(result, {
    skills: buildSkillViews(entries(one), readSkillOverrides(work, home)),
    pending: false,
    injected: null,
    supported: true,
  });
});

test("a ZCode without the skills catalog is reported as such; any other failure is the caller's", async (t) => {
  const { home } = scratch(t);
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  let answer;
  registry.addRequester(async () => answer());
  answer = () => { throw Object.assign(new Error("Method not found"), { code: -32601 }); };
  assert.deepEqual(await registry.list({ cwd: "/tmp" }), { skills: [], pending: false, injected: null, supported: false });
  answer = () => { throw new Error("the app-server went away"); };
  await assert.rejects(registry.list({ cwd: "/tmp" }), /went away/);
  answer = () => ({ skills: "not a list" });
  assert.deepEqual(await registry.list({ cwd: home }), { skills: [], pending: false, injected: null, supported: true });
});

test("a list without a session reads a live app-server, or starts a short-lived one and closes it", async (t) => {
  const { home, work } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const started = [];
  let failing = false;
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: async () => ({
    request: async (method, params) => {
      started.push([method, params]);
      if (failing) throw new Error("the app-server went away");
      return { skills: entries(one) };
    },
    close: async () => started.push("closed"),
  }) });
  const result = await registry.list();
  assert.deepEqual(started, [
    ["skills/referenceCatalog", { workspace: { workspacePath: home, workspaceKey: home } }],
    "closed",
  ]);
  assert.deepEqual(result, {
    skills: buildSkillViews(entries(one), readSkillOverrides(home, home)),
    pending: false,
    injected: null,
    supported: true,
  });

  // With a session open, its app-server answers and none is started.
  const live = [];
  const remove = registry.addRequester(async (method, params) => {
    live.push([method, params]);
    return { skills: [] };
  });
  await registry.list({ cwd: work });
  assert.deepEqual(live, [["skills/referenceCatalog", { workspace: { workspacePath: work, workspaceKey: work } }]]);
  assert.equal(started.length, 2);
  remove();

  // A short-lived app-server is closed when its answer fails too.
  failing = true;
  await assert.rejects(registry.list({ cwd: work }), /went away/);
  assert.deepEqual(started.slice(2), [
    ["skills/referenceCatalog", { workspace: { workspacePath: work, workspaceKey: work } }],
    "closed",
  ]);
});

test("without any app-server to ask, a list that needs one says so", async (t) => {
  const { home } = scratch(t);
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  await assert.rejects(registry.list(), /没有打开的 ZCode 会话/);
});

test("saving names a merged skill by the path its row shows, and a project config has the last word from either path", async (t) => {
  const { home, work, config, write } = scratch(t);
  const { file: agents, link: zcode } = linkedSkill(home, "lark-doc");
  const one = skillFile(home, ".zcode/skills/one");
  // The config still names the linked place, from a switch made while the two were separate rows.
  write({ skill: { [zcode]: { enable: false } } });
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  registry.registerSession("paseo-1", { cwd: work, catalog: async () => entries(zcode, agents, one) });

  const kept = await registry.save({ sessionId: "paseo-1", disabledPaths: [agents] });
  assert.deepEqual(read(config), { skill: { [resolve(agents)]: { enable: false } } });
  assert.deepEqual(kept.skills.map(({ name, path, enabled }) => [name, path, enabled]), [
    ["lark-doc", resolve(agents), false],
    ["one", resolve(one), true],
  ]);
  const back = await registry.save({ sessionId: "paseo-1", disabledPaths: [] });
  assert.deepEqual(read(config), { skill: {} });
  assert.deepEqual(back.skills.map(({ name, path, enabled, duplicates }) => [name, path, enabled, duplicates.length]), [
    ["lark-doc", resolve(agents), true, 1],
    ["one", resolve(one), true, 0],
  ]);

  // The project sets the skill through the linked place; the user config cannot switch it off through the other.
  fs.writeFileSync(path.join(work, "zcode.json"), JSON.stringify({ skill: { [zcode]: { enable: true } } }));
  const theirs = await registry.save({ sessionId: "paseo-1", disabledPaths: [agents] });
  assert.deepEqual(read(config), { skill: {} });
  assert.deepEqual(theirs.skills.map(({ name, enabled, projectControlled }) => [name, enabled, projectControlled]), [
    ["lark-doc", true, true],
    ["one", true, false],
  ]);
});

test("saving replaces the switched-off skills of the user config, and leaves a project's skills to the project", async (t) => {
  const { home, work, config } = scratch(t);
  const one = skillFile(home, ".zcode/skills/one");
  const two = skillFile(home, ".agents/skills/two");
  const three = skillFile(home, ".zcode/skills/three");
  fs.writeFileSync(path.join(work, "zcode.json"), JSON.stringify({ skill: { [two]: { enable: false } } }));
  const registry = new ZcodeSkillsRegistry({ home, temporaryRequest: null });
  registry.registerSession("paseo-1", { cwd: work, catalog: async () => entries(one, three) });

  const result = await registry.save({ sessionId: "paseo-1", disabledPaths: [one, two] });
  assert.deepEqual(read(config), { skill: { [one]: { enable: false } } });
  // A skill the project switched off is listed from the config alone, after the catalog's.
  assert.deepEqual(result.skills.map(({ name, enabled, disabledBy, projectControlled }) => [name, enabled, disabledBy, projectControlled]), [
    ["one", false, "user", false],
    ["three", true, null, false],
    ["two", false, "project", true],
  ]);
  // The session above still lists the skill switched off a moment ago.
  assert.deepEqual([result.injected, result.pending, result.supported], [true, true, true]);

  await assert.rejects(registry.save({ sessionId: "paseo-1", disabledPaths: ["skills/four"] }), /绝对路径/);
  await assert.rejects(registry.save({ sessionId: "nobody", disabledPaths: [one] }), /会话尚未打开/);
  assert.deepEqual(read(config), { skill: { [one]: { enable: false } } });
});
