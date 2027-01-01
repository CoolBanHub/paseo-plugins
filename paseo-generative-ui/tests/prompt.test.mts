import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_CLASSES,
  FONT_HOST,
  FENCE_LANGUAGE,
  LIBRARY_HOSTS,
  MAX_TITLE_CHARS,
  SERIES_VARIABLES,
  SYSTEM_PROMPT,
  THEME_VARIABLES,
} from "../shared/protocol.ts";

// The prompt is the model's only manual for the format. These pin it to the
// names the renderer actually answers to, so one cannot change without the other.

test("the prompt shows the fence and its title line as the renderer reads them", () => {
  assert.ok(SYSTEM_PROMPT.includes("```" + FENCE_LANGUAGE));
  assert.ok(SYSTEM_PROMPT.includes(`<!--${FENCE_LANGUAGE} title="Compound interest"-->`));
});

test("the prompt names every variable the shell sets", () => {
  for (const name of Object.values(THEME_VARIABLES)) assert.ok(SYSTEM_PROMPT.includes(name), `the prompt names ${name}`);
  // The series are given as a range, from the first to the last.
  assert.ok(SYSTEM_PROMPT.includes(`${SERIES_VARIABLES[0]} to ${SERIES_VARIABLES[SERIES_VARIABLES.length - 1]}`));
  assert.equal(SERIES_VARIABLES.length, 6);
});

test("the prompt names every class the shell styles", () => {
  for (const name of BASE_CLASSES) assert.ok(SYSTEM_PROMPT.includes(`.${name}`), `the prompt names .${name}`);
});

test("the prompt teaches the bridge the shell installs", () => {
  for (const api of ["sendFollowUp({ prompt, title })", "setWidgetState({ model: {...}, view: {...} })", "widgetState", "openExternal(href)", "theme", "onTheme(callback)"]) {
    assert.ok(SYSTEM_PROMPT.includes(`window.paseoUi.${api}`), `the prompt teaches window.paseoUi.${api}`);
  }
  assert.ok(SYSTEM_PROMPT.includes("Only the model part is shared with you"));
  assert.ok(SYSTEM_PROMPT.includes("confirms it before it is sent"));
});

test("the prompt keeps the widget inside what the frame allows", () => {
  assert.ok(SYSTEM_PROMPT.includes("no <html>, <head> or <body>"));
  assert.ok(SYSTEM_PROMPT.includes("fetch, XHR, WebSocket and form posts are blocked"));
  assert.ok(SYSTEM_PROMPT.includes("Never hardcode a color"));
  assert.ok(SYSTEM_PROMPT.includes("never below 11px"));
  assert.ok(SYSTEM_PROMPT.includes("no 100vh"));
  // The frame allows every CDN origin; the model is told the hosts it would name, not where font files come from.
  for (const host of [...LIBRARY_HOSTS, FONT_HOST]) {
    assert.ok(SYSTEM_PROMPT.includes(host), `the prompt lists ${host}`);
  }
});

test("the prompt says when not to use the format", () => {
  assert.ok(SYSTEM_PROMPT.includes("a Markdown table"));
  assert.ok(SYSTEM_PROMPT.includes("a Mermaid block"));
  assert.ok(SYSTEM_PROMPT.includes("a normal code block"));
  assert.ok(SYSTEM_PROMPT.includes("in the user's language"));
});

test("the example title is one the host would show whole", () => {
  assert.ok("Compound interest".length <= MAX_TITLE_CHARS);
});
