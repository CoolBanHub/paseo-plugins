import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { connect } from "./driver.mjs";
import { HOST, OVERLAYS, PANEL, SETTINGS, SURFACE, settingsUrl, uiUrl, workspaceUrl } from "./host.mjs";
import { pluginId } from "./instance.mjs";
import { collectInPage, findings, summarize } from "./scan.mjs";

// Takes the stills of a tour: every view, at every size, in every theme, each on a fresh page.
// With every still goes what the page said, and what the scan found wrong with it.

/** The sizes and themes every tour is taken in unless it names its own, in css px. */
export const DEFAULT_SIZES = [[1280, 860], [400, 860]];
export const DEFAULT_THEMES = ["light", "dark"];

/** The settings page a view starts from: its own, the tour's, or none — then where it starts is said by the tour's kind. */
export const screenOf = (tour, view = {}) => view.screen ?? tour.screen ?? null;

/** The plugin's own part of the page, and whatever is open on top of it: the panel in front, its screen, or one of its settings pages. */
export const scopeOf = (tour, view = {}) => `${screenOf(tour, view) ? SETTINGS : tour.kind === "panel" ? PANEL : SURFACE}, ${OVERLAYS}`;

/**
 * The first step of every view: a screen is opened the way a person would (the host lands on its
 * home first) and a settings page is already there, opened by its address; a panel is shown in its
 * workspace. Each is waited for until it says it is drawn.
 */
export const startOf = (tour, plugin, view = {}) => {
  if (screenOf(tour, view)) return "await openSettings();";
  return tour.kind === "screen" ? "await openScreen();" : `await openPanel(${JSON.stringify(plugin)}, ${JSON.stringify(tour.ready)});`;
};

/** What a view says once it is drawn: its own sentence, or the tour's. */
export const readyOf = (tour, view = {}) => view.ready ?? tour.ready;

/** What every step of a view is run with over the page: the plugin, and what it says once drawn. */
export const headOf = (tour, plugin, view = {}) => ({ plugin, entry: tour.entry ?? plugin, ready: readyOf(tour, view) });

/** The page a view starts from: its own settings page when it names one; else the tour's — a screen's address, or the workspace a panel is shown in. */
export const addressOf = (tour, { place, workspaces = {}, ui }, plugin, view = {}) => {
  const screen = screenOf(tour, view);
  if (screen) return settingsUrl(place, plugin, screen);
  return tour.kind === "screen" ? ui.screenUrl : workspaceUrl(place, workspaces[tour.workspace]);
};

/** The step that makes a workspace for a project folder, the way a person would. */
export const addProjectStep = (folder) => `await sleep(2500); await dismissOnboarding(); return addProject(${JSON.stringify(folder)});`;

/** The file a still is written to, under the tour's directory, without ".png". */
export const stillOf = (view, theme, width) => `${view}-${theme}-${width}`;

/**
 * Walks a tour. Each view starts from a fresh page at the workspace or the screen; what the view's
 * `run` leaves on the page is photographed and read. A step that fails is written down with its
 * error, and the walk goes on: one bad step does not hide the others.
 */
export async function shoot(tour, { place, root, out, tag, workspaces = {}, sizes, themes, views, scan = {} }) {
  const plugin = tour.pluginId ?? pluginId(join(root, tour.id));
  if (!plugin) throw new Error(`${tour.id} 里没有插件的 id`);
  const directory = join(out, tag, tour.id);
  mkdirSync(directory, { recursive: true });
  const ui = await connect({ ...headOf(tour, plugin), shots: directory, home: place.home, port: place.debugPort, ui: uiUrl(place) });
  const page = `${HOST} ${tour.page ?? ""}`;
  const rows = [];
  for (const [width, height] of sizes ?? tour.sizes ?? DEFAULT_SIZES) {
    for (const theme of themes ?? tour.themes ?? DEFAULT_THEMES) {
      for (const view of views ?? tour.views) {
        await ui.viewport(width, height);
        await ui.dark(theme === "dark");
        await ui.navigate(addressOf(tour, { place, workspaces, ui }, plugin, view));
        const still = stillOf(view.name, theme, width);
        const row = { tour: tour.id, plugin, view: view.name, title: view.title ?? view.name, theme, width, height, still: `${tour.id}/${still}.png`, text: `${tour.id}/${still}.txt` };
        try {
          await ui.act(`${page} ${startOf(tour, plugin, view)} ${view.run}`, { ready: readyOf(tour, view) });
          await ui.sleep(300);
          await ui.shot(still);
          const read = await ui.act(`return (${collectInPage.toString()})(${JSON.stringify(scopeOf(tour, view))}, ${JSON.stringify(OVERLAYS)});`);
          if (!read.roots) throw new Error("页面上没有找到插件自己的那一块（面板、页面或设置页）：这一张不算");
          writeFileSync(join(directory, `${still}.txt`), `${read.said}\n`);
          row.findings = findings(read, scan);
          row.notices = read.notices;
        } catch (error) {
          row.error = String(error.message ?? error).slice(0, 800);
        }
        rows.push(row);
        const what = row.error ? row.error.split("\n")[0].slice(0, 160) : summarize(row.findings);
        console.log(`${row.error ? "✗" : row.findings.length ? "!" : "✓"} ${[row.tour, row.view, row.theme].join("/")} ${width}×${height}  ${what}`);
      }
    }
  }
  await ui.close();
  return rows;
}

/** Makes the workspace a panel tour opens in, the way a person would, when the instance has none for its folder yet. */
export async function ensureWorkspace(place, folder, known) {
  if (known[folder]) return known;
  const ui = await connect({ plugin: "paseo", entry: "Paseo", ready: ".", shots: place.tmp, home: place.home, port: place.debugPort, ui: uiUrl(place) });
  await ui.viewport(1280, 860);
  await ui.dark(false);
  await ui.navigate(uiUrl(place));
  const id = await ui.act(`${HOST} ${addProjectStep(join(place.fakeHome, "Projects", folder))}`);
  await ui.close();
  return { ...known, [folder]: id };
}
