import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkUiRules, mask, uiRuleViolations } from "./check-ui-rules.mjs";

const lines = (source, rule) => uiRuleViolations(source).filter((found) => found.rule === rule).map((found) => found.line);

test("拆出字符串与注释，代码里保留换行", () => {
  const blanks = (text) => " ".repeat(text.length);
  const { code, literals } = mask('const a = "#fff"; // why\nconst url = "https://x/y";\n/* multi\n line */ const b = 1;');
  assert.equal(code, `const a = ${blanks('"#fff"')}; ${blanks("// why")}\nconst url = ${blanks('"https://x/y"')};\n${blanks("/* multi")}\n${blanks(" line */")} const b = 1;`);
  assert.deepEqual(literals.map((literal) => [literal.value, literal.line, literal.comment]), [
    ['"#fff"', 1, false],
    ["// why", 1, true],
    ['"https://x/y"', 2, false],
    ["/* multi\n line */", 3, true],
  ]);
});

test("写死的颜色被拦，注释、放行标记和模板里的不拦", () => {
  const source = [
    'const a = "#fff";',
    '// const b = "#123456";',
    'const c = "#ffffff"; // ui-rules-allow: qr code',
    "const d = `rgba(0,0,0,.5)`;",
    "const e = `rgba(${r},${g},${b},.2)`;",
    'const hash = "78519654";',
  ].join("\n");
  assert.deepEqual(lines(source, "color"), [1, 4]);
});

test("写死的字号被拦，字符串里的不算", () => {
  const source = [
    '<Text style={{ fontSize: 11 }}>x</Text>',
    'const s = "fontSize: 12";',
    "const ok = { ...type.body };",
    "const also = {fontSize:12.5};",
  ].join("\n");
  assert.deepEqual(uiRuleViolations(source).map((found) => found.line), [1, 4]);
});

test("文字字符当图标被拦：JSX 文本、字符串、带前导字符的标签", () => {
  const source = [
    "<Text>‹</Text>",
    '{expanded ? "▾" : "▸"}',
    '<Text>{ok ? "✓ " : ""}{text}</Text>',
    'label="＋ 新建 Provider"',
    'accessibilityLabel="删除"',
    "<Text>shared.txt ← old.txt</Text>",
    "<Text>don't</Text>",
    'const x = "#abc";',
  ].join("\n");
  // Two glyphs on one line are two findings.
  assert.deepEqual(lines(source, "glyph-icon"), [1, 2, 2, 3, 4]);
  // The apostrophe in "don't" must not swallow the next line as a string.
  assert.deepEqual(lines(source, "color"), [8]);
});

test("从弃用入口导入被拦", () => {
  const source = 'import { useToast } from "@getpaseo/plugin/client/react-native";\nimport { Icon } from "@getpaseo/plugin/client/ui";';
  assert.deepEqual(lines(source, "deprecated-import"), [1]);
});

test("accessibilityState 被拦：宿主不读它，注释和字符串里的不算", () => {
  const source = [
    '<Pressable accessibilityState={{ checked: picked }} />',
    "<Pressable aria-checked={picked} />",
    "const props = { accessibilityState: { disabled } };",
    "// accessibilityState={{ checked: true }}",
    'const note = "accessibilityState={{ checked }}";',
  ].join("\n");
  assert.deepEqual(lines(source, "a11y-state"), [1, 3]);
});

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "paseo-ui-rules-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("没接入组件库的插件不检查", (t) => {
  const root = repository(t);
  mkdirSync(join(root, "paseo-plain/client"), { recursive: true });
  writeFileSync(join(root, "paseo-plain/client/Screen.tsx"), 'const a = "#fff";\n');
  assert.deepEqual(checkUiRules(root), []);
});

test("接入后检查 client 下 kit 以外的全部源文件，并逐条列出", (t) => {
  const root = repository(t);
  mkdirSync(join(root, "paseo-adopted/client/kit"), { recursive: true });
  mkdirSync(join(root, "paseo-adopted/client/nested"), { recursive: true });
  writeFileSync(join(root, "paseo-adopted/client/kit/palette.ts"), 'export const ink = "#000000";\n');
  writeFileSync(join(root, "paseo-adopted/client/nested/Row.tsx"), '<Text>✕</Text>\n');
  writeFileSync(join(root, "paseo-adopted/client/Screen.tsx"), 'const a = "#fff";\nconst size = { fontSize: 9 };\n');
  assert.throws(() => checkUiRules(root), (error) => {
    assert.match(error.message, /paseo-adopted\/client\/Screen\.tsx:1 写死颜色 "#fff"/);
    assert.match(error.message, /paseo-adopted\/client\/Screen\.tsx:2 写死字号（fontSize: 9）/);
    assert.match(error.message, /paseo-adopted\/client\/nested\/Row\.tsx:1 用文字字符当图标 "✕"/);
    assert.doesNotMatch(error.message, /client\/kit\//);
    return true;
  });
});
