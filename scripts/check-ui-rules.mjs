import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Rules for the UI of plugins that have taken the kit (client/kit/ exists).
// They read the source as text: a color written out, a font size written out,
// a text character standing in for an icon, an import from the deprecated
// host entry, or state passed in a prop the host never reads each undo the
// kit's "one look per thing" from the inside.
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

/** The rules a source file breaks, as `{ line, rule, detail }` in file order. */
export function uiRuleViolations(source) {
  const { code, literals } = mask(source);
  const lines = source.split("\n");
  const found = [];
  const add = (line, rule, detail) => {
    if (!lines[line - 1]?.includes(allowMarker)) found.push({ line, rule, detail });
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
      for (const { line, rule, detail } of uiRuleViolations(readFileSync(join(client, file), "utf8"))) {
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
