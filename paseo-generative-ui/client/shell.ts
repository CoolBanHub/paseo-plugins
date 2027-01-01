import type { PluginHostProps } from "@getpaseo/plugin/client";
import {
  HOST_MESSAGE,
  MAX_PROMPT_CHARS,
  MAX_STATE_BYTES,
  MAX_TITLE_CHARS,
  SERIES_VARIABLES,
  THEME_VARIABLES,
  WIDGET_MESSAGE,
} from "../shared/protocol.ts";
import { luminance, makePalette } from "./kit/palette.ts";
import type { WidgetInit, WidgetTheme } from "./bridge.ts";

/**
 * The document a widget runs in: the host frame loads it, and it holds the
 * theme, a small bridge in place of host code, and then the model's
 * fragment verbatim. Pure, so the tests can load it in Node.
 *
 * Two things here are checked by `scripts/check-ui-rules.mjs`: the stylesheet
 * names no color and no font size of its own. Colors arrive as CSS variables
 * from the host theme, and the one font size comes from the host's content
 * size, so a widget follows the theme the way the rest of the plugin does.
 */

type Theme = PluginHostProps["theme"];

/** The font size a widget starts from when the host names none. */
const DEFAULT_FONT_PX = 13;
/** The smallest text the UI kit allows; a host content size below it is not passed on. */
const MIN_FONT_PX = 11;

/** The theme colors as the variables a widget reads, series included. */
export function themeVariables(theme: Theme): Record<string, string> {
  const palette = makePalette(theme.colors);
  return {
    [THEME_VARIABLES.bg]: theme.colors.surface0,
    [THEME_VARIABLES.surface]: theme.colors.surface1,
    [THEME_VARIABLES.raised]: theme.colors.surface2,
    [THEME_VARIABLES.text]: theme.colors.foreground,
    [THEME_VARIABLES.muted]: theme.colors.foregroundMuted,
    [THEME_VARIABLES.border]: theme.colors.border,
    [THEME_VARIABLES.accent]: theme.colors.accent,
    [THEME_VARIABLES.accentText]: theme.colors.accentForeground,
    [THEME_VARIABLES.success]: theme.colors.statusSuccess,
    [THEME_VARIABLES.warning]: theme.colors.statusWarning,
    [THEME_VARIABLES.danger]: theme.colors.statusDanger,
    // The accent leads the series, then the kit's category hues.
    [SERIES_VARIABLES[0]]: theme.colors.accent,
    [SERIES_VARIABLES[1]]: palette.purple,
    [SERIES_VARIABLES[2]]: palette.teal,
    [SERIES_VARIABLES[3]]: palette.gold,
    [SERIES_VARIABLES[4]]: palette.pink,
    [SERIES_VARIABLES[5]]: palette.blue,
  };
}

/** Light or dark: as the host says, or read off the page color on an app that does not. */
export function appearanceOf(theme: Theme): WidgetTheme["appearance"] {
  if (theme.appearance) return theme.appearance;
  return luminance(theme.colors.surface0) > 0.45 ? "light" : "dark";
}

/** The host's content size, for a widget's text; 13 when the host names none or names one too small. */
export function fontPxOf(theme: Theme): number {
  const content = theme.fontSize?.content;
  return typeof content === "number" && Number.isFinite(content) && content >= MIN_FONT_PX ? content : DEFAULT_FONT_PX;
}

/** What the host tells a widget about its theme. */
export function widgetTheme(theme: Theme): WidgetTheme {
  return { appearance: appearanceOf(theme), variables: themeVariables(theme), fontPx: fontPxOf(theme) };
}

/**
 * The widget's own stylesheet. Every color is a variable the bridge sets
 * from the host theme, and tints are mixed from those variables, so light
 * and dark both come out of the one set of rules.
 */
const BASE_CSS = `
:root{--paseo-font-size:${DEFAULT_FONT_PX}px;color-scheme:light}
:root[data-paseo-theme="dark"]{color-scheme:dark}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:transparent;color:var(--paseo-text);font:var(--paseo-font-size)/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--paseo-accent)}
input[type=range]{accent-color:var(--paseo-accent)}
.paseo-card{background:var(--paseo-surface);border:1px solid var(--paseo-border);border-radius:8px;padding:12px}
.paseo-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.paseo-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
.paseo-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 12px;border-radius:6px;border:1px solid var(--paseo-border);background:var(--paseo-surface);color:var(--paseo-text);font:inherit;font-weight:600;cursor:default}
.paseo-btn:hover{border-color:color-mix(in srgb,var(--paseo-text) 18%,var(--paseo-border))}
.paseo-btn:active{background:color-mix(in srgb,var(--paseo-text) 10%,transparent)}
.paseo-btn-primary{background:var(--paseo-accent);border-color:transparent;color:var(--paseo-accent-text)}
.paseo-btn-primary:hover{background:color-mix(in srgb,var(--paseo-accent) 90%,var(--paseo-text))}
.paseo-input{height:28px;padding:0 8px;border-radius:6px;border:1px solid var(--paseo-border);background:var(--paseo-surface);color:var(--paseo-text);font:inherit}
textarea.paseo-input{height:auto;padding:6px 8px}
.paseo-input:focus{outline:none;border-color:var(--paseo-accent)}
.paseo-badge{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:4px;background:color-mix(in srgb,var(--paseo-text) 8%,transparent);color:var(--paseo-muted);font-size:max(11px,calc(var(--paseo-font-size) - 1px));font-weight:600}
.paseo-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.paseo-table th,.paseo-table td{padding:6px 8px;text-align:left;border-bottom:1px solid var(--paseo-border)}
.paseo-table th{color:var(--paseo-muted);font-weight:600}
`;

