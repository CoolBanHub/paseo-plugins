import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsxTree } from "./jsx-tree.mjs";

// Rules for the UI of plugins that have taken the kit (client/kit/ exists).
// They read the source as text: a color written out, a font size written out,
// a text character standing in for an icon, an import from the deprecated
// host entry, or state passed in a prop the host never reads each undo the
// kit's "one look per thing" from the inside.
//
// One rule reads further than a line: in a group of buttons — directly in a
// row, in a DialogFooter, or in an action prop — there is at most one
// `primary`, and the buttons that have a size by name all have the same one.
//
// To let one line through, end it with a comment that says why:
//   backgroundColor: "#fff" // ui-rules-allow: the QR code needs a white field

const target = "client/kit";
const allowMarker = "ui-rules-allow";

/** Characters that stand for an icon when they appear alone or lead a label. */
const GLYPHS = "‹›〈〉▸▴▾▿⌄⌃＋✓✔✕✖✗×←→↑↓⋯⋮";
const glyphOnly = new RegExp(`^[${GLYPHS}]$`);
const glyphLead = new RegExp(`^[${GLYPHS}]\\s`);
const COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGBA = /rgba?\(\s*\d/;
const FONT_SIZE = /\bfontSize\s*:\s*\d+(?:\.\d+)?/g;
const JSX_TEXT = />([^<>]*)</g;
const DEPRECATED = "@getpaseo/plugin/client/react-native";
/** As a JSX attribute or an object key; the host's react-native-web reads `aria-*` instead. */
const A11Y_STATE = /\baccessibilityState\s*[=:]\s*\{/g;
const word = /[\p{L}\p{N}_]/u;

const keepLines = (text) => text.replace(/[^\n]/g, " ");
const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/**
 * Blanks out comments and string literals, keeping every line break, and
 * returns them alongside: `code` is what is left to read, `literals` is what
 * was taken out.
 */
export function mask(source) {
  let code = "";
  /** @type {{ value: string, line: number, comment: boolean }[]} */
  const literals = [];
  let line = 1;
  let index = 0;
  let last = "";
  const take = (text, comment) => {
    literals.push({ value: text, line, comment });
    code += keepLines(text);
    line += (text.match(/\n/g) || []).length;
    index += text.length;
  };
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    // An apostrophe right after a letter is English text in JSX, not a quote.
    const quote = char === '"' || char === "`" || (char === "'" && !word.test(last));
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      take(source.slice(index, end === -1 ? source.length : end), true);
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      take(source.slice(index, end === -1 ? source.length : end + 2), true);
    } else if (quote) {
      let close = index + 1;
      while (close < source.length && source[close] !== char && !(source[close] === "\n" && char !== "`")) {
        close += source[close] === "\\" ? 2 : 1;
      }
      take(source.slice(index, source[close] === char ? close + 1 : close), false);
    } else {
      code += char;
      if (char === "\n") line += 1;
      else if (char.trim()) last = char;
      index += 1;
    }
  }
  return { code, literals };
}

// ---- buttons side by side -------------------------------------------------------------------------

/** The kit's buttons. `IconButton` is in a group but is never compared: it is sized by a number. */
const BUTTONS = new Set(["Button", "ConfirmButton", "IconButton"]);
const SIZED_BUTTONS = new Set(["Button", "ConfirmButton"]);
/** Props through which a component shows actions beside each other; what they hold is read like children. */
const ACTION_SLOTS = ["actions", "action", "leading"];
/** An element laid out as a row, by what it says of itself. */
const ROW = /flexDirection\s*:\s*["']row["']/;

/**
 * What a prop is set to as a plain string — `name="x"` or `name={"x"}` — and
 * null when it is anything else, which the rule then leaves alone.
 */
const setTo = (props, name) => props.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:"([^"]*)"|'([^']*)')\\s*\\})`))?.slice(1).find((value) => value !== undefined) ?? null;

