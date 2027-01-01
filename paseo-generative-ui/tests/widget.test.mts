import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TITLE, MAX_FRAGMENT_BYTES, MAX_TITLE_CHARS } from "../shared/protocol.ts";
import { parseWidget, utf8Length, widgetKey } from "../client/widget.ts";

test("a fragment without a directive keeps its default title", () => {
  assert.deepEqual(parseWidget('<div id="a">hi</div>'), { title: DEFAULT_TITLE, html: '<div id="a">hi</div>' });
  // Leading blank lines are the model's formatting; the fragment is kept as written.
  assert.deepEqual(parseWidget('\n\n<div id="a">hi</div>\n'), { title: DEFAULT_TITLE, html: '\n\n<div id="a">hi</div>\n' });
});

test("the first line may name the widget", () => {
  const code = '<!--paseo-ui title="复利计算器"-->\n<div id="ci"></div>';
  assert.deepEqual(parseWidget(code), { title: "复利计算器", html: '<div id="ci"></div>' });
  // Case and spacing in the directive do not matter; a CRLF fence works too.
  assert.deepEqual(parseWidget('  <!--PASEO-UI  Title = "Rates"  -->\r\n<p></p>'), { title: "Rates", html: "<p></p>" });
  // Only the title is read; other pairs are ignored.
  assert.equal(parseWidget('<!--paseo-ui height="300" title="Tall"-->\n<p></p>')?.title, "Tall");
});

test("a title is one plain line of limited length", () => {
  const long = "t".repeat(MAX_TITLE_CHARS + 10);
  assert.equal(parseWidget(`<!--paseo-ui title="${long}"-->\n<p></p>`)?.title.length, MAX_TITLE_CHARS);
  // Runs of whitespace, even a newline, become one space: the header shows one line.
  assert.equal(parseWidget('<!--paseo-ui title="Demo  of\n a thing"-->\n<p></p>')?.title, "Demo of a thing");
  // Markup inside the directive is not a title: the value holds no tags, so the whole line is markup.
  assert.equal(parseWidget('<!--paseo-ui title="<b>Demo</b>"-->\n<p></p>')?.title, DEFAULT_TITLE);
  assert.ok(parseWidget('<!--paseo-ui title="<b>Demo</b>"-->\n<p></p>'));
});

test("the same comment anywhere else is just markup", () => {
  const notFirst = '<div></div>\n<!--paseo-ui title="Late"-->';
  assert.deepEqual(parseWidget(notFirst), { title: DEFAULT_TITLE, html: notFirst });
  // A directive with markup after it on the same line is not a line of its own.
  const shared = '<!--paseo-ui title="Shared"--><p></p>';
  assert.deepEqual(parseWidget(shared), { title: DEFAULT_TITLE, html: shared });
});

test("nothing to run is no widget", () => {
  assert.equal(parseWidget(""), null);
  assert.equal(parseWidget("   \n\t\n"), null);
  assert.equal(parseWidget('<!--paseo-ui title="Only a title"-->\n  '), null);
});

test("a fragment past the size limit stays a code block", () => {
  assert.ok(parseWidget("x".repeat(MAX_FRAGMENT_BYTES)));
  assert.equal(parseWidget("x".repeat(MAX_FRAGMENT_BYTES + 1)), null);
  // The limit is in bytes, so a fragment of wide characters reaches it with a third of the characters.
  const wide = Math.floor(MAX_FRAGMENT_BYTES / 3);
  assert.ok(parseWidget("界".repeat(wide)));
  assert.equal(parseWidget("界".repeat(wide + 1)), null);
});

test("utf8Length counts a surrogate pair as one four-byte character", () => {
  assert.equal(utf8Length("abc"), 3);
  assert.equal(utf8Length("界面"), 6);
  assert.equal(utf8Length("a😀b"), 6);
});

test("a widget's key follows its agent and its fragment", () => {
  const code = '<div id="ci"></div>';
  const key = widgetKey("agent-1", code);
  assert.match(key, /^[a-f0-9]{16}$/);
  assert.equal(widgetKey("agent-1", code), key, "the same widget hashes the same");
  assert.notEqual(widgetKey("agent-2", code), key, "another agent's copy is another widget");
  assert.notEqual(widgetKey("agent-1", code + " "), key, "a changed fragment is another widget");
  assert.notEqual(widgetKey(undefined, code), key, "a widget outside an agent is its own");
  assert.notEqual(widgetKey(undefined, code), widgetKey("agent-2", code));
});
