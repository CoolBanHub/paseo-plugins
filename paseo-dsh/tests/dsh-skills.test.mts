import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DshSkillsService,
  DshSkillsStore,
  abbreviateHome,
  isSkillName,
  knownSkillViews,
  modelStartsWithoutSkills,
  sessionSkillViews,
  type DshSkillInfo,
} from "../server/dsh-skills.ts";

const home = mkdtempSync(join(tmpdir(), "dsh-skills-test-"));
const user = join(home, "user");
process.env.PASEO_HOME = home;
process.env.HOME = user;
test.after(() => rmSync(home, { recursive: true, force: true }));

const docs: DshSkillInfo = {
  name: "lark-doc",
  description: "Docs.",
  source: "user-agents",
  path: join(user, ".agents", "skills", "lark-doc", "SKILL.md"),
  modelInvocable: true,
  userInvocable: true,
};
const mail: DshSkillInfo = {
  name: "lark-mail",
  description: "Mail.",
  source: "user-agents",
  path: join(user, ".agents", "skills", "lark-mail", "SKILL.md"),
  modelInvocable: true,
  userInvocable: true,
};
for (const skill of [docs, mail]) {
  mkdirSync(dirname(skill.path!), { recursive: true });
  writeFileSync(skill.path!, `# ${skill.name}\n`);
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

test("a skill name is dsh's own kebab-case grammar", () => {
  for (const name of ["a", "lark-doc", "skill-2", "a-1-b"]) assert.equal(isSkillName(name), true, name);
  for (const name of ["", "Lark-Doc", "lark_doc", "-a", "a-", "a b", "a--b", "a".repeat(129)]) {
    assert.equal(isSkillName(name), false, name);
  }
  assert.equal(isSkillName(7), false);
});

test("a path under the home directory is shown from there", () => {
  assert.equal(abbreviateHome(user), "~");
  assert.equal(abbreviateHome(join(user, ".agents", "skills")), "~/.agents/skills");
  assert.equal(abbreviateHome(`${user}s/elsewhere/SKILL.md`), `${user}s/elsewhere/SKILL.md`);
  assert.equal(abbreviateHome("/opt/skills/one/SKILL.md"), "/opt/skills/one/SKILL.md");
});

test("nothing is switched off until a list is saved, and a save replaces the list", async () => {
  const service = new DshSkillsService();
  const file = service.file;
  assert.equal(file, join(home, "plugin-data", "dsh", "skills.json"));
  assert.equal(exists(file), false, "no file until there is something to write");
  assert.deepEqual(service.disabled(), []);

  await service.save({ disabled: ["lark-doc", "lark-mail", "lark-doc"] });
  assert.deepEqual(service.disabled(), ["lark-doc", "lark-mail"]);
  assert.deepEqual(read(file), { version: 1, disabled: ["lark-doc", "lark-mail"], known: {}, skillsOffModels: [] });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  await service.save({ disabled: ["lark-mail"] });
  assert.deepEqual(service.disabled(), ["lark-mail"]);
  await service.save({ disabled: [] });
  assert.deepEqual(read(file), { version: 1, disabled: [], known: {}, skillsOffModels: [] });

  // A name dsh could not resolve is refused, and the list stays as it was.
  await assert.rejects(service.save({ disabled: ["Lark Doc"] }), /不是合法的 skill 名称：Lark Doc/);
  await assert.rejects(service.save({ disabled: Array.from({ length: 2001 }, (_, index) => `skill-${index}`) }), /不能超过 2000 个/);
  assert.deepEqual(read(file), { version: 1, disabled: [], known: {}, skillsOffModels: [] });
});

test("a list with no session shows what sessions reported, each switched off or not", async () => {
  const service = new DshSkillsService(join(home, "known", "skills.json"));
  assert.deepEqual(await service.list(), { skills: [], injected: null, supported: true, live: false });

  assert.equal(service.note([docs, mail, { name: "bad name", description: "", source: "", modelInvocable: true, userInvocable: true }]), true);
  assert.equal(service.note([docs]), false, "the same report again writes nothing");
  assert.deepEqual(read(service.file).known, {
    "lark-doc": { description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md" },
    "lark-mail": { description: "Mail.", source: "user-agents", location: "~/.agents/skills/lark-mail/SKILL.md" },
  });
  assert.deepEqual(await service.list(), {
    skills: [
      { name: "lark-doc", description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md", enabled: true, active: true },
      { name: "lark-mail", description: "Mail.", source: "user-agents", location: "~/.agents/skills/lark-mail/SKILL.md", enabled: true, active: true },
    ],
    injected: null,
    supported: true,
    live: false,
  });

  // A switched-off name nothing reported is listed too, so it can be switched on again.
  await service.save({ disabled: ["lark-doc", "gone-skill"] });
  const listed = await service.list();
  assert.deepEqual(listed.skills, [
    { name: "gone-skill", description: "", source: "", location: "", enabled: false, active: false },
    { name: "lark-doc", description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md", enabled: false, active: false },
    { name: "lark-mail", description: "Mail.", source: "user-agents", location: "~/.agents/skills/lark-mail/SKILL.md", enabled: true, active: true },
  ]);
  // A session the daemon does not host reads the same way.
  assert.deepEqual(await service.list("paseo-gone"), { ...listed, live: false });
});

test("a session's list is the plugin's switches against what its dsh resolves now", () => {
  const skills: DshSkillInfo[] = [
    // Switched off: dsh no longer offers it, to the model or to the user.
    { ...docs, modelInvocable: false, userInvocable: false },
    mail,
    // Switched on in the list, but dsh itself keeps it from the model.
    { name: "secret", description: "Kept from the model.", source: "custom", modelInvocable: false, userInvocable: true },
    { name: "not a name", description: "", source: "", modelInvocable: true, userInvocable: true },
  ];
  assert.deepEqual(sessionSkillViews(["lark-doc"], skills), [
    { name: "lark-doc", description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md", enabled: false, active: false },
    { name: "lark-mail", description: "Mail.", source: "user-agents", location: "~/.agents/skills/lark-mail/SKILL.md", enabled: true, active: true },
    { name: "secret", description: "Kept from the model.", source: "custom", location: "", enabled: true, active: false },
  ]);
  // A name on the list that dsh does not resolve is not a skill of this session.
  assert.deepEqual(sessionSkillViews(["lark-mail", "gone-skill"], skills).map(({ name, enabled }) => [name, enabled]), [
    ["lark-doc", true],
    ["lark-mail", false],
    ["secret", true],
  ]);
  assert.deepEqual(sessionSkillViews([], []), []);
});

test("a session is read through its connector while it is hosted, and from the record after", async () => {
  const service = new DshSkillsService(join(home, "host", "skills.json"));
  const state = { skills: sessionSkillViews([], [docs]), injected: true, supported: true };
  const remove = service.host("paseo-1", { list: async () => state });
  assert.deepEqual(await service.list("paseo-1"), { ...state, live: true });
  assert.deepEqual(await service.list(), { skills: [], injected: null, supported: true, live: false }, "no session asked for");

  // The connector hosting a session now is the one that answers; an older host's remover removes nothing.
  const current = service.host("paseo-1", { list: async () => ({ ...state, injected: false, supported: false }) });
  assert.deepEqual(await service.list("paseo-1"), { ...state, injected: false, supported: false, live: true });
  remove();
  assert.equal((await service.list("paseo-1")).live, true);
  current();
  assert.equal((await service.list("paseo-1")).live, false);

  // What a session's dsh could not read is the caller's to report.
  service.host("paseo-2", { list: async () => { throw new Error("会话尚未就绪，暂时读不到 skills"); } });
  await assert.rejects(service.list("paseo-2"), /会话尚未就绪/);
});

test("a settings refresh asks every live session and keeps what they answer", async () => {
  const service = new DshSkillsService(join(home, "refresh", "skills.json"));
  service.locate("paseo-1", "/work/refresh");
  let listed = [docs];
  let calls = 0;
  const remove = service.host("paseo-1", {
    list: async () => {
      calls += 1;
      return { skills: sessionSkillViews(service.disabled(), listed), injected: true, supported: true };
    },
  });
  // A session whose bridge does not answer does not fail the refresh.
  service.locate("paseo-2", "/work/refresh");
  const removeFailing = service.host("paseo-2", { list: async () => { throw new Error("会话尚未就绪，暂时读不到 skills"); } });

  // Without asking, the settings screen shows only what was reported.
  assert.deepEqual(await service.list(), { skills: [], injected: null, supported: true, live: false });
  assert.equal(calls, 0);

  // A skill installed since the session opened is what its dsh resolves now.
  listed = [docs, mail];
  const refreshed = await service.list(undefined, { refresh: true });
  assert.equal(calls, 1);
  assert.deepEqual(refreshed.skills.map(({ name, enabled, active }) => [name, enabled, active]), [
    ["lark-doc", true, true],
    ["lark-mail", true, true],
  ]);
  assert.deepEqual([refreshed.injected, refreshed.supported, refreshed.live], [null, true, false]);

  // What the live session answered is kept for its closed session and directory.
  assert.deepEqual((await service.list("paseo-1")).skills.map(({ name }) => name), ["lark-doc", "lark-mail"]);
  removeFailing();
  assert.equal((await service.list("paseo-2")).skills.length, 2, "the session of that directory shows it too");

  // A list with a session is asked for that session anyway; the flag repeats nothing.
  assert.equal((await service.list("paseo-1", { refresh: true })).live, true);
  assert.equal(calls, 3);
  remove();
  // A live session that just answered, removed: the refresh keeps the last list.
  const again = await service.list(undefined, { refresh: true });
  assert.deepEqual(again.skills.map(({ name }) => name), ["lark-doc", "lark-mail"]);
});

test("a refresh drops skills whose instruction file is gone", async () => {
  const removedDir = join(user, ".agents", "skills", "insforge-cli");
  const removedPath = join(removedDir, "SKILL.md");
  mkdirSync(removedDir, { recursive: true });
  writeFileSync(removedPath, "# insforge-cli\n");
  const removed: DshSkillInfo = {
    name: "insforge-cli",
    description: "InsForge CLI.",
    source: "user-agents",
    path: removedPath,
    modelInvocable: true,
    userInvocable: true,
  };
  const service = new DshSkillsService(join(home, "prune", "skills.json"));
  service.locate("paseo-prune", "/work/prune");
  service.remember("paseo-prune", "/work/prune", { skills: [docs, removed], injected: true, supported: true });
  await service.save({ sessionId: "paseo-prune", disabled: ["insforge-cli", "never-reported"] });
  assert.deepEqual((await service.list("paseo-prune")).skills.map(({ name }) => name), ["insforge-cli", "lark-doc"]);

  rmSync(removedDir, { recursive: true, force: true });

  // The settings screen with no live session checks the files sessions remembered.
  const listed = await service.list(undefined, { refresh: true });
  assert.deepEqual(listed.skills.map(({ name, enabled }) => [name, enabled]), [
    ["lark-doc", true],
    ["never-reported", false],
  ]);
  assert.deepEqual(read(service.file).disabled, ["never-reported"], "a switched-off name that vanished is dropped");
  assert.equal("insforge-cli" in (read(service.file).known as Record<string, unknown>), false);
  // A closed session no longer shows it either.
  assert.deepEqual((await service.list("paseo-prune")).skills.map(({ name }) => name), ["lark-doc"]);

  // A session's own refresh checks its files even when the settings refresh did not run first.
  const secondDir = join(user, ".agents", "skills", "gone-session-skill");
  const secondPath = join(secondDir, "SKILL.md");
  mkdirSync(secondDir, { recursive: true });
  writeFileSync(secondPath, "# gone\n");
  const second: DshSkillInfo = { ...removed, name: "gone-session-skill", path: secondPath };
  service.remember("paseo-prune", "/work/prune", { skills: [docs, second], injected: true, supported: true });
  rmSync(secondDir, { recursive: true, force: true });
  const closed = await service.list("paseo-prune", { refresh: true });
  assert.deepEqual(closed.skills.map(({ name }) => name), ["lark-doc"]);
  assert.equal("gone-session-skill" in (read(service.file).known as Record<string, unknown>), false);

  // A live session whose bridge still reports a vanished skill filters it on refresh.
  const liveService = new DshSkillsService(join(home, "prune-live", "skills.json"));
  liveService.host("paseo-live", {
    list: async () => ({
      skills: sessionSkillViews([], [docs, { ...removed, name: "vanished", path: join(home, "no-such-skill", "SKILL.md") }]),
      injected: true,
      supported: true,
    }),
  });
  const live = await liveService.list("paseo-live", { refresh: true });
  assert.deepEqual(live.skills.map(({ name }) => name), ["lark-doc"]);
});

test("a session whose process is closed shows what its dsh resolved when it was last open", async () => {
  const service = new DshSkillsService(join(home, "closed", "skills.json"));
  const reported = { skills: [], injected: null, supported: true, live: false };
  // Nothing was ever opened: what sessions reported, which is nothing yet.
  assert.deepEqual(await service.list("paseo-1"), reported);

  // What the bridge published as a session opened is kept for the session and
  // for its directory, so a session opened there since shows the same.
  service.locate("paseo-1", "/work/one");
  service.remember("paseo-1", "/work/one", { skills: [docs, mail], injected: true, supported: true });
  const resolved = { skills: sessionSkillViews([], [docs, mail]), injected: true, supported: true, live: false };
  assert.deepEqual(await service.list("paseo-1"), resolved);
  service.locate("paseo-2", "/work/one");
  assert.deepEqual(await service.list("paseo-2"), resolved, "another session of that directory, never opened here");
  // A session elsewhere shows what sessions have reported, and still notes what it listed.
  assert.deepEqual(read(service.file).known, {
    "lark-doc": { description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md" },
    "lark-mail": { description: "Mail.", source: "user-agents", location: "~/.agents/skills/lark-mail/SKILL.md" },
  });

  // A skill switched off since is no longer active; saving reads the closed session back the same way.
  const saved = await service.save({ sessionId: "paseo-1", disabled: ["lark-doc"] });
  assert.deepEqual(saved.skills.map(({ name, enabled, active }) => [name, enabled, active]), [
    ["lark-doc", false, false],
    ["lark-mail", true, true],
  ]);
  assert.deepEqual([saved.injected, saved.supported, saved.live], [true, true, false]);

  // A skill the list had switched off when the session ran reads as offered, so
  // switching it back on shows it active; one dsh itself keeps from the model does not.
  service.remember("paseo-1", "/work/one", {
    skills: [
      { ...docs, modelInvocable: false, userInvocable: false },
      mail,
      { name: "secret", description: "Kept from the model.", source: "custom", modelInvocable: false, userInvocable: true },
    ],
    injected: false,
    supported: true,
  });
  await service.save({ disabled: [] });
  const again = await service.list("paseo-1");
  assert.deepEqual(again.skills.map(({ name, enabled, active }) => [name, enabled, active]), [
    ["lark-doc", true, true],
    ["lark-mail", true, true],
    ["secret", true, false],
  ]);
  assert.deepEqual([again.injected, again.supported, again.live], [false, true, false]);
  // A hosted session's own answer comes first.
  const live = { skills: [], injected: true, supported: true };
  const remove = service.host("paseo-1", { list: async () => live });
  assert.deepEqual(await service.list("paseo-1"), { ...live, live: true });
  remove();
  assert.deepEqual(await service.list("paseo-1"), again);

  // Asked as its process was closing: the bridge is gone before the connector
  // withdraws, and its failure is answered from what it last resolved.
  const closing = service.host("paseo-1", {
    list: async () => {
      closing();
      throw new Error("读取 skills 超时");
    },
  });
  assert.deepEqual(await service.list("paseo-1"), again, "closed while asked");
  closing();
});

test("what is remembered gives way past its cap, oldest first", async () => {
  const service = new DshSkillsService(join(home, "caps", "skills.json"));
  const nothing = { skills: [], injected: true, supported: true };
  for (let index = 0; index < 200; index++) service.remember(`paseo-${index}`, undefined, nothing);
  assert.equal((await service.list("paseo-0")).injected, true);
  service.remember("paseo-200", undefined, nothing);
  assert.equal((await service.list("paseo-0")).injected, null, "the oldest session gave way");
  assert.equal((await service.list("paseo-200")).injected, true);

  for (let index = 0; index < 50; index++) service.remember(undefined, `/work/${index}`, nothing);
  service.locate("paseo-dir", "/work/0");
  assert.equal((await service.list("paseo-dir")).injected, true);
  service.remember(undefined, "/work/50", nothing);
  assert.equal((await service.list("paseo-dir")).injected, null, "the oldest directory gave way");
  assert.equal((await service.list("paseo-200")).injected, true, "directories do not crowd out sessions");
});

test("a list file that is absent, unreadable or malformed reads as nothing switched off", () => {
  const absent = join(home, "absent", "skills.json");
  assert.deepEqual(new DshSkillsStore(absent).read(), { version: 1, disabled: [], known: {}, skillsOffModels: [] });

  const file = join(home, "skills-file", "skills.json");
  const store = new DshSkillsStore(file);
  try {
    writeFileSync(file, "{not json");
  } catch {
    // The directory does not exist yet: a save creates it.
  }
  store.save(["ok-one"]);
  assert.deepEqual(read(file), { version: 1, disabled: ["ok-one"], known: {}, skillsOffModels: [] });
  writeFileSync(file, "{not json");
  assert.deepEqual(store.read(), { version: 1, disabled: [], known: {}, skillsOffModels: [] });

  writeFileSync(file, JSON.stringify({
    version: 1,
    disabled: ["ok-one", "Bad Name", 3, "ok-one"],
    known: {
      "ok-one": { description: "One.", source: "user-agents", location: "~/one/SKILL.md" },
      "bad name": { description: "x" },
      broken: "nope",
      "empty": { description: 7, source: {}, location: null },
    },
    skillsOffModels: [" qwen4 ", "Qwen4", "", 7, "deepseek-official", "qwen4"],
  }));
  const parsed = store.read();
  assert.deepEqual(parsed, {
    version: 1,
    disabled: ["ok-one"],
    known: {
      "ok-one": { description: "One.", source: "user-agents", location: "~/one/SKILL.md" },
      empty: { description: "", source: "", location: "" },
    },
    skillsOffModels: ["qwen4", "Qwen4", "deepseek-official"],
  });
  // A save keeps what was reported, and drops what the file could not use.
  store.save(["ok-one", "ok-two"]);
  assert.deepEqual(read(file), { ...parsed, disabled: ["ok-one", "ok-two"] });
  assert.deepEqual(knownSkillViews(parsed).map(({ name, enabled, active }) => [name, enabled, active]), [
    ["empty", true, true],
    ["ok-one", false, false],
  ]);
});

test("a model on the list starts its sessions without skills, matched by the whole name or either part of it", () => {
  const listed = ["qwen4", "deepseek-official"];
  // Paseo names a dsh model by its provider and its model id together.
  assert.equal(modelStartsWithoutSkills(listed, '["qwen4","qwen4"]'), true, "the model id");
  assert.equal(modelStartsWithoutSkills(listed, '["bai","Qwen4"]'), true, "either part, whatever its case");
  assert.equal(modelStartsWithoutSkills(listed, '["deepseek-official","deepseek-flash"]'), true, "a provider takes in every model of its own");
  assert.equal(modelStartsWithoutSkills(listed, "qwen4"), true, "a name that is no pair");
  assert.equal(modelStartsWithoutSkills(['["qwen4","qwen4"]'], '["qwen4","qwen4"]'), true, "the whole name as Paseo spells it");
  assert.equal(modelStartsWithoutSkills(listed, '["token88","deepseek-v4.1-flash-1214"]'), false);
  assert.equal(modelStartsWithoutSkills(listed, '["qwen4-lite","qwen4-lite"]'), false, "a longer name is another model");
  assert.equal(modelStartsWithoutSkills(listed, '["qwen4'), false, "a name that does not parse is matched as it is");
  assert.equal(modelStartsWithoutSkills(listed, undefined), false, "a session that names no model");
  assert.equal(modelStartsWithoutSkills([], '["qwen4","qwen4"]'), false, "nothing listed");
});

test("what the list file says about a model is read with it and kept through the plugin's own writes", async () => {
  const service = new DshSkillsService(join(home, "models", "skills.json"));
  assert.equal(service.injectsByDefault('["qwen4","qwen4"]'), true, "no file: every model starts with skills on");

  const file = service.file;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, disabled: [], known: {}, skillsOffModels: ["qwen4"] }));
  assert.equal(service.injectsByDefault('["qwen4","qwen4"]'), false);
  assert.equal(service.injectsByDefault('["deepseek-official","deepseek-flash"]'), true);
  assert.equal(service.injectsByDefault(undefined), true, "a session that names no model starts as before");
  // The file is edited while the plugin runs: every new session reads it again.
  writeFileSync(file, JSON.stringify({ version: 1, disabled: [], known: {}, skillsOffModels: [] }));
  assert.equal(service.injectsByDefault('["qwen4","qwen4"]'), true);

  writeFileSync(file, JSON.stringify({ version: 1, disabled: [], known: {}, skillsOffModels: ["qwen4"] }));
  await service.save({ disabled: ["lark-doc"] });
  assert.deepEqual([read(file).disabled, read(file).skillsOffModels], [["lark-doc"], ["qwen4"]], "a save keeps the models");
  service.note([docs]);
  assert.deepEqual(read(file).skillsOffModels, ["qwen4"], "recording what a session listed keeps them");
  // A refresh drops a skill whose file is gone, and keeps the models.
  service.note([{ ...docs, name: "gone-skill", path: join(home, "gone", "SKILL.md") }]);
  await service.list(undefined, { refresh: true });
  const kept = read(file);
  assert.deepEqual([Object.keys(kept.known as object), kept.skillsOffModels], [["lark-doc"], ["qwen4"]]);
});

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}
