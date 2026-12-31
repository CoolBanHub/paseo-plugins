import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaunchWrap, checkTap, platformSupported } from "../server/launch-wrap.ts";
import { launcherPath, tapPath } from "../server/paths.ts";
import {
  TokenUsage,
  providerAllowsLaunchWrap,
  timelineAppender,
  type SessionOpenView,
} from "../server/token-usage.ts";
import type { UsageRecord } from "../shared/usage.ts";

/** The plugin's own directory, where the tap these tests start lives. */
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The tap is started by `/bin/sh`. */
const posix = process.platform !== "win32";
type Options = ConstructorParameters<typeof TokenUsage>[0];

async function withDirectory(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "token-usage-plugin-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A plugin over its own data directory, started for `fn` and stopped after it, however `fn` ends. */
async function withUsage<T>(dataDirectory: string, options: Options, fn: (usage: TokenUsage) => Promise<T>): Promise<T> {
  const usage = new TokenUsage({ pluginRoot: PLUGIN_ROOT, ...options, dataDirectory });
  try {
    await usage.start();
    return await fn(usage);
  } finally {
    await usage.stop();
  }
}

type Entry = { provider: string; launchWrap?: boolean };

/** Paseo's API as a hook is handed it, down to what this plugin asks of it. */
function fakePaseo(entries: Entry[] | Error = [
  { provider: "claude", launchWrap: true },
  { provider: "codex", launchWrap: true },
]) {
  const appended: Array<{ agentId: string; item: unknown }> = [];
  const paseo = {
    providers: {
      snapshot: async () => {
        if (entries instanceof Error) throw entries;
        return { entries };
      },
    },
    agents: {
      ref: (agentId: string) => ({
        timeline: {
          append: async (item: unknown) => {
            appended.push({ agentId, item });
          },
        },
      }),
    },
  };
  return { paseo, appended };
}

const session = (provider: string, overrides: Partial<SessionOpenView> = {}): SessionOpenView => ({
  provider,
  agentId: "agent-1",
  cwd: "/work",
  purpose: "interactive",
  background: false,
  wrap: undefined,
  ...overrides,
});

/** The wrap a Claude session of this plugin gets, for the agent named. */
const wrapFor = (directory: string, provider: string, agentId: string) => [
  "/bin/sh",
  launcherPath(PLUGIN_ROOT),
  process.execPath,
  tapPath(PLUGIN_ROOT),
  join(directory, "usage.sock"),
  provider,
  agentId,
];

/** One record as a tap writes it, on a connection of its own. */
function report(socketPath: string, record: UsageRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => socket.end(`${JSON.stringify(record)}\n`));
    socket.on("error", reject);
    socket.on("close", () => resolve());
  });
}

const codexRecord = (seq: number): UsageRecord => ({
  v: 1,
  provider: "codex",
  agentId: "agent-1",
  tap: "4321.a",
  seq,
  input: 10,
  output: 5,
});

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition() && tries < 400; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a Claude Code or Codex session opened for use is started behind the tap", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    let clock = 1_000_000;
    return withUsage(directory, { now: () => clock }, async (usage) => {
    assert.ok(usage.listening);
    assert.equal(usage.settings().unavailable, null);
    const { paseo } = fakePaseo();
    assert.deepEqual(await usage.sessionWrap(session("claude"), paseo), wrapFor(directory, "claude", "agent-1"));
    assert.deepEqual(await usage.sessionWrap(session("codex"), paseo), wrapFor(directory, "codex", "agent-1"));
    // The session's directory goes with the question to Paseo, once the last answer has grown old.
    clock += 31_000;
    const asked: unknown[] = [];
    await usage.sessionWrap(session("claude", { agentId: "agent-2", cwd: "/elsewhere" }), {
      providers: { snapshot: async (options: { cwd: string }) => { asked.push(options); return { entries: [] }; } },
    });
    assert.deepEqual(asked, [{ cwd: "/elsewhere" }]);
    });
  });
});

test("once stopped, no session is put behind the tap", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const usage = await withUsage(directory, {}, async (running) => running);
    assert.equal(await usage.sessionWrap(session("claude"), fakePaseo().paseo), undefined);
  });
});

