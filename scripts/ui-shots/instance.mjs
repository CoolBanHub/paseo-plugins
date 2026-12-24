import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The isolated Paseo instance the stills are taken in. Nothing here is the daemon in real use:
//
//   another home and port      <dir>/home, and a port of its own
//   an empty environment       isolatedEnv(): the fake HOME, PASEO_HOME, git that reads no system
//                              configuration and never asks for a password, and nothing of the shell's
//   no program of the machine  the PATH holds <dir>/bin and the system's directories, nothing else:
//                              paseo and node are linked into bin by name (linkTools), the fake
//                              programs the fixtures put there stand beside them
//   no way out to the network  sandbox.sb: the loopback interface and unix sockets only
//   fake data only             the fixtures
//
// The daemon in real use is never named: it could only be reached by a call that lost its
// `--home`, or through what this process carries in its environment. So every call goes out with
// `paseoArgs()` and `isolatedEnv()`, and what is about to be stopped is checked first to be this
// instance's own.

export const DEFAULTS = { dir: "/tmp/paseo-ui-shots", port: 6799, debugPort: 9333 };
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const here = fileURLToPath(new URL(".", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Where everything of an instance lives. `dir` is refused unless it is a directory of its own
 * under the system's temporary directory and named for this tool: `teardown` removes it without
 * a further question. `bin` is the only directory of its PATH: the links to `paseo` and `node`
 * and the fake programs the fixtures put there. `envFile` holds what they asked to add to the
 * environment.
 */
export function layout({ dir = DEFAULTS.dir, port = DEFAULTS.port, debugPort = DEFAULTS.debugPort } = {}) {
  if (!/^\/(?:private\/)?tmp\/paseo-ui-shots[A-Za-z0-9._-]*$/.test(dir) || !Number.isInteger(port) || !Number.isInteger(debugPort)) {
    throw new Error(`隔离实例的目录只能是 /tmp/paseo-ui-shots 加一个后缀，端口要是整数（现在是 ${dir}、${port}、${debugPort}）`);
  }
  if (port === debugPort) throw new Error("守护进程和无头 Chrome 不能用同一个端口");
  return {
    dir,
    port,
    debugPort,
    home: join(dir, "home"),
    fakeHome: join(dir, "fakehome"),
    tmp: join(dir, "tmp"),
    bin: join(dir, "bin"),
    envFile: join(dir, "env.json"),
    profile: join(dir, "chrome-profile"),
    chromePid: join(dir, "chrome.pid"),
    sandbox: join(dir, "sandbox.sb"),
  };
}

/** The id a plugin directory declares, or null: what the daemon knows it by. */
export function pluginId(directory) {
  const manifest = join(directory, "paseo-plugin.json");
  if (!existsSync(manifest)) return null;
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).id ?? null;
  } catch {
    return null;
  }
}

/** The home's config.json as this tool writes it: the daemon on the loopback interface of its port, the relay off, the web UI on, and the plugins named. */
export function configFor(place, plugins) {
  return {
    version: 1,
    daemon: { listen: `127.0.0.1:${place.port}`, relay: { enabled: false } },
    pluginsEnabled: true,
    plugins: Object.fromEntries(plugins.map(({ id, path }) => [id, { source: "directory", path, enabled: true }])),
    features: { webUi: { enabled: true } },
  };
}

/**
 * The plugins of a config replaced, everything else in it left as it is — but for three things a
 * run counts on whoever wrote the config before: the port is the one this run was given, the relay
 * stays off, and the web UI stays on.
 */
export function withPlugins(config, place, plugins) {
  const base = configFor(place, plugins);
  return {
    ...base,
    ...config,
    daemon: { ...base.daemon, ...config.daemon, listen: base.daemon.listen, relay: { enabled: false } },
    features: { ...base.features, ...config.features, webUi: { ...base.features.webUi, ...config.features?.webUi, enabled: true } },
    plugins: base.plugins,
  };
}

/** Reads the plugins the home's config names, by id. */
export function pluginsOf(place) {
  const file = join(place.home, "config.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")).plugins ?? {};
  } catch {
    return {};
  }
}

/**
 * The plugins that reach a program of the machine from where the fake HOME does not reach — by an
 * absolute path — and the variable their fixture leaves that points them at a fake instead. Such
 * a plugin is loaded the moment the daemon starts, and would start the real program then.
 */
export const OUT_OF_REACH = { zcode: "ZCODE_CLI_PATH", dsh: "DSH_DESKTOP_APP" };

/**
 * Why the instance must not start yet: a plugin that reaches past the fake HOME is to be loaded,
 * and what points it at a fake is not there — never named, or naming nothing. Null when all is.
 */
