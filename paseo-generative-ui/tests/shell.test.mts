import test from "node:test";
import assert from "node:assert/strict";
import type { PluginTheme } from "@getpaseo/plugin";
import { BASE_CLASSES, HOST_MESSAGE, MAX_PROMPT_CHARS, MAX_STATE_BYTES, MAX_TITLE_CHARS, SERIES_VARIABLES, THEME_VARIABLES, WIDGET_MESSAGE } from "../shared/protocol.ts";
import { appearanceOf, buildWidgetDocument, fontPxOf, themeVariables, widgetTheme } from "../client/shell.ts";

// The kit's fallback colors, which every light theme fixture below uses.
const LIGHT: PluginTheme["colors"] = {
  surface0: "#f7f7f8",
  surface1: "#ffffff",
  surface2: "#f0f0f2",
  border: "#e3e3e6",
  foreground: "#1b1b1f",
  foregroundMuted: "#6d6d78",
  accent: "#3b5bfd",
  accentForeground: "#ffffff",
  statusSuccess: "#1f9d55",
  statusWarning: "#b7791f",
  statusDanger: "#d24545",
};
const DARK: PluginTheme["colors"] = { ...LIGHT, surface0: "#161618", surface1: "#1d1d21", surface2: "#28282d", border: "#333338", foreground: "#ededf0", foregroundMuted: "#9b9ba6" };

function theme(colors: PluginTheme["colors"], extra: Partial<PluginTheme> = {}): PluginTheme {
  return { colors, ...extra };
}

function build(html: string, init: Partial<Parameters<typeof buildWidgetDocument>[1]> = {}) {
  return buildWidgetDocument(html, { ...widgetTheme(theme(LIGHT)), state: null, canFollowUp: true, title: "Demo", ...init });
}

function stylesheet(document: string): string {
  const start = document.indexOf("<style>") + "<style>".length;
  return document.slice(start, document.indexOf("</style>"));
}

test("the document carries the stylesheet, the start state, the bridge and then the fragment", () => {
  const page = build('<div id="ci"></div>', { state: { model: { count: 3 }, view: null }, title: "复利计算器" });
  const style = page.indexOf("<style>");
  const start = page.indexOf("window.__PASEO_UI__=");
  const bridge = page.indexOf('Object.defineProperty(window, "paseoUi"');
  assert.ok(style >= 0 && style < start, "the stylesheet comes first");
  assert.ok(start < bridge, "the start state precedes the bridge");
  assert.ok(bridge < page.lastIndexOf('<div id="ci"></div>'), "the fragment comes after the bridge");
  assert.ok(page.endsWith('<div id="ci"></div></body></html>'), "the fragment is last and verbatim");
  assert.ok(page.includes('"title":"复利计算器"'));
  assert.ok(page.includes('"canFollowUp":true'));
  assert.ok(page.includes('"count":3'));
});

test("nothing a widget saved can close its script and start markup", () => {
  const hostile = { model: { text: '</script><script>alert("x")</script>' }, view: "<img src=x onerror=alert(1)>" };
  const page = build("<p></p>", { state: hostile, title: 'a"><script>' });
  assert.equal(page.split("</script>").length - 1, 2, "only the two closing tags the document itself writes");
  assert.equal(page.split("<script>").length - 1, 2, "only the two scripts the document itself writes");
  assert.ok(page.includes("\\u003c/script>"));
  assert.ok(!page.includes("<img src=x"));
});

test("the stylesheet names no color and no font size of its own", () => {
  const css = stylesheet(build("<p></p>"));
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(css), false, "no color literal");
  assert.equal(/rgba?\(\s*\d/.test(css), false, "no rgb or rgba literal");
  // The one size is the floor the UI kit sets; everything else follows the host's content size.
  // (The variable's own default, `--paseo-font-size:13px`, is a declaration, not a size the stylesheet sets.)
  assert.deepEqual(css.match(/(?<!-)font-size:[^;}]*/g), ["font-size:max(11px,calc(var(--paseo-font-size) - 1px))"]);
  assert.ok(css.includes("color-mix("), "tints are mixed from the theme's variables");
});

