// The tours: what there is to walk. A tour is a file in tours/ that exports one object; adding
// the file adds the tour. It says which plugin, where in the host it shows, what fake data it
// needs, and its views — each a name and the page code that gets there from a fresh page.
//
// Steps find things by what the host says they are: an accessible name, a test id. Never by a
// style, and never by where something is on the screen: the styles are what a change alters.
//
// `ready` is what a plugin says once its data is drawn — the source of a regular expression. Not
// a static title: a title is there before anything has loaded, and the still would be of that.

import { readdirSync } from "node:fs";

const here = new URL("./tours/", import.meta.url);

/** Every tour, by the name of its file. */
export async function loadTours(names = []) {
  const files = readdirSync(here).filter((file) => file.endsWith(".mjs")).sort();
  const tours = {};
  for (const file of files) {
    const tour = (await import(new URL(file, here))).default;
    const problems = checkTour(tour, file.replace(/\.mjs$/, ""));
    if (problems.length) throw new Error(`导览 ${file} 写得不对：${problems.join("；")}`);
    tours[tour.id] = tour;
  }
  for (const name of names) if (!tours[name]) throw new Error(`没有导览 ${name}（有：${Object.keys(tours).join("、")}）`);
  return names.length ? names.map((name) => tours[name]) : Object.values(tours);
}

/** What is wrong with a tour's shape, or nothing. */
export function checkTour(tour, file) {
  const problems = [];
  if (tour?.id !== file) problems.push(`id 应该是 ${file}`);
  if (tour?.kind !== "panel" && tour?.kind !== "screen") problems.push("kind 只能是 panel 或 screen");
  // The source of a regular expression: it is put between two slashes in the page's code, where
  // what String(/…/) gives — slashes and all — turns the rest of the line into a comment.
  if (typeof tour?.ready !== "string" || !tour.ready) problems.push("要有 ready：画出来之后它说的一句话（正则的 source）");
  else if (/^\/.*\/$/.test(tour.ready)) problems.push(`ready 写正则的 source（/…/.source），不带两头的斜杠（现在是 ${tour.ready.slice(0, 40)}）`);
  else {
    try {
      new RegExp(tour.ready);
    } catch {
      problems.push(`ready 不是一段合法的正则 source：${tour.ready}`);
    }
  }
  if (tour?.kind === "panel" && !tour.workspace) problems.push("panel 要有 workspace：它所在工作区的文件夹");
  if (tour?.kind === "screen" && !tour.entry) problems.push("screen 要有 entry：侧栏里入口的名字");
  if (!Array.isArray(tour?.views) || !tour.views.length) problems.push("至少要有一个 view");
  const names = new Set();
  for (const view of tour?.views ?? []) {
    if (!/^[\w.-]+$/.test(view.name ?? "")) problems.push(`view 的名字只能是字母、数字、-、_、.（${view.name}）`);
    if (names.has(view.name)) problems.push(`view 的名字重复：${view.name}`);
    names.add(view.name);
    if (typeof view.run !== "string") problems.push(`view ${view.name} 要有 run：一段页面代码`);
  }
  if (tour?.sizes && !tour.sizes.every((size) => Array.isArray(size) && size.length === 2 && size.every(Number.isInteger))) problems.push("sizes 是 [[宽, 高], …]");
  if (tour?.themes && !tour.themes.every((theme) => theme === "light" || theme === "dark")) problems.push("themes 只能有 light 和 dark");
  return [...new Set(problems)];
}
