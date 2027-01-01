// Minimal DevTools-protocol driver for an isolated Paseo daemon's web UI: Node 22's built-in
// WebSocket and fetch, nothing else. The one page of the instance's headless Chrome is driven:
// `connect` finds it, and what it returns evaluates page code, navigates and photographs.
//
//   import { connect } from "./driver.mjs";
//   const ui = await connect({ plugin: "lark-bot", entry: "飞书机器人", ready: "会话绑定", shots, home, port, ui });
//   await ui.viewport(1280, 860);
//   await ui.navigate(ui.screenUrl);
//   await ui.act(`await openScreen(); ...page code...`);
//   await ui.shot("name");
//
// The isolated home needs `features.webUi.enabled: true` in its config.json, or
// the daemon answers 404 for every page (the desktop app serves the UI itself).
//
// Measured, and kept in mind here: a headless tab counts as hidden whenever the window behind it
// is covered or the display sleeps, and a hidden page runs its timers once a second; taking a
// still clears the hover of a headless page; an evaluation sent while the page navigates never
// answers. Never drive the same page from two scripts at once.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SETTINGS_MARK } from "./host.mjs";

export const DEFAULT_DEBUG_PORT = 9333;

// What a tour's step can use in the page, besides the driver's own helpers it names (host.mjs).
const pageHelpers = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const label = (e) => (e.getAttribute('aria-label') || e.innerText || '').trim();
  const controls = () => [...new Set(document.querySelectorAll('[role="button"],button,[role="checkbox"],[role="switch"],[role="radio"]'))];
  const button = (text) => controls().find((e) => label(e) === text);
  const hasText = (text) => controls().find((e) => label(e).includes(text));
  const controlLabels = () => controls().map(label).filter(Boolean);
  // Press a control by its accessible name, waiting for the page to settle.
  const click = async (text, wait = 500) => {
    const el = button(text);
    if (!el) throw new Error('no control ' + text + '; have ' + controlLabels().filter(Boolean).slice(-80).join(' | '));
    el.click();
    await sleep(wait);
  };
  // Whether a control with this exact name is on the page.
  const has = (text) => Boolean(button(text));
  // Type into the input whose accessible name is "name" (the kit's fields carry their label).
  const typeLabel = async (name, text) => {
    const field = [...document.querySelectorAll('input,textarea')].find((e) => e.getAttribute('aria-label') === name);
    if (!field) throw new Error('no input named ' + name + '; have ' + [...document.querySelectorAll('input,textarea')].map((e) => e.getAttribute('aria-label') ?? ('placeholder:' + e.placeholder)).join(' | '));
    set(field, text);
  };
  const type = async (placeholder, text) => {
    const field = [...document.querySelectorAll('input,textarea')].find((e) => e.placeholder === placeholder);
    if (!field) throw new Error('no input with placeholder ' + placeholder);
    set(field, text);
  };
  // Type into a react-native-web input: go through the native setter so React sees a change.
  const set = async (field, text) => {
    Object.getOwnPropertyDescriptor(field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(250);
  };
  const waitFor = async (predicate, ms = 9000) => { for (let i = 0; i < ms / 200 && !predicate(); i += 1) await sleep(200); await sleep(350); return predicate(); };
  // The first line of the page's text that matches.
  const line = (pattern) => ((document.body.innerText || '').match(pattern) || [null])[0];
  // The largest scrollable on the page.
  const scroller = () => [...document.querySelectorAll('div')].filter((d) => /auto|scroll/.test(getComputedStyle(d).overflowY)).sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
  const scrollBy = async (delta) => { const s = scroller(); if (!s) return null; s.scrollTop += delta; await sleep(400); return { top: s.scrollTop, max: s.scrollHeight - s.clientHeight }; };
`;

/**
 * Page code that opens a plugin's screen the way a person would. The host lands on its home after
 * a fresh open and sometimes swaps the plugin's address for it a moment after the screen was
 * already there, so the screen is looked for again until it stays: `await openScreen()`.
 *
 * `ready` is a regex source the screen's own text matches once it has drawn.
 */
const openScreenCode = ({ plugin, entry, ready }) => `
  const openScreen = async () => {
    let settled = null;
    for (let attempt = 0; attempt < 4 && !settled; attempt += 1) {
      await sleep(attempt ? 1500 : 2000);
      // A fresh profile is asked to set up first, then whether the plugin may run.
      for (const text of ['跳过设置', '允许']) {
        const b = [...document.querySelectorAll('[role="dialog"] button,[role="dialog"] [role="button"]')].find((e) => (e.innerText || '').trim() === text);
        if (b) { b.click(); await sleep(2000); }
      }
      const ready = () => location.pathname.includes('/plugin/${plugin}/') && /${ready}/.test(document.body.innerText || '');
      if (!location.pathname.includes('/plugin/${plugin}/')) {
        // Never while already on it: the host stacks a second copy of the screen.
        controls().find((e) => label(e) === ${JSON.stringify(entry)})?.click();
      }
      await waitFor(ready, 9000);
      await sleep(1200);
      if (ready()) settled = location.pathname;
    }
    if (!settled) throw new Error('the plugin screen did not open; at ' + location.pathname);
    return { url: settled };
  };
`;

/**
 * Page code that waits for one of a plugin's settings pages until it has drawn, and marks the
 * plugin's part of it. The page is opened by its address (`settingsUrl`), so there is nothing to
 * click; the host is only given time — a fresh profile is asked first whether to set things up,
 * and whether the plugin may run — and asked again when that was not enough.
 *
 * `ready` is a regex source the plugin's own part of the page matches once it has drawn.
 */
const openSettingsCode = ({ plugin, ready }) => `
  const openSettings = async () => {
    // This plugin's settings page, by its address: /settings/hosts/<server>/plugins/<plugin>/<page> up to 0.21.1, which
    // 0.23.2 turns into /plugins/hosts/<server>/<plugin>/<page> on the way there.
    const here = () => new RegExp('/(?:settings/hosts/[^/]+/plugins|plugins/hosts/[^/]+)/${plugin}/').test(location.pathname);
    const said = /${ready}/;
    // The plugin's part of a settings page (measured on 0.21.1 and on 0.23.2, at 1280 and at 400): the block that holds the row of the
    // page's own title and what the plugin draws under it. The button "关于 <title>" sits in a small wrapper inside that row
    // (on 0.23.2 in a wrapper of its own beside the title), so it is found by its shape, not by what it says: up from the button,
    // the first of its rows that something follows — the row itself, should the button sit in it directly, or the one above
    // it — and the parent of that row is the page. What the page says only tells whether it has drawn: the strip of tabs and
    // the host's own details sit round the page, and may say the same.
    // Only a button under the plugin's own name counts: the ancestors of that name, five up and no further, are the plugin's
    // column (it is the fourth; the settings sidebar first appears ten up), and a "关于 …" anywhere else on the page is
    // about something else.
    const settingsPage = () => {
      const name = document.querySelector('[data-testid="plugin-page-name"]');
      if (!name) return null;
      const column = [];
      for (let above = name.parentElement, levels = 0; above && levels < 5; above = above.parentElement, levels += 1) column.push(above);
      for (const about of document.querySelectorAll('[aria-label^="关于 "]')) {
        if (!column.some((above) => above.contains(about))) continue;
        // How far up the row of the title is. The button sits in a wrapper inside that row (0.21.1), or, on 0.23.2, in a
        // wrapper of its own with the title beside it, inside the title row: one level more. No further than that, or with
        // nothing drawn yet the climb leaves the page for the host's own blocks, which sit above it and may say what a drawn
        // page says.
        const rows = about.parentElement && about.parentElement.previousElementSibling ? 3 : 2;
        for (let row = about.parentElement, levels = 0; row && levels < rows; row = row.parentElement, levels += 1) {
          if (!row.nextElementSibling) continue;
          const page = row.parentElement;
          return said.test(page.innerText || '') ? page : null;
        }
      }
      return null;
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(attempt ? 1500 : 2000);
      // A fresh profile is asked to set up first, then whether the plugin may run.
      for (const text of ['跳过设置', '允许']) {
        const b = [...document.querySelectorAll('[role="dialog"] button,[role="dialog"] [role="button"]')].find((e) => (e.innerText || '').trim() === text);
        if (b) { b.click(); await sleep(2000); }
      }
      const drawn = () => here() && Boolean(settingsPage());
      await waitFor(drawn, 9000);
      await sleep(1200);
      if (drawn()) {
        settingsPage().setAttribute('data-ui-shots-root', ${JSON.stringify(SETTINGS_MARK)});
        return { url: location.pathname };
      }
    }
    throw new Error('the settings page of ${plugin} did not draw; at ' + location.pathname + '; it says: ' + (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300));
  };
`;

/**
 * The whole of what the page is asked to run for one step: the helpers, then the step's own code,
 * as one async function. A tour is page code in a string, so a slip in it shows in no test of the
 * tour's shape — the unit tests compile this for every step of every tour instead.
 */
export const pageCode = ({ plugin, entry, ready }, body) => `(async () => {\n${pageHelpers}\n${openScreenCode({ plugin, entry, ready })}\n${openSettingsCode({ plugin, ready })}\n${body}\n})()`;

/**
 * `shots` is the absolute directory screenshots go to; `port` is the instance's debugging port, `ui`
 * its web UI and `home` its Paseo home (the screen's address is named by the home's server id).
 */
export async function connect({ plugin, entry, ready, shots, port = DEFAULT_DEBUG_PORT, ui, home }) {
  if (!shots) throw new Error("connect needs the absolute path of the shots directory");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((candidate) => candidate.type === "page");
  if (!page) throw new Error("no page target; is Chrome running with --remote-debugging-port?");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let nextId = 0;
  const waiting = new Map();
  const eventWaiters = new Set();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    for (const listener of [...eventWaiters]) listener(message);
    const settle = waiting.get(message.id);
    if (!settle) return;
    waiting.delete(message.id);
    settle(message);
  };
  // An evaluation sent while the page navigates never answers: give up instead of hanging.
  const send = (method, params = {}, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    // An answer without a result is the protocol's own refusal (a page that navigated meanwhile, mostly).
    if (!reply.result) throw new Error(`the page did not answer: ${JSON.stringify(reply.error ?? reply).slice(0, 300)}`);
    if (reply.result.exceptionDetails) {
      // What the page said first, then where in the page code it went wrong.
      const { exception, text, lineNumber, columnNumber } = reply.result.exceptionDetails;
      throw new Error(`${(exception?.description ?? text).split("\n")[0]} (page code, line ${lineNumber}:${columnNumber})`);
    }
    return reply.result.result.value;
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // A headless tab counts as hidden whenever the window behind it is covered or
  // the display sleeps, and a hidden page runs its timers once a second: every
  // wait in the page below then takes five times as long. Simulating a focused
  // page is what makes it visible again (bringing it to front does not), so it
  // is asked for on every connection, and again after each navigation.
  const visible = async () => {
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const reply = await send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true });
    const state = reply.result.result.value;
    if (state !== "visible") throw new Error(`the page counts as ${state}; its timers would be throttled`);
  };
  await visible();
  let size = [1280, 860];
  return {
    send,
    sleep,
    evaluate,
    ui,
    /** Asks again for a visible page, worth repeating after another tab was opened. */
    visible,
    /** The plugin's own screen; opening it by URL needs no sidebar click. */
    screenUrl: `${ui}h/${readFileSync(`${home}/server-id`, "utf8").trim()}/plugin/${plugin}/surface/${plugin}`,
    async viewport(width, height) {
      size = [width, height];
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
    },
    // Plain capture of the viewport: capturing beyond it resizes the layout for a moment.
    async shot(name) {
      const reply = await send("Page.captureScreenshot", { format: "png" });
      const file = join(shots.replace(/\/+$/, ""), `${name}.png`);
      writeFileSync(file, Buffer.from(reply.result.data, "base64"));
      return file;
    },
    // Everything the page does goes through these, so each scenario reads as a list of user actions.
    // What a view says of its own (`ready`, mostly: another settings page says something else once drawn) comes over the connection's.
    act: (body, ofView = {}) => evaluate(pageCode({ plugin, entry, ready, ...ofView }, body)),
    // Waits for the new document: an evaluation sent during the navigation is lost.
    async navigate(url = ui) {
      await send("Page.enable");
      const loaded = new Promise((resolve) => {
        const listener = (message) => {
          if (message.method !== "Page.loadEventFired") return;
          eventWaiters.delete(listener);
          resolve();
        };
        eventWaiters.add(listener);
      });
      await send("Page.navigate", { url });
      await Promise.race([loaded, sleep(20_000)]);
      await visible();
    },
    async dark(on) {
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: on ? "dark" : "light" }] });
    },
    // A real pointer move, so hover feedback is drawn before a capture.
    async hover(x, y) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    },
    async close() {
      socket.close();
    },
  };
}