test("other providers, history opens and helpers are left alone", { skip: !posix }, async () => {
  await withDirectory((directory) => withUsage(directory, {}, async (usage) => {
    const { paseo } = fakePaseo();
    for (const view of [
      session("zcode"),
      session("dsh"),
      session("claude", { purpose: "history" }),
      session("claude", { background: true }),
    ]) {
      assert.equal(await usage.sessionWrap(view, paseo), undefined, JSON.stringify(view));
    }
  }));
});

test("a session another plugin wrapped is left alone", { skip: !posix }, async () => {
  await withDirectory((directory) => withUsage(directory, {}, async (usage) => {
    const { paseo } = fakePaseo();
    assert.equal(await usage.sessionWrap(session("claude", { wrap: ["/usr/bin/sandbox", "run"] }), paseo), undefined);
  }));
});

test("Paseo is asked first, and a provider it does not let be wrapped is left alone", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    let clock = 1_000_000;
    return withUsage(directory, { now: () => clock }, async (usage) => {
      // An older Paseo, whose snapshot does not say a provider may be wrapped.
      const older = fakePaseo([{ provider: "claude" }, { provider: "codex", launchWrap: false }]);
      assert.equal(await usage.sessionWrap(session("claude"), older.paseo), undefined);
      assert.equal(await usage.sessionWrap(session("codex"), older.paseo), undefined);
      // Said on the settings page once both were asked.
      assert.match(usage.settings().unavailable ?? "", /不支持/);
      // Its answer stands for a while; then a Paseo that answers for Codex alone is heard.
      const partly = fakePaseo([{ provider: "claude" }, { provider: "codex", launchWrap: true }]);
      assert.equal(await usage.sessionWrap(session("codex"), partly.paseo), undefined);
      clock += 31_000;
      assert.equal(await usage.sessionWrap(session("claude", { agentId: "agent-2" }), partly.paseo), undefined);
      assert.deepEqual(await usage.sessionWrap(session("codex"), partly.paseo), wrapFor(directory, "codex", "agent-1"));
      assert.equal(usage.settings().unavailable, null);
    });
  });
});

test("a provider Paseo could not answer for is left alone, and asked again later", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    let clock = 1_000_000;
    return withUsage(directory, { now: () => clock }, async (usage) => {
      const failing = fakePaseo(new Error("not connected"));
      assert.equal(await usage.sessionWrap(session("claude"), failing.paseo), undefined);
      // An answer that did not come is not held against the provider: the next session asks again.
      const working = fakePaseo();
      clock += 1_000;
      assert.deepEqual(await usage.sessionWrap(session("claude"), working.paseo), wrapFor(directory, "claude", "agent-1"));
    });
  });
});

test("a switched-off provider is left alone, from the next session on", { skip: !posix }, async () => {
  await withDirectory((directory) => withUsage(directory, {}, async (usage) => {
    const { paseo } = fakePaseo();
    assert.deepEqual(await usage.sessionWrap(session("claude"), paseo), wrapFor(directory, "claude", "agent-1"));
    assert.deepEqual(await usage.saveSwitches({ claude: false, codex: true }), { claude: false, codex: true, unavailable: null });
    assert.equal(await usage.sessionWrap(session("claude"), paseo), undefined);
    assert.deepEqual(await usage.sessionWrap(session("codex"), paseo), wrapFor(directory, "codex", "agent-1"));
    // What is stored is what the next start reads.
    const again = new TokenUsage({ pluginRoot: PLUGIN_ROOT, dataDirectory: directory });
    assert.deepEqual(again.settings(), { claude: false, codex: true, unavailable: null });
    assert.deepEqual(await again.saveSwitches({ claude: true, codex: true }), { claude: true, codex: true, unavailable: null });
  }));
});

test("what a tap reports becomes a row in that agent's timeline", { skip: !posix }, async () => {
  await withDirectory((directory) => withUsage(directory, {}, async (usage) => {
    const { paseo, appended } = fakePaseo();
    usage.rememberPaseo(paseo);
    await report(join(directory, "usage.sock"), { ...codexRecord(3), cacheRead: 12_000, reasoning: 4, decodeMs: 900 });
    await until(() => appended.length >= 1);
    // As it goes over the wire: a count that was not reported is not there.
    assert.deepEqual(JSON.parse(JSON.stringify(appended)), [
      {
        agentId: "agent-1",
        item: {
          type: "plugin",
          id: "token-usage:4321.a:3",
          kind: "token-usage",
          version: 1,
          data: { provider: "codex", input: 10, cacheRead: 12_000, output: 5, reasoning: 4, decodeMs: 900 },
        },
      },
    ]);
  }));
});