/** A button's size by name: what `size` says, `md` when it says nothing, and null when it says something that cannot be read. */
const sizeOf = (props) => (/\bsize\s*=/.test(props) ? setTo(props, "size") : "md");

/**
 * The kit's buttons directly among `entries`, fragments flattened: one list
 * for each way a choice among them can come out. What a `list.map` makes
 * counts once, whatever the list holds.
 */
function buttonLists(entries) {
  let lists = [[]];
  for (const entry of entries) {
    const next = [];
    for (const list of lists) {
      const added = (inner) => buttonLists(inner).map((buttons) => [...list, ...buttons]);
      if (entry.kind === "element" && entry.element.name === "") next.push(...added(entry.element.children));
      else if (entry.kind === "element") next.push(BUTTONS.has(entry.element.name) ? [...list, entry.element] : list);
      else if (entry.kind === "choice") for (const branch of entry.branches) next.push(...added(branch));
      // What a `list.map` makes is there once, however long the list is — and all of it is there.
      else if (entry.kind === "each") next.push(...added(entry.within));
      else next.push(list, ...added(entry.within));
    }
    // Choices inside choices multiply; a row of buttons has no use for that many.
    lists = next.slice(0, 64);
  }
  return lists;
}

/**
 * The groups of buttons side by side in a .tsx source, each as
 * `{ line, container, buttons: [{ name, line, tone, size }] }`: directly in an
 * element that says it is a row, in a `DialogFooter`, or in one of the action
 * props. A group has two buttons at least.
 */
export function buttonGroups(source) {
  return groupsIn(jsxTree(source, { slots: ACTION_SLOTS }));
}

/** `buttonGroups` of a tree that was already read. */
function groupsIn(tree) {
  const groups = [];
  for (const element of tree.elements) {
    const places = [];
    if (element.name === "DialogFooter" || ROW.test(element.props)) places.push([element.children]);
    for (const entries of Object.values(element.slots)) places.push([entries]);
    for (const [entries] of places) {
      for (const buttons of buttonLists(entries)) {
        if (buttons.length < 2) continue;
        groups.push({
          line: element.line,
          container: element.name,
          buttons: buttons.map((button) => ({ name: button.name, line: button.line, tone: setTo(button.props, "tone"), size: SIZED_BUTTONS.has(button.name) ? sizeOf(button.props) : null })),
        });
      }
    }
  }
  return groups;
}

/**
 * Where the groups break the rule, as `{ line, rule, detail, also }`. `line` is
 * the button that makes one too many; `also` are the lines of the buttons it is
 * beside, for the comment that lets a group through.
 */