export function missingFake(place) {
  const plugins = pluginsOf(place);
  const env = extraEnv(place);
  const missing = Object.keys(OUT_OF_REACH).filter((id) => id in plugins).filter((id) => !env[OUT_OF_REACH[id]] || !existsSync(env[OUT_OF_REACH[id]]));
  return missing.length
    ? `config.json 里加载着 ${missing.join("、")}，实例里却没有它的假程序：一启动，这个插件就会去启动这台机器上真的程序。先建假数据：seed ${missing.map((id) => `--fixture ${id}`).join(" ")}（run 会自己建）`
    : null;
}

/** What the isolation rests on: no fixture may give any of these another value. */
export const OWN_ENV = ["HOME", "PASEO_HOME", "PATH", "TMPDIR", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "SHELL", "LANG"];

/**
 * What the fixtures asked to add to the environment of everything that talks to the instance: an
 * object of strings in `envFile`. It is how a plugin that looks for its program somewhere the
 * fake HOME does not reach — by an absolute path, say — is pointed at a fake instead; what the
 * isolation rests on cannot be given.
 */
export function extraEnv(place) {
  if (!existsSync(place.envFile)) return {};
  let extra;
  try {
    extra = JSON.parse(readFileSync(place.envFile, "utf8"));
  } catch (error) {
    throw new Error(`${place.envFile} 不是一段 JSON：${error.message}`);
  }
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error(`${place.envFile} 要是一个对象：变量的名字到它的值`);
  const problems = Object.entries(extra).flatMap(([name, value]) => {
    if (OWN_ENV.includes(name)) return [`${name} 是隔离靠的，夹具不能给`];
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return [`${name} 不是环境变量的名字`];
    if (typeof value !== "string") return [`${name} 的值只能是一段文字`];
    return [];
  });
  if (problems.length) throw new Error(`${place.envFile} 写得不对：${problems.join("；")}`);
  return extra;
}

/** Adds to what the fixtures asked for the environment; what is there already stays. */
export function addEnv(place, extra) {
  writeFileSync(place.envFile, `${JSON.stringify({ ...extraEnv(place), ...extra }, null, 2)}\n`);
}

/**
 * Takes away what earlier fixtures left for the instance to run — the programs in `bin`, the
 * environment they asked for — and leaves both places empty: what is not named this round is not
 * what the instance is given.
 */
export function clearFakes(place) {
  rmSync(place.envFile, { force: true });
  rmSync(place.bin, { recursive: true, force: true });
  mkdirSync(place.bin, { recursive: true });
}

/**
 * Links `paseo` and `node` into `bin` by the names they are called by. The directories the two
 * were found in are not put on the PATH: on a developer's machine they hold its other programs
 * too — other agents' command lines among them — and a plugin that goes looking for its program
 * on the PATH would find and run the real one.
 *
 * Made afresh every time: seeding empties `bin`, links included.
 */
export function linkTools(place, { paseo, node }) {
  mkdirSync(place.bin, { recursive: true });
  for (const [name, file] of [
    ["paseo", paseo],
    ["node", join(node, "node")],
  ]) {
    rmSync(join(place.bin, name), { force: true });
    symlinkSync(file, join(place.bin, name));
  }
}

/**
 * The environment of everything that talks to the isolated instance: empty, then only what it
 * needs. `paseo` and `node` are the directories the two were found in; the rest is said in the
 * README. The PATH is `bin` and the system's directories, so the two links `linkTools` makes —
 * made here, whenever an environment is handed out, for there to be no step to forget — and the
 * fixtures' fake programs are all that can be run.
 *
 * `extra` reads what the fixtures asked for. It is a parameter only so that a test can hand in
 * what the reader refuses, and see that the isolation's own values stand all the same.
 */
export function isolatedEnv(place, { paseo, node, extra = extraEnv }) {
  linkTools(place, { paseo, node });
  const own = {
    PATH: [place.bin, ...SYSTEM_PATH].join(":"),
    // Paseo looks for its projects below HOME, and git reads its identity from it. It has to be set:
    // with HOME unset, Node's homedir() answers with the real home directory.
    HOME: place.fakeHome,
    PASEO_HOME: place.home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    TMPDIR: place.tmp,
  };
  // What the fixtures asked for is refused when it names one of these, and set first all the same: were it to get past
  // the reader, the isolation's own value is the one that stands.
  return { ...extra(place), ...own };
}

/** What is given to `paseo` on every call: the isolated home first, so a call cannot reach another daemon. */
export const paseoArgs = (place, args) => ["--home", place.home, ...args];