test("nothing is written for a switched-off provider, before a hook ran, or without a way to append; the last two are said", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    const lines: string[] = [];
    let clock = 5_000_000;
    return withUsage(directory, { log: (line) => void lines.push(line), now: () => clock }, async (usage) => {
      const socketPath = join(directory, "usage.sock");
      const { paseo, appended } = fakePaseo();
      // The plugin was reloaded and no hook has run since: said once, whatever else comes in meanwhile.
      await report(socketPath, codexRecord(1));
      await report(socketPath, { ...codexRecord(2), agentId: "agent-2" });
      // Switched off since the session opened: by choice, so nothing is said.
      await usage.saveSwitches({ claude: true, codex: false });
      usage.rememberPaseo(paseo);
      await report(socketPath, codexRecord(3));
      // A Paseo whose API has no way to append to a timeline: said once the minute is over.
      await usage.saveSwitches({ claude: true, codex: true });
      usage.rememberPaseo({ providers: {} });
      await report(socketPath, codexRecord(4));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(appended.length, 0);
      assert.deepEqual(lines, [`Token 用量记不下来（agent-1）：插件重载后还没有会话跑过钩子，拿不到写入接口`]);
      clock += 61_000;
      await report(socketPath, codexRecord(5));
      await until(() => lines.length >= 2);
      assert.deepEqual(lines[1], `Token 用量记不下来（agent-1）：这个 Paseo 的接口里没有写时间线的办法`);
      // The session's next turn runs a hook, which hands over the API: what its tap reports from there is written, the rest is not made up.
      usage.rememberPaseo(paseo);
      await report(socketPath, codexRecord(6));
      await until(() => appended.length >= 1);
      assert.deepEqual(appended.map(({ item }) => (item as { id: string }).id), ["token-usage:4321.a:6"]);
    });
  });
});

test("more rows than a minute allows are left out and said once, and counted again the next minute", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    let clock = 5_000_000;
    const lines: string[] = [];
    return withUsage(directory, { now: () => clock, log: (line) => void lines.push(line) }, async (usage) => {
      const { paseo, appended } = fakePaseo();
      usage.rememberPaseo(paseo);
      const socketPath = join(directory, "usage.sock");
      // The receiver takes 64 records off one connection; a tap writes one per connection.
      for (let round = 0; round < 5; round += 1) {
        await Promise.all(Array.from({ length: 61 }, (_, index) => report(socketPath, codexRecord(round * 61 + index + 1))));
      }
      await until(() => appended.length >= 300);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(appended.length, 300);
      assert.deepEqual(lines, ["Token 用量这一分钟超过了 300 行，多出的没有记"]);
      clock += 61_000;
      await report(socketPath, codexRecord(999));
      await until(() => appended.length >= 301);
      assert.equal(appended.length, 301);
    });
  });
});

test("a failing append is said once and costs no more than that row", { skip: !posix }, async () => {
  await withDirectory((directory) => {
    const lines: string[] = [];
    return withUsage(directory, { log: (line) => void lines.push(line) }, async (usage) => {
      usage.rememberPaseo({
        agents: { ref: () => ({ timeline: { append: async () => { throw new Error("Unknown agent 'agent-1'"); } } }) },
      });
      await report(join(directory, "usage.sock"), codexRecord(1));
      await report(join(directory, "usage.sock"), codexRecord(2));
      await until(() => lines.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The same failure is not said twice in a minute.
      assert.deepEqual(lines, ["写入 Token 用量失败：Unknown agent 'agent-1'"]);
    });
  });
});

test("why nothing is accounted is said, and nothing is wrapped meanwhile", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const { paseo } = fakePaseo();

    const windows = new TokenUsage({ platform: "win32", pluginRoot: PLUGIN_ROOT, dataDirectory: directory });
    await windows.start();
    assert.equal(windows.settings().unavailable, "Token 用量只在 macOS 和 Linux 上统计");
    assert.equal(await windows.sessionWrap(session("claude"), paseo), undefined);

    await withUsage(join(directory, "data-1"), { pluginRoot: join(directory, "no-tap") }, async (empty) => {
      assert.equal(empty.settings().unavailable, "插件目录里缺少计数程序（server/tap/）");
      assert.equal(await empty.sessionWrap(session("claude"), paseo), undefined);
    });

    const notNode = join(directory, "not-a-program");
    await writeFile(notNode, "not a program");
    await chmod(notNode, 0o600);
    await withUsage(join(directory, "data-2"), { nodePath: notNode }, async (broken) => {
      assert.match(broken.settings().unavailable ?? "", /^计数进程在这台机器上跑不起来：无法运行 /);
      assert.equal(await broken.sessionWrap(session("claude"), paseo), undefined);
    });
  });
});

