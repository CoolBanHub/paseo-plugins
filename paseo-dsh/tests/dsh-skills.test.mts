import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DshSkillsService,
  DshSkillsStore,
  abbreviateHome,
  isSkillName,
  knownSkillViews,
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
  path: "/opt/skills/lark-mail/SKILL.md",
  modelInvocable: true,
  userInvocable: true,
};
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
  assert.deepEqual(read(file), { version: 1, disabled: ["lark-doc", "lark-mail"], known: {} });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  await service.save({ disabled: ["lark-mail"] });
  assert.deepEqual(service.disabled(), ["lark-mail"]);
  await service.save({ disabled: [] });
  assert.deepEqual(read(file), { version: 1, disabled: [], known: {} });

  // A name dsh could not resolve is refused, and the list stays as it was.
  await assert.rejects(service.save({ disabled: ["Lark Doc"] }), /不是合法的 skill 名称：Lark Doc/);
  await assert.rejects(service.save({ disabled: Array.from({ length: 2001 }, (_, index) => `skill-${index}`) }), /不能超过 2000 个/);
  assert.deepEqual(read(file), { version: 1, disabled: [], known: {} });
});

test("a list with no session shows what sessions reported, each switched off or not", async () => {
  const service = new DshSkillsService(join(home, "known", "skills.json"));
  assert.deepEqual(await service.list(), { skills: [], injected: null, supported: true, live: false });

  assert.equal(service.note([docs, mail, { name: "bad name", description: "", source: "", modelInvocable: true, userInvocable: true }]), true);
  assert.equal(service.note([docs]), false, "the same report again writes nothing");
  assert.deepEqual(read(service.file).known, {
    "lark-doc": { description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md" },
    "lark-mail": { description: "Mail.", source: "user-agents", location: "/opt/skills/lark-mail/SKILL.md" },
  });
  assert.deepEqual(await service.list(), {
    skills: [
      { name: "lark-doc", description: "Docs.", source: "user-agents", location: "~/.agents/skills/lark-doc/SKILL.md", enabled: true, active: true },
      { name: "lark-mail", description: "Mail.", source: "user-agents", location: "/opt/skills/lark-mail/SKILL.md", enabled: true, active: true },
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
    { name: "lark-mail", description: "Mail.", source: "user-agents", location: "/opt/skills/lark-mail/SKILL.md", enabled: true, active: true },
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
    { name: "lark-mail", description: "Mail.", source: "user-agents", location: "/opt/skills/lark-mail/SKILL.md", enabled: true, active: true },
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

test("a list file that is absent, unreadable or malformed reads as nothing switched off", () => {
  const absent = join(home, "absent", "skills.json");
  assert.deepEqual(new DshSkillsStore(absent).read(), { version: 1, disabled: [], known: {} });

  const file = join(home, "skills-file", "skills.json");
  const store = new DshSkillsStore(file);
  try {
    writeFileSync(file, "{not json");
  } catch {
    // The directory does not exist yet: a save creates it.
  }
  store.save(["ok-one"]);
  assert.deepEqual(read(file), { version: 1, disabled: ["ok-one"], known: {} });
  writeFileSync(file, "{not json");
  assert.deepEqual(store.read(), { version: 1, disabled: [], known: {} });

  writeFileSync(file, JSON.stringify({
    version: 1,
    disabled: ["ok-one", "Bad Name", 3, "ok-one"],
    known: {
      "ok-one": { description: "One.", source: "user-agents", location: "~/one/SKILL.md" },
      "bad name": { description: "x" },
      broken: "nope",
      "empty": { description: 7, source: {}, location: null },
    },
  }));
  const parsed = store.read();
  assert.deepEqual(parsed, {
    version: 1,
    disabled: ["ok-one"],
    known: {
      "ok-one": { description: "One.", source: "user-agents", location: "~/one/SKILL.md" },
      empty: { description: "", source: "", location: "" },
    },
  });
  // A save keeps what was reported, and drops what the file could not use.
  store.save(["ok-one", "ok-two"]);
  assert.deepEqual(read(file), { ...parsed, disabled: ["ok-one", "ok-two"] });
  assert.deepEqual(knownSkillViews(parsed).map(({ name, enabled, active }) => [name, enabled, active]), [
    ["empty", true, true],
    ["ok-one", false, false],
  ]);
});

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}