/**
 * Makes the instance's directory: the home with a config naming the plugins, the fake home, a
 * place for temporary files, the place for fake programs, and the sandbox profile. A config that
 * is already there keeps all but its plugins.
 */
export function init(place, plugins) {
  for (const dir of [place.home, place.fakeHome, place.tmp, place.bin]) mkdirSync(dir, { recursive: true });
  const file = join(place.home, "config.json");
  const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, `${JSON.stringify(withPlugins(config, place, plugins), null, 2)}\n`);
  copyFileSync(join(here, "sandbox.sb"), place.sandbox);
  return withPlugins(config, place, plugins);
}

/** The Paseo, Node and Chrome this run uses: the first on the PATH (or where `--paseo` says), the second the one running, the third where Chrome is installed unless `--chrome` says. */
export function tools({ paseo: said, chrome: chromeSaid } = {}, { env = process.env, execPath = process.execPath } = {}) {
  const paseo = said ?? env.PATH.split(":").map((dir) => join(dir, "paseo")).find((file) => executable(file)) ?? null;
  if (!paseo) throw new Error("在 PATH 上找不到 paseo：安装了 Paseo，或者用 --paseo 指出它的位置");
  const chrome = chromeSaid ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!existsSync(chrome)) throw new Error(`找不到 Chrome（${chrome}）：用 --chrome 指出它的位置`);
  return { paseo, node: dirname(execPath), chrome };
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// ---- what is running ---------------------------------------------------------------------------

/** Runs a command and says how it came out instead of throwing: for the ones that fail when nothing is there. */
function tryRun(command, args, options = {}) {
  try {
    return { code: 0, out: execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...options }).trim() };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() };
  }
}