test("asked again, the checks run again: once what was in the way is gone, sessions are put behind the tap", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const { paseo, appended } = fakePaseo();
    const dataDirectory = join(directory, "data");
    // A file in the socket's place: nothing can listen there, and it is not removed.
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(join(dataDirectory, "usage.sock"), "keep");
    const usage = new TokenUsage({ pluginRoot: PLUGIN_ROOT, dataDirectory });
    try {
      await usage.start();
      assert.equal(usage.listening, false);
      assert.match(usage.settings().unavailable ?? "", /^用量统计没有启动：.*不是 socket$/);
      assert.equal(await usage.sessionWrap(session("claude"), paseo), undefined);
      assert.equal(await readFile(join(dataDirectory, "usage.sock"), "utf8"), "keep");
      // Gone, and asked again: the same plugin, without a reload.
      await rm(join(dataDirectory, "usage.sock"));
      await usage.start();
      assert.equal(usage.listening, true);
      assert.deepEqual(usage.settings(), { claude: true, codex: true, unavailable: null });
      assert.deepEqual(await usage.sessionWrap(session("claude"), paseo), wrapFor(dataDirectory, "claude", "agent-1"));
      // Asked again with nothing in the way: listened on once, the earlier listener gone.
      await usage.start();
      assert.equal(usage.listening, true);
      usage.rememberPaseo(paseo);
      await report(join(dataDirectory, "usage.sock"), { ...codexRecord(1), provider: "claude" });
      await until(() => appended.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(appended.length, 1);
    } finally {
      await usage.stop();
    }
    assert.equal(usage.listening, false);
  });
});

test("the plugin directory is read from the daemon's config when it is not given", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    /** A plugin left to find its own directory, started for `fn` and stopped after it. */
    const findOwn = async (fn: (usage: TokenUsage) => Promise<void>) => {
      const usage = new TokenUsage({ dataDirectory: directory });
      try {
        await usage.start();
        await fn(usage);
      } finally {
        await usage.stop();
      }
    };
    const home = process.env.PASEO_HOME;
    const root = process.env.TOKEN_USAGE_PLUGIN_ROOT;
    try {
      process.env.PASEO_HOME = directory;
      delete process.env.TOKEN_USAGE_PLUGIN_ROOT;
      await findOwn(async (noConfig) => {
        assert.match(noConfig.settings().unavailable ?? "", /^找不到插件目录/);
      });
      await writeFile(join(directory, "config.json"), JSON.stringify({ plugins: { "token-usage": { path: PLUGIN_ROOT } } }));
      await findOwn(async (configured) => {
        assert.equal(configured.settings().unavailable, null);
      });
      // The environment names the directory ahead of the config.
      process.env.TOKEN_USAGE_PLUGIN_ROOT = PLUGIN_ROOT;
      await writeFile(join(directory, "config.json"), "{}");
      await findOwn(async (fromEnv) => {
        assert.equal(fromEnv.settings().unavailable, null);
      });
    } finally {
      if (home === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = home;
      if (root === undefined) delete process.env.TOKEN_USAGE_PLUGIN_ROOT;
      else process.env.TOKEN_USAGE_PLUGIN_ROOT = root;
    }
  });
});

/** An installation of this plugin in `root`: a copy of the tap, which is all the checks look for. */
async function installation(root: string): Promise<string> {
  cpSync(join(PLUGIN_ROOT, "server", "tap"), join(root, "server", "tap"), { recursive: true });
  await chmod(join(root, "server", "tap", "launch.sh"), 0o755);
  return root;
}