test("every theme variable the prompt names is set, and the stylesheet reads the theme's colors", () => {
  const variables = themeVariables(theme(LIGHT));
  assert.deepEqual(Object.keys(variables).sort(), [...Object.values(THEME_VARIABLES), ...SERIES_VARIABLES].sort());
  const css = stylesheet(build("<p></p>"));
  // The stylesheet reads the colors its own rules need; the rest are for the widget's.
  for (const name of [THEME_VARIABLES.text, THEME_VARIABLES.muted, THEME_VARIABLES.surface, THEME_VARIABLES.border, THEME_VARIABLES.accent, THEME_VARIABLES.accentText]) {
    assert.ok(css.includes(`var(${name})`), `the stylesheet reads ${name}`);
  }
  // The series are the accent and then five distinct hues.
  const series = SERIES_VARIABLES.map((name) => variables[name]);
  assert.equal(series[0], LIGHT.accent);
  assert.equal(new Set(series).size, SERIES_VARIABLES.length);
});

test("every class the prompt names is styled", () => {
  const css = stylesheet(build("<p></p>"));
  for (const name of BASE_CLASSES) {
    assert.ok(css.includes(`.${name}`), `the stylesheet styles .${name}`);
  }
});

test("the bridge speaks the protocol's names and limits", () => {
  const page = build("<p></p>");
  for (const name of Object.values(WIDGET_MESSAGE)) assert.ok(page.includes(`"${name}"`), `the bridge posts ${name}`);
  for (const name of Object.values(HOST_MESSAGE)) assert.ok(page.includes(`"${name}"`), `the bridge listens for ${name}`);
  assert.ok(page.includes(String(MAX_STATE_BYTES)));
  assert.ok(page.includes(String(MAX_PROMPT_CHARS)));
  assert.ok(page.includes(String(MAX_TITLE_CHARS)));
  assert.ok(page.includes('Object.defineProperty(window, "paseoUi"'), "the bridge is window.paseoUi");
});

test("the theme follows the host, and is read off the page color when the host does not say", () => {
  assert.equal(appearanceOf(theme(LIGHT, { appearance: "dark" })), "dark");
  assert.equal(appearanceOf(theme(DARK)), "dark");
  assert.equal(appearanceOf(theme(LIGHT)), "light");
  assert.equal(themeVariables(theme(DARK))[THEME_VARIABLES.text], DARK.foreground);
  assert.equal(themeVariables(theme(LIGHT))[THEME_VARIABLES.accentText], LIGHT.accentForeground);
});

test("the widget starts from the host's content size, within the floor the UI kit sets", () => {
  assert.equal(fontPxOf(theme(LIGHT)), 13, "no size named: the kit's body size");
  assert.equal(fontPxOf(theme(LIGHT, { fontSize: { content: 15 } as PluginTheme["fontSize"] })), 15);
  assert.equal(fontPxOf(theme(LIGHT, { fontSize: { content: 11 } as PluginTheme["fontSize"] })), 11);
  assert.equal(fontPxOf(theme(LIGHT, { fontSize: { content: 9 } as PluginTheme["fontSize"] })), 13, "a size under the floor is not passed on");
  const page = build("<p></p>", { fontPx: 15 });
  assert.ok(page.includes('"fontPx":15'));
  assert.ok(stylesheet(page).includes("--paseo-font-size:13px"), "the stylesheet's default stands until the bridge sets the host's");
});

test("a widget's theme is its appearance, its variables and its font size", () => {
  const whole = widgetTheme(theme(LIGHT, { appearance: "dark", fontSize: { content: 14 } as PluginTheme["fontSize"] }));
  assert.equal(whole.appearance, "dark");
  assert.equal(whole.fontPx, 14);
  assert.deepEqual(whole.variables, themeVariables(theme(LIGHT)));
});
