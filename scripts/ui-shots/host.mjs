import { readFileSync } from "node:fs";
import { join } from "node:path";

// How the tool finds its way around the Paseo host (measured on 0.21.1): the page code every
// tour's steps run with, and the addresses of a workspace, of a plugin's screen and of one of
// its settings pages.
//
// What is used to find things is what the host itself says — a test id, an accessible name —
// never a style, and never where something is on the screen.

/** The plugin's panel as the host shows it (the one that is in front), its screen, and a dialog or the sheet it becomes on a phone. */
export const PANEL = '[data-testid="plugin-panel-safe-area"]';
export const SURFACE = '[data-testid="plugin-surface-body"]';
/**
 * The plugin's part of one of its settings pages. It carries no test id of its own — and a plugin
 * with a single page gets no strip of tabs to tell it by — so `openSettings` (driver.mjs) finds it
 * and marks it with this, the moment it is drawn.
 */
export const SETTINGS_MARK = "settings";
export const SETTINGS = `[data-ui-shots-root="${SETTINGS_MARK}"]`;
export const OVERLAYS = '[role="dialog"],[role="slider"]';

/** The home's server id: the web UI's addresses are named by it. */
export const serverId = (place) => readFileSync(join(place.home, "server-id"), "utf8").trim();
export const uiUrl = (place) => `http://127.0.0.1:${place.port}/`;
export const workspaceUrl = (place, workspace) => `${uiUrl(place)}h/${serverId(place)}/workspace/${workspace}`;
/** One of a plugin's settings pages, by the id it was registered with (`addSettingsScreen`). */
export const settingsUrl = (place, plugin, screen) => `${uiUrl(place)}settings/hosts/${serverId(place)}/plugins/${plugin}/${screen}`;

/** Added to the driver's own helpers; names here repeat none of theirs. */
export const HOST = `
  // Onboarding of a fresh profile (measured on 0.21.1): whether to set things up, then whether a plugin may run, then whatever it asks next.
  const dismissOnboarding = async () => {
    for (const text of ['跳过设置', '允许', '允许', '继续']) {
      const b = [...document.querySelectorAll('[role="dialog"] button,[role="dialog"] [role="button"]')].find((e) => (e.innerText || '').trim() === text);
      if (b) { b.click(); await sleep(1800); }
    }
  };
  // A workspace page settled: its tabs are there, onboarding is out of the way, so is the callout about worktree setup.
  const settleHost = async () => {
    await waitFor(() => Boolean(document.querySelector('[data-testid="workspace-tabs-row"]')), 15000);
    await sleep(1500);
    await dismissOnboarding();
    const callout = document.querySelector('[data-testid^="worktree-setup-callout"][data-testid$="-dismiss"]');
    if (callout) { callout.click(); await sleep(600); }
  };
  // The tab of a plugin's panel. Its test id is …_workspace_<len>_<plugin id>_<len>_<panel id>.
  const tabOf = (pluginId, panelId = pluginId) => [...document.querySelectorAll('[data-testid^="workspace-tab-plugin_workspace_"]')].find((t) => t.getAttribute('data-testid').endsWith('_' + pluginId.length + '_' + pluginId + '_' + panelId.length + '_' + panelId)) ?? null;
  // The plugin's panel that is in front.
  const panel = () => [...document.querySelectorAll(${JSON.stringify(PANEL)})].find((box) => box.getBoundingClientRect().width > 0) ?? null;
  // The part of the page that is the plugin's: the panel in front, or its screen.
  const scope = () => panel() ?? document.querySelector(${JSON.stringify(SURFACE)}) ?? document.body;
  // Shows the panel — adding its tab first when the workspace has none (Paseo 0.21.1 lists a plugin's tab only in the menu of its new-tab button, which a phone-width window does not draw) — and waits until ready, the source of a regular expression, is in what it says.
  const openPanel = async (pluginId, ready, panelId = pluginId) => {
    await settleHost();
    const drawn = () => { const box = panel(); return Boolean(box && new RegExp(ready).test(box.innerText || '')); };
    if (!drawn()) {
      let tab = tabOf(pluginId, panelId);
      if (!tab) {
        document.querySelector('[data-testid="workspace-new-tab-button"]')?.click();
        await sleep(900);
        document.querySelector('[data-testid="workspace-new-tab-menu-plugin:' + pluginId + ':' + panelId + '"]')?.click();
        await sleep(1800);
        tab = tabOf(pluginId, panelId);
        if (!tab) throw new Error('no tab of ' + pluginId + ' came of the new-tab menu (none on a phone-width window: add it at a desktop width first); window ' + innerWidth + 'x' + innerHeight);
      }
      tab.click();
      await sleep(1500);
    }
    const ok = await waitFor(drawn, 15000);
    if (!ok) throw new Error('the panel ' + pluginId + ' did not draw; page: ' + (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300));
    await sleep(1200);
    return null;
  };
  // Presses a control by its accessible name where it can be clicked: in what the plugin shows, in an open dialog or sheet, and only then anywhere.
  const within = () => [...document.querySelectorAll(${JSON.stringify(OVERLAYS)})].concat([scope()]);
  const find = (name) => { for (const root of within()) { const el = root && [...root.querySelectorAll('[role="button"],button,[role="checkbox"],[role="switch"],[role="radio"],[role="menuitem"],[role="tab"],[role="option"]')].find((e) => label(e) === name); if (el) return el; } return null; };
  const press = async (name, wait = 900) => {
    const el = find(name);
    if (!el) throw new Error('no control ' + name + '; have ' + within().flatMap((root) => root ? [...root.querySelectorAll('[role="button"],button')].map(label) : []).filter((t) => t && t.length < 40).slice(0, 150).join(' | '));
    el.click();
    await sleep(wait);
  };
  // Presses the first of several names a control has had, for steps that run on two builds.
  const pressAny = async (names, wait = 900) => { for (const name of names) { if (find(name)) return press(name, wait); } throw new Error('no control ' + names.join(' / ')); };
  // The box the host draws a dialog in: a dialog or, on a phone, the sheet it becomes (role "slider").
  const boxOf = () => [...document.querySelectorAll(${JSON.stringify(OVERLAYS)})].find((box) => box.getBoundingClientRect().width > 0) ?? null;
  // What the open dialog says, as one line.
  const saidInDialog = () => (boxOf()?.innerText || '').replace(/\\s+/g, ' ').trim();
  // Adds a project folder and makes a workspace for it, the way a person would on Paseo 0.21.1; says the workspace's id.
  const addProject = async (folder) => {
    document.querySelector('[data-testid="sidebar-add-project"]')?.click();
    await sleep(1500);
    await type('Search folders or enter a path', folder);
    await sleep(1200);
    await click('Open project', 2500);
    if (!location.pathname.includes('/workspace/')) { if (has('创建')) await click('创建', 4000); }
    await sleep(2500);
    const id = /\\/workspace\\/(wks_[0-9a-f]+)/.exec(location.href)?.[1];
    if (!id) throw new Error('no workspace came of it: ' + location.href);
    return id;
  };
`;