/**
 * The bridge a widget talks to, as `window.paseoUi`. It runs before the
 * fragment's own scripts, so they find it there. It has no host powers: it
 * posts messages, listens for answers, and keeps the theme and the state the
 * host handed over. The names it posts are the protocol's, and the limits
 * are the protocol's too, so a widget learns of a limit before the host
 * clips it.
 */
const BRIDGE_SCRIPT = String.raw`(function () {
  var init = window.__PASEO_UI__ || {};
  var root = document.documentElement;
  var listeners = [];
  var pending = {};
  var nextId = 0;
  var state = init.state || null;
  var written = false;
  function post(message) {
    try { window.parent.postMessage(message, "*"); } catch (error) {}
  }
  function applyTheme(theme) {
    if (!theme) return;
    root.setAttribute("data-paseo-theme", theme.appearance || "light");
    var variables = theme.variables || {};
    for (var name in variables) root.style.setProperty(name, variables[name]);
    if (theme.fontPx) root.style.setProperty("--paseo-font-size", theme.fontPx + "px");
    for (var index = 0; index < listeners.length; index += 1) listeners[index](api.theme);
  }
  var api = {
    onTheme: function (callback) {
      listeners.push(callback);
      return function () {
        var at = listeners.indexOf(callback);
        if (at >= 0) listeners.splice(at, 1);
      };
    },
    setWidgetState: function (next) {
      var value = typeof next === "function" ? next(state) : next;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return Promise.reject(new TypeError("Widget state must be an object"));
      }
      var model = value.model === undefined ? null : value.model;
      var view = value.view === undefined ? null : value.view;
      var text;
      try {
        text = JSON.stringify({ model: model, view: view });
      } catch (error) {
        return Promise.reject(new TypeError("Widget state must be JSON"));
      }
      if (new TextEncoder().encode(text).length > ${MAX_STATE_BYTES}) {
        return Promise.reject(new TypeError("Widget state is over the size limit"));
      }
      var parsed = JSON.parse(text);
      state = parsed;
      written = true;
      var id = ++nextId;
      post({ type: "${WIDGET_MESSAGE.stateWrite}", id: id, state: parsed });
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          delete pending[id];
          reject(new Error("The host did not confirm the save"));
        }, 30000);
        pending[id] = {
          resolve: function () { clearTimeout(timer); resolve(); },
          reject: function () { clearTimeout(timer); reject(new Error("The host could not save the state")); },
        };
      });
    },
    sendFollowUp: function (request) {
      var prompt = request && typeof request.prompt === "string" ? request.prompt : "";
      var title = request && typeof request.title === "string" ? request.title : "";
      if (!init.canFollowUp) return Promise.reject(new Error("This view cannot message the agent"));
      if (!prompt.trim()) return Promise.reject(new TypeError("A prompt is required"));
      post({ type: "${WIDGET_MESSAGE.followUp}", prompt: prompt.slice(0, ${MAX_PROMPT_CHARS}), title: title.slice(0, ${MAX_TITLE_CHARS}) });
      return Promise.resolve();
    },
    openExternal: function (request) {
      var href = request && typeof request.href === "string" ? request.href.trim() : "";
      if (!/^(https?:)?\/\//i.test(href)) return Promise.reject(new Error("Only http and https links open"));
      post({ type: "${WIDGET_MESSAGE.openExternal}", href: href });
      return Promise.resolve();
    },
  };
  Object.defineProperty(api, "theme", {
    get: function () { return root.getAttribute("data-paseo-theme") || "light"; },
  });
  Object.defineProperty(api, "widgetState", {
    get: function () { return state; },
  });
  Object.defineProperty(window, "paseoUi", { value: api, writable: false, configurable: true });
  applyTheme({ appearance: init.appearance, variables: init.variables, fontPx: init.fontPx });
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "${HOST_MESSAGE.init}") {
      applyTheme(data);
      // A state the widget saved itself is newer than the one it started from.
      if (!written && data.state) state = data.state;
    } else if (data.type === "${HOST_MESSAGE.theme}") {
      applyTheme(data);
    } else if (data.type === "${HOST_MESSAGE.stateResult}") {
      var entry = pending[data.id];
      if (!entry) return;
      delete pending[data.id];
      if (data.ok === true) entry.resolve();
      else entry.reject();
    }
  });
  post({ type: "${WIDGET_MESSAGE.hello}" });
})();`;

/** A JSON value embedded in a script, with `<` escaped so no state can close the tag and start markup. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * The document the host frame loads: the stylesheet, the theme and state the
 * widget starts from, the bridge, and then the fragment as the model wrote
 * it. The host puts its doctype, CSP and bootstrap first, so this begins
 * where its head continues.
 */
export function buildWidgetDocument(html: string, init: WidgetInit): string {
  return [
    "<html><head><meta charset=\"utf-8\"><style>",
    BASE_CSS,
    "</style></head><body>",
    "<script>window.__PASEO_UI__=",
    scriptJson(init),
    ";</script><script>",
    BRIDGE_SCRIPT,
    "</script>",
    html,
    "</body></html>",
  ].join("");
}