/** What the daemon's config.json names as this plugin's directory: a local folder, or a managed installation's copy. */
const configNaming = (directory: string, path: string) =>
  writeFile(join(directory, "config.json"), JSON.stringify({ plugins: { "token-usage": { path } } }));

/** The wrap a Claude session gets, with the launcher, tap and Node named. */
const wrapNaming = (installation: string, nodePath: string, directory: string) => [
  "/bin/sh",
  launcherPath(installation),
  nodePath,
  tapPath(installation),
  join(directory, "usage.sock"),
  "claude",
  "agent-1",
];

/** A Paseo home in `directory` for `fn`: the plugin is left to find its directory in its config, not told by the environment. */
async function withHome(directory: string, fn: () => Promise<void>): Promise<void> {
  const home = process.env.PASEO_HOME;
  const root = process.env.TOKEN_USAGE_PLUGIN_ROOT;
  try {
    process.env.PASEO_HOME = directory;
    delete process.env.TOKEN_USAGE_PLUGIN_ROOT;
    await fn();
  } finally {
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
    if (root === undefined) delete process.env.TOKEN_USAGE_PLUGIN_ROOT;
    else process.env.TOKEN_USAGE_PLUGIN_ROOT = root;
  }
}

/** A Node that takes a moment before it runs: what happens meanwhile can be placed in time. */
async function slowNode(directory: string): Promise<string> {
  const path = join(directory, "slow-node");
  await writeFile(path, `#!/bin/sh\nsleep 0.3\nexec "${process.execPath}" "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

// `paseo plugin update` starts the new version of a plugin, rewrites the
// path in config.json only once it is up, and deletes the previous
// installation. These are that sequence, from inside the new process.

test("the config is read again once the tap check is done, so an update that moved the path meanwhile is not missed", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const previous = await installation(join(directory, "previous"));
    const current = await installation(join(directory, "current"));
    const nodePath = await slowNode(directory);
    await withHome(directory, async () => {
      await configNaming(directory, previous);
      const usage = new TokenUsage({ dataDirectory: directory, nodePath });
      try {
        const started = usage.start();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await configNaming(directory, current);
        await started;
        assert.equal(usage.settings().unavailable, null);
        assert.deepEqual(await usage.sessionWrap(session("claude"), fakePaseo().paseo), wrapNaming(current, nodePath, directory));
      } finally {
        await usage.stop();
      }
    });
  });
});

test("a previous installation deleted while its tap is checked is no failure: the checks run from the new one", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const previous = await installation(join(directory, "previous"));
    const current = await installation(join(directory, "current"));
    const nodePath = await slowNode(directory);
    await withHome(directory, async () => {
      await configNaming(directory, previous);
      const lines: string[] = [];
      const usage = new TokenUsage({ dataDirectory: directory, nodePath, log: (line) => void lines.push(line) });
      try {
        const started = usage.start();
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The update is done while the previous tap is being started: it is gone before Node loads it.
        await configNaming(directory, current);
        await rm(previous, { recursive: true, force: true });
        await started;
        assert.equal(usage.settings().unavailable, null);
        assert.deepEqual(lines, [], "nothing is said about the installation that was replaced");
        assert.deepEqual(await usage.sessionWrap(session("claude"), fakePaseo().paseo), wrapNaming(current, nodePath, directory));
      } finally {
        await usage.stop();
      }
    });
  });
});

test("an installation deleted under the running plugin is named in no wrap again: the checks run again from the new one", { skip: !posix }, async () => {
  await withDirectory(async (directory) => {
    const previous = await installation(join(directory, "previous"));
    const current = await installation(join(directory, "current"));
    await withHome(directory, async () => {
      await configNaming(directory, previous);
      const usage = new TokenUsage({ dataDirectory: directory });
      try {
        await usage.start();
        const { paseo } = fakePaseo();
        assert.deepEqual(await usage.sessionWrap(session("claude"), paseo), wrapNaming(previous, process.execPath, directory));
        // The update is done: the config names the new installation, the old one is gone.
        await configNaming(directory, current);
        await rm(previous, { recursive: true, force: true });
        // A wrap naming the deleted launcher would keep the session from starting at all.
        assert.equal(await usage.sessionWrap(session("claude"), paseo), undefined);
        await usage.start();
        assert.equal(usage.settings().unavailable, null);
        assert.deepEqual(await usage.sessionWrap(session("claude"), paseo), wrapNaming(current, process.execPath, directory));
      } finally {
        await usage.stop();
      }
    });
  });
});

test("whether Paseo lets a provider be wrapped is read off its answer, and nowhere else", async () => {
  const answer = (entries: unknown) => providerAllowsLaunchWrap({ providers: { snapshot: async () => ({ entries }) } }, "claude");
  assert.equal(await answer([{ provider: "claude", launchWrap: true }]), true);
  // An older Paseo, whose entry does not say.
  assert.equal(await answer([{ provider: "codex", launchWrap: true }, { provider: "claude" }]), false);
  assert.equal(await answer([{ provider: "claude", launchWrap: "yes" }]), false);
  assert.equal(await answer([]), false);
  // No answer to go by: a snapshot of another shape, a Paseo that cannot be asked, one that fails.
  assert.equal(await answer(undefined), undefined);
  assert.equal(await answer("not a list"), undefined);
  assert.equal(await providerAllowsLaunchWrap({}, "claude"), undefined);
  assert.equal(await providerAllowsLaunchWrap(undefined, "claude"), undefined);
  assert.equal(
    await providerAllowsLaunchWrap({ providers: { snapshot: async () => { throw new Error("offline"); } } }, "claude"),
    undefined,
  );
});

test("the timeline's append is taken from Paseo's handle, or there is none", async () => {
  const calls: Array<[unknown, unknown]> = [];
  const timeline = {
    append: function (this: unknown, item: unknown) {
      calls.push([this, item]);
      return Promise.resolve(7);
    },
  };
  const append = timelineAppender({ agents: { ref: (agentId: string) => ({ id: agentId, timeline }) } }, "agent-1");
  assert.ok(append);
  assert.equal(await append({ type: "plugin" }), 7);
  assert.deepEqual(calls, [[timeline, { type: "plugin" }]]);
  // A Paseo without it, an agent it does not know, a handle without a timeline.
  assert.equal(timelineAppender({}, "agent-1"), undefined);
  assert.equal(timelineAppender(undefined, "agent-1"), undefined);
  assert.equal(timelineAppender({ agents: {} }, "agent-1"), undefined);
  assert.equal(timelineAppender({ agents: { ref: () => null } }, "agent-1"), undefined);
  assert.equal(timelineAppender({ agents: { ref: () => ({}) } }, "agent-1"), undefined);
  assert.equal(timelineAppender({ agents: { ref: () => { throw new Error("Unknown agent"); } } }, "agent-1"), undefined);
});

test("the wrap names the launcher, the tap and what they need", () => {
  assert.deepEqual(
    buildLaunchWrap({
      nodePath: "/node",
      launcher: "/plugin/server/tap/launch.sh",
      tap: "/plugin/server/tap/tap.cjs",
      socketPath: "/data/usage.sock",
      provider: "codex",
      agentId: "agent-9",
    }),
    ["/bin/sh", "/plugin/server/tap/launch.sh", "/node", "/plugin/server/tap/tap.cjs", "/data/usage.sock", "codex", "agent-9"],
  );
  assert.equal(platformSupported("darwin"), true);
  assert.equal(platformSupported("linux"), true);
  assert.equal(platformSupported("win32"), false);
});

test("the tap is started once here before any session is put behind it", { skip: !posix }, async () => {
  const options = { nodePath: process.execPath, launcher: launcherPath(PLUGIN_ROOT), tap: tapPath(PLUGIN_ROOT) };
  assert.deepEqual(await checkTap(options), { ok: true });
  await withDirectory(async (directory) => {
    const missing = await checkTap({ ...options, launcher: join(directory, "missing.sh") });
    assert.match((missing as { error: string }).error, /^找不到计数程序 /);
    const notNode = join(directory, "not-a-program");
    await writeFile(notNode, "x");
    await chmod(notNode, 0o600);
    const broken = await checkTap({ ...options, nodePath: notNode });
    assert.match((broken as { error: string }).error, /^无法运行 /);
  });
});