function groupViolations(groups) {
  const found = [];
  for (const group of groups) {
    const primaries = group.buttons.filter((button) => button.name === "Button" && button.tone === "primary");
    if (primaries.length > 1) {
      found.push({
        line: primaries[1].line,
        rule: "button-group-primary",
        detail: `第 ${primaries.map((button) => button.line).join("、")} 行`,
        also: group.buttons.map((button) => button.line),
      });
    }
    // Only sizes that can be read are compared; one that cannot is no one's proof of a difference.
    const sized = group.buttons.filter((button) => button.size !== null);
    if (new Set(sized.map((button) => button.size)).size > 1) {
      const odd = sized.find((button) => button.size !== sized[0].size);
      found.push({
        line: odd.line,
        rule: "button-group-size",
        detail: sized.map((button) => `第 ${button.line} 行 ${button.size}`).join("、"),
        also: group.buttons.map((button) => button.line),
      });
    }
  }
  const seen = new Set();
  return found.filter((problem) => {
    const key = `${problem.line} ${problem.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The rules a source file breaks, as `{ line, rule, detail }` in file order.
 * `tsx` says whether buttons are to be looked for, which takes reading the JSX.
 */
export function uiRuleViolations(source, { tsx = false } = {}) {
  const { code, literals } = mask(source);
  const lines = source.split("\n");
  const found = [];
  const add = (line, rule, detail, also = []) => {
    // A group goes through on a comment at any of its buttons: which of them is one too many is not for the one writing the comment to know.
    if (![line, ...also].some((at) => lines[at - 1]?.includes(allowMarker))) found.push({ line, rule, detail });
  };
  const standsForIcon = (text) => {
    const raw = text.trimStart();
    return glyphOnly.test(raw.trim()) || glyphLead.test(raw);
  };
  for (const { value, line, comment } of literals) {
    if (comment) continue;
    const inner = value.slice(1, -1);
    const text = inner.trim();
    if (value.includes(DEPRECATED)) add(line, "deprecated-import", DEPRECATED);
    if (COLOR.test(text) || RGBA.test(inner)) add(line, "color", text);
    if (standsForIcon(inner)) add(line, "glyph-icon", text);
  }
  for (const match of code.matchAll(FONT_SIZE)) {
    add(lineAt(code, match.index), "font-size", match[0].replace(/\s+/g, " "));
  }
  for (const match of code.matchAll(JSX_TEXT)) {
    if (standsForIcon(match[1])) add(lineAt(code, match.index), "glyph-icon", match[1].trim());
  }
  for (const match of code.matchAll(A11Y_STATE)) {
    add(lineAt(code, match.index), "a11y-state", match[0].replace(/\s+/g, ""));
  }
  if (tsx) {
    const tree = jsxTree(source, { slots: ACTION_SLOTS });
    // A file that did not come out even has nothing in it to hold anyone to. The reader is kept honest by a test, not here.
    if (tree.understood) for (const { line, rule, detail, also } of groupViolations(groupsIn(tree))) add(line, rule, detail, also);
  }
  return found.sort((left, right) => left.line - right.line);
}

/** Every .ts/.tsx under a directory, as paths relative to it. */
function sources(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sources(join(directory, entry.name), path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const RULES = {
  color: (detail) => `写死颜色 "${detail}"：颜色只从调色板取（useKit()）`,
  "font-size": (detail) => `写死字号（${detail}）：字号只从档位取（type.*）`,
  "glyph-icon": (detail) => `用文字字符当图标 "${detail}"：改用宿主图标 Icon`,
  "deprecated-import": (detail) => `从已弃用的 ${detail} 导入：改用 @getpaseo/plugin/client/ui 或 react-native`,
  "a11y-state": (detail) => `写了 ${detail}：宿主不读它，选中、勾选、忙碌改写 aria-checked / aria-pressed / aria-busy`,
  "button-group-primary": (detail) => `同一组按钮里有不止一个主按钮（${detail}）：一组最多一个 primary，其余用 secondary 或 ghost`,
  "button-group-size": (detail) => `同一组按钮大小不一（${detail}）：同组等高，size 要么都写 sm，要么都不写`,
};

/**
 * Checks every plugin that carries the kit and returns their names. A plugin
 * without client/kit/ has not taken the kit yet and is not held to the rules.
 * Throws, listing every violation, when a plugin breaks one.
 */
export function checkUiRules(root) {
  const plugins = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("paseo-"))
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(root, name, target)))
    .sort();
  const violations = [];
  for (const plugin of plugins) {
    const client = join(root, plugin, "client");
    for (const file of sources(client)) {
      if (file.startsWith("kit/")) continue;
      for (const { line, rule, detail } of uiRuleViolations(readFileSync(join(client, file), "utf8"), { tsx: file.endsWith(".tsx") })) {
        violations.push(`${plugin}/client/${file}:${line} ${RULES[rule](detail)}`);
      }
    }
  }
  assert.ok(!violations.length, `界面规则不通过：\n${violations.join("\n")}\n规范见 ui-kit/README.md`);
  return plugins;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const plugins = checkUiRules(fileURLToPath(new URL("../", import.meta.url)));
    console.log(plugins.length
      ? `界面规则检查通过（${plugins.length} 个插件已接入组件库：${plugins.join("、")}）。`
      : "界面规则检查通过（还没有插件接入组件库）。");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