/** The processes that listen on a TCP port. */
function listeners(port) {
  const found = tryRun("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  return found.code === 0 ? [...new Set(found.out.split("\n").filter(Boolean))] : [];
}

/** The parent of a process, or null when there is none to ask. */
function parentOf(pid) {
  const out = tryRun("ps", ["-p", String(pid), "-o", "ppid="]);
  return out.code === 0 ? out.out.trim() || null : null;
}

const alive = (pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};
const commandOf = (pid) => tryRun("ps", ["-p", String(pid), "-o", "command="]).out;

/** Whether a process is `ancestor` itself or descends from it, three levels up at most. */
export function descendsFrom(pid, ancestor, parent = parentOf) {
  let current = String(pid);
  for (let level = 0; level < 4; level += 1) {
    if (ancestor !== null && ancestor !== undefined && current === String(ancestor)) return true;
    current = parent(current);
    if (!current || current === "1") return false;
  }
  return false;
}

/**
 * Every process of this user that runs with the instance's fake HOME. That is everything the
 * instance started and still holds, except the daemon itself: it rewrites its process title,
 * which hides its environment from ps.
 */
export function withFakeHome(place, { run = tryRun } = {}) {
  const mine = run("pgrep", ["-u", String(process.getuid())]);
  if (mine.code !== 0 || !mine.out) return [];
  const table = run("ps", ["eww", "-p", [...new Set(mine.out.split("\n"))].join(",")], { maxBuffer: 256 * 1024 * 1024 });
  if (table.code !== 0) return [];
  const token = `HOME=${place.fakeHome}`;
  const found = [];
  for (const line of table.out.split("\n")) {
    const [pid, ...fields] = line.trim().split(/\s+/);
    if (pid && fields.includes(token)) found.push(pid);
  }
  return found;
}

/** Waits until a process is gone, ten seconds at most; says whether it is. */
async function gone(pid) {
  for (let i = 0; i < 10 && alive(pid); i += 1) await sleep(1000);
  return !alive(pid);
}

async function until(read, { seconds = 20, what }) {
  for (let i = 0; i < seconds; i += 1) {
    const value = read();
    if (value) return value;
    await sleep(1000);
  }
  throw new Error(what);
}

// ---- the instance ------------------------------------------------------------------------------

/** Calls the Paseo CLI against the isolated instance, and nowhere else. */
function paseo(place, found, args, options = {}) {
  return execFileSync(found.paseo, paseoArgs(place, args), { encoding: "utf8", env: isolatedEnv(place, found), stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

/** The supervisor the home's pid file names, or null. */
function recordedSupervisor(place) {
  try {
    return JSON.parse(readFileSync(join(place.home, "paseo.pid"), "utf8")).pid ?? null;
  } catch {
    return null;
  }
}

/**
 * The daemon on the instance's port, if one is there — and only if it is this instance's own:
 * the process on the port is the supervisor the home's pid file names, or descends from it.
 */
function ownDaemon(place, listening = listeners) {
  const onPort = listening(place.port);
  if (!onPort.length) return null;
  const recorded = recordedSupervisor(place);
  for (const pid of onPort) {
    if (!descendsFrom(pid, recorded)) {
      throw new Error(`端口 ${place.port} 被 ${pid} 占着，它不是这个隔离实例的守护进程（pid 文件记的是 ${recorded}）：什么都不动`);
    }
  }
  return { onPort, recorded };
}

/** The daemon's plugin hosts and the gits it runs: what it started, and that runs with the fake HOME. */
export function daemonChildren(place) {
  const daemon = listeners(place.port)[0];
  if (!daemon) return [];
  return withFakeHome(place).filter((pid) => parentOf(pid) === daemon);
}

/** The Chrome on the instance's debugging port, if one is there — and only if it is the one this instance started: its command names this port and this profile. */
function ownChrome(place, listening = listeners) {
  const onPort = listening(place.debugPort);
  for (const pid of onPort) {
    const command = commandOf(pid);
    if (!command.includes(`--remote-debugging-port=${place.debugPort}`) || !command.includes(`--user-data-dir=${place.profile}`)) {
      throw new Error(`端口 ${place.debugPort} 被 ${pid} 占着，它不是这个实例的无头 Chrome（profile 不是 ${place.profile}）：什么都不动`);
    }
  }
  return onPort;
}

// Headless, to be photographed, and nothing else: no first run, no background traffic of its own (updates, sync, components).
const CHROME_FLAGS = ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "--disable-default-apps"];

/**
 * Starts the daemon, under the sandbox, and the headless Chrome that photographs the web UI
 * (each unless it is up already). Says what is up, and whose it is.
 */
export async function start(place, found) {
  if (!existsSync(join(place.home, "config.json"))) throw new Error("隔离实例还没有建：先运行 init");
  if (!existsSync(place.sandbox)) throw new Error(`${place.sandbox} 不在：先运行 init`);
  const named = Object.values(pluginsOf(place));
  if (!named.length || named.some((plugin) => !plugin.path || !existsSync(plugin.path))) {
    throw new Error("config.json 还没有指到各个插件的目录（或者目录不在了）：先运行 use");
  }
  // Before anything is started: a plugin that would reach past the fake HOME is loaded the moment the daemon is.
  const missing = missingFake(place);
  if (missing) throw new Error(missing);
  mkdirSync(place.fakeHome, { recursive: true });
  mkdirSync(place.tmp, { recursive: true });

  if (ownDaemon(place)) {
    console.log(`守护进程：已经在 ${place.port} 端口上（${listeners(place.port).join(" ")}）`);
  } else {
    const said = execFileSync("sandbox-exec", ["-f", place.sandbox, found.paseo, ...paseoArgs(place, ["start"])], {
      encoding: "utf8",
      env: isolatedEnv(place, found),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const supervisor = /Started: PID (\d+)/.exec(said)?.[1] ?? null;
    const up = await until(() => (existsSync(join(place.home, "server-id")) ? ownDaemon(place) : null), { what: `守护进程没有在 ${place.port} 端口上出现` });
    if (!descendsFrom(up.onPort[0], supervisor)) {
      throw new Error(`端口 ${place.port} 上的进程不是这次启动的（supervisor ${supervisor}）：什么都不动`);
    }
    console.log(`守护进程：${place.port} 端口（${up.onPort.join(" ")}，supervisor ${supervisor}），HOME=${place.fakeHome}，沙盒 ${place.sandbox}`);
  }
  await until(() => daemonChildren(place).length, { seconds: 10, what: "没有插件的进程带着隔离的 HOME 在跑" }).catch((error) => console.log(`（${error.message}）`));
  console.log("插件：");
  for (const line of paseo(place, found, ["plugin", "ls"]).split("\n")) console.log(`  ${line.slice(0, 110)}`);

  const up = ownChrome(place);
  if (up.length) {
    console.log(`无头 Chrome：已经在 ${place.debugPort} 端口上（${up.join(" ")}）`);
    return;
  }
  const chrome = spawn(found.chrome, [...CHROME_FLAGS, `--remote-debugging-port=${place.debugPort}`, `--user-data-dir=${place.profile}`, "about:blank"], { stdio: "ignore" });
  chrome.unref();
  writeFileSync(place.chromePid, `${chrome.pid}\n`);
  await until(() => listeners(place.debugPort).length, { seconds: 15, what: `无头 Chrome 没有在 ${place.debugPort} 端口上出现` });
  console.log(`无头 Chrome：${place.debugPort} 端口（pid ${chrome.pid}，profile ${place.profile}）`);
}

/** Reloads one plugin in the isolated instance, after its code changed, and waits until it reports ready again. */
export async function reload(place, found, id) {
  if (!listeners(place.port).length) throw new Error("隔离实例没有在跑：先运行 start");
  if (!(id in pluginsOf(place))) throw new Error(`config.json 里没有插件 ${id}`);
  const ready = () => paseo(place, found, ["plugin", "logs", id], { stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter((line) => line.includes("Plugin ready")).length;
  const before = ready();
  paseo(place, found, ["plugin", "reload", id]);
  await until(() => ready() > before, { seconds: 30, what: `插件 ${id} reload 之后没有再报 ready` });
  console.log(`已 reload：${id}（Plugin ready ${before} → ${ready()}）`);
}

/** Stops the headless Chrome, only when it is the one this instance started. */
export async function stopChrome(place) {
  if (!existsSync(place.chromePid)) return "无头 Chrome：没有 pid 文件，当作没起过";
  const pid = readFileSync(place.chromePid, "utf8").trim();
  if (!alive(pid)) return `无头 Chrome：${pid} 已经不在了`;
  const command = commandOf(pid);
  if (!command.includes(`--remote-debugging-port=${place.debugPort}`) || !command.includes(`--user-data-dir=${place.profile}`)) {
    throw new Error(`${pid} 不是这个实例的无头 Chrome（${command.slice(0, 80)}）：不动它`);
  }
  ownChrome(place);
  process.kill(Number(pid));
  if (!(await gone(pid))) throw new Error(`Chrome ${pid} 没有停下：不往下走`);
  if (listeners(place.debugPort).length) throw new Error(`${place.debugPort} 端口上还有东西在听：不往下走`);
  return `已停：无头 Chrome ${pid}`;
}

/**
 * Stops the daemon and the headless Chrome, and nothing else: each is checked to be this
 * instance's own before it is touched. The directory stays, with the home and the fake data.
 */
export async function stop(place, found) {
  if (ownDaemon(place)) {
    paseo(place, found, ["daemon", "stop"]);
    await until(() => listeners(place.port).length === 0, { what: `守护进程没有放开 ${place.port} 端口` });
    console.log(`已停：${place.port} 端口上没有东西在听了`);
  } else {
    console.log(`守护进程：${place.port} 端口上本来就没有东西`);
  }
  // What else the instance started runs with the fake HOME. Only a process that does, and that
  // is Paseo's or a git of this instance, is looked at: the shell this runs in never has that HOME.
  for (const pid of withFakeHome(place)) {
    const command = commandOf(pid);
    if (!/Paseo|\bgit\b/.test(command)) continue;
    if (!(await gone(pid))) {
      console.log(`实例的进程 ${pid} 比守护进程活得久：停下它（${command.slice(0, 80)}）`);
      process.kill(Number(pid));
      if (!(await gone(pid))) throw new Error(`${pid} 没有停下：不往下走`);
    }
  }
  console.log(await stopChrome(place));
}

/** Stops everything and removes the instance's directory — only when nothing of it is left running. */
export async function teardown(place, found) {
  await stop(place, found);
  const left = withFakeHome(place);
  if (left.length) throw new Error(`还有进程带着这个实例的 HOME 在跑（pid ${left.join(" ")}）：目录先不删`);
  if (listeners(place.port).length || listeners(place.debugPort).length) throw new Error(`${place.port} 或 ${place.debugPort} 端口上还有东西在听：目录先不删`);
  if (existsSync(place.dir)) rmSync(place.dir, { recursive: true });
  console.log(`已删除：${place.dir}`);
}

/**
 * What is up: the daemon, Chrome, and where each plugin is loaded from. Only looked at, so what is
 * someone else's on a port is said in `notes` — the commands that touch anything refuse instead.
 * `listening` answers which processes listen on a port.
 */
export function status(place, { listening = listeners } = {}) {
  const notes = [];
  const looked = (port, own) => {
    try {
      return own(place, listening);
    } catch (error) {
      notes.push(error.message);
      return null;
    }
  };
  const daemon = looked(place.port, ownDaemon);
  const chrome = looked(place.debugPort, ownChrome);
  return {
    dir: place.dir,
    daemon: daemon ? daemon.onPort : [],
    chrome: chrome ?? [],
    ...(notes.length ? { notes } : {}),
    plugins: Object.entries(pluginsOf(place)).map(([id, plugin]) => ({ id, path: plugin.path, exists: existsSync(plugin.path ?? "") })),
  };
}
