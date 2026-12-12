import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buttonGroups, checkUiRules, mask, uiRuleViolations } from "./check-ui-rules.mjs";
import { jsxTree } from "./jsx-tree.mjs";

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

// ---- buttons side by side -----------------------------------------------------------------------------

/** Where a .tsx source breaks one rule, as `[line, detail]`. */
const group = (source, rule) =>
  uiRuleViolations(source, { tsx: true })
    .filter((found) => found.rule === rule)
    .map(({ line, detail }) => [line, detail]);

const ROW = '<View style={{ flexDirection: "row", gap: 8 }}>';
const SAVE = '  <Button tone="primary" label="保存" onPress={save} />';
const APPLY = '  <Button tone="primary" label="应用" onPress={apply} />';

test("同一组按钮里不止一个主按钮被拦：行容器、对话框底栏、操作属性里都算", () => {
  const row = ["const a = (", `  ${ROW}`, SAVE, APPLY, "  </View>", ");"].join("\n");
  assert.deepEqual(group(row, "button-group-primary"), [[4, "第 3、4 行"]]);
  assert.deepEqual(group(row.replace('tone="primary" label="应用"', 'tone="secondary" label="应用"'), "button-group-primary"), []);

  const footer = ["<DialogFooter>", '  <Button tone="ghost" label="取消" onPress={close} />', SAVE, APPLY, "</DialogFooter>"].join("\n");
  assert.deepEqual(group(footer, "button-group-primary"), [[4, "第 3、4 行"]]);

  const actions = ["<PaneHeader", "  actions={", "    <>", SAVE, APPLY, "    </>", "  }", "/>"].join("\n");
  assert.deepEqual(group(actions, "button-group-primary"), [[5, "第 4、5 行"]]);

  // Only a .tsx is read for buttons.
  assert.deepEqual(uiRuleViolations(row).filter((found) => found.rule.startsWith("button-group")), []);
});

test("接入后，.tsx 里的按钮组查得到，逐个文件列出来；.ts 里的不查", (t) => {
  const root = repository(t);
  mkdirSync(join(root, "paseo-adopted/client/kit"), { recursive: true });
  const row = ["const a = (", `  ${ROW}`, SAVE, APPLY, "  </View>", ");"].join("\n");
  writeFileSync(join(root, "paseo-adopted/client/Screen.tsx"), row + "\n");
  writeFileSync(join(root, "paseo-adopted/client/logic.ts"), row + "\n");
  assert.throws(() => checkUiRules(root), (error) => {
    assert.match(error.message, /paseo-adopted\/client\/Screen\.tsx:4 同一组按钮里有不止一个主按钮（第 3、4 行）：一组最多一个 primary/);
    assert.doesNotMatch(error.message, /logic\.ts/);
    return true;
  });
});

test("二选一的两个主按钮不算；一个常在、一个可选就算；逐项生成的算一个", () => {
  const either = [ROW, '  {edit ? <Button tone="primary" label="保存" /> : <Button tone="primary" label="创建" />}', "</View>"].join("\n");
  assert.deepEqual(group(either, "button-group-primary"), []);

  const maybe = [ROW, SAVE, '  {dirty ? null : <Button tone="primary" label="全部保存" />}', "</View>"].join("\n");
  assert.deepEqual(group(maybe, "button-group-primary"), [[3, "第 2、3 行"]]);

  // How many items a list has is not for the rule to say; what one item holds is all there, once.
  const list = [ROW, "  {items.map((item) => (", '    <Button key={item} tone="primary" label={item} />', "  ))}", "</View>"].join("\n");
  assert.deepEqual(group(list, "button-group-primary"), []);
  const pair = [
    ROW,
    "  {rows.map((row) => (",
    "    <>",
    '      <Button key={`${row.id}.a`} tone="primary" label="打开" />',
    '      <Button key={`${row.id}.b`} tone="primary" label="编辑" />',
    "    </>",
    "  ))}",
    "</View>",
  ].join("\n");
  assert.deepEqual(group(pair, "button-group-primary"), [[5, "第 4、5 行"]]);

  // A choice whose condition holds a callback's own choice: the shallow one is the one that shows.
  const nested = [
    ROW,
    "  {items.some((item) => (item.ok ? item : null)) ? <Button tone=\"primary\" label=\"有\" /> : <Button tone=\"primary\" label=\"没有\" />}",
    "</View>",
  ].join("\n");
  assert.deepEqual(group(nested, "button-group-primary"), []);

  // A choice inside the callback's own brackets is a choice all the same: each item shows one of the two, never both.
  const wrapped = [
    ROW,
    '  {items.map((item) => (item.ok ? <Button size="sm" tone="primary" label={item} /> : <Button size="md" tone="primary" label={item} />))}',
    '  <Button size="md" tone="secondary" label="更多" onPress={more} />',
    "</View>",
  ].join("\n");
  assert.deepEqual(group(wrapped, "button-group-primary"), []);
  // That the short one can be there beside a tall one is enough.
  assert.deepEqual(group(wrapped, "button-group-size"), [[3, "第 2 行 sm、第 3 行 md"]]);
});

test("色调写成一个表达式时不下结论；写成 {\"primary\"} 和直接写一样", () => {
  const source = [ROW, SAVE, '  <Button tone={danger ? "danger" : "primary"} label="确认" onPress={confirm} />', "</View>"].join("\n");
  assert.deepEqual(group(source, "button-group-primary"), []);
  assert.deepEqual(group(source.replace(/tone=\{danger[^}]*\}/, 'tone={"primary"}'), "button-group-primary"), [[3, "第 2、3 行"]]);
});

test("同一组按钮大小不一被拦：读不出大小的、图标按钮，都不参与比较", () => {
  const mixed = [ROW, '  <Button size="sm" label="重试" onPress={retry} />', '  <Button label="取消" onPress={close} />', "</View>"].join("\n");
  assert.deepEqual(group(mixed, "button-group-size"), [[3, "第 2 行 sm、第 3 行 md"]]);
  assert.deepEqual(group(mixed.replace(' label="取消"', ' size={compact ? "sm" : "md"} label="取消"'), "button-group-size"), []);
  assert.deepEqual(group(mixed.replace('  <Button label="取消" onPress={close} />', '  <IconButton icon="X" label="关闭" onPress={close} />'), "button-group-size"), []);
  assert.deepEqual(group(mixed.replace('  <Button label="取消" onPress={close} />', '  <ConfirmButton size="md" label="删除" confirmLabel="确认删除" onConfirm={remove} />'), "button-group-size"), [
    [3, "第 2 行 sm、第 3 行 md"],
  ]);
  // What a row says of itself is what counts; a style taken from elsewhere is not read.
  assert.deepEqual(group(mixed.replace(ROW, '<View style={styles.row}>'), "button-group-size"), []);
});

test("不是并排的不算：竖着排的、隔了一层的、只有自己一个的", () => {
  const column = ['<View style={{ flexDirection: "column" }}>', '  <Button tone="primary" size="sm" label="上一条" />', '  <Button tone="primary" label="下一条" />', "</View>"].join("\n");
  assert.deepEqual(group(column, "button-group-primary"), []);
  assert.deepEqual(group(column, "button-group-size"), []);

  const apart = [ROW, "  <Card>", SAVE, "  </Card>", "  <Card>", APPLY, "  </Card>", "</View>"].join("\n");
  assert.deepEqual(group(apart, "button-group-primary"), []);

  const alone = ["<DialogFooter>", '  <Button tone="primary" size="sm" label="知道了" onPress={close} />', "</DialogFooter>"].join("\n");
  assert.deepEqual(group(alone, "button-group-primary"), []);
  assert.deepEqual(group(alone, "button-group-size"), []);
});

test("一组里哪个按钮那一行写了放行注释都不拦；文件读不平时不查", () => {
  const row = ["const a = (", `  ${ROW}`, SAVE, APPLY, "  </View>", ");"].join("\n");
  const why = " // ui-rules-allow: 这里的两个主按钮是有意并排的";
  // It is not for whoever writes the comment to know which of the two the rule blames.
  assert.deepEqual(group(row.replace('label="应用" onPress={apply} />', `label="应用" onPress={apply} />${why}`), "button-group-primary"), []);
  assert.deepEqual(group(row.replace('label="保存" onPress={save} />', `label="保存" onPress={save} />${why}`), "button-group-primary"), []);
  // A comment elsewhere in the row does nothing.
  assert.deepEqual(group(row.replace(ROW, `${ROW}${why}`), "button-group-primary"), [[4, "第 3、4 行"]]);

  const unreadable = row.replace("  </View>", "  </Card>");
  assert.deepEqual(group(unreadable, "button-group-primary"), []);
  assert.equal(jsxTree(unreadable).understood, false);
});

test("buttonGroups 说出并排的按钮在哪一行、在什么里、各是什么", () => {
  const source = [
    "<DialogFooter",
    '  leading={<Button tone="ghost" label="删除" onPress={remove} />}',
    ">",
    '  <Button tone="ghost" label="取消" onPress={close} />',
    '  <Button tone="primary" size="sm" label="保存" onPress={save} />',
    "</DialogFooter>",
  ].join("\n");
  assert.deepEqual(buttonGroups(source), [
    {
      line: 1,
      container: "DialogFooter",
      buttons: [
        { name: "Button", line: 4, tone: "ghost", size: "md" },
        { name: "Button", line: 5, tone: "primary", size: "sm" },
      ],
    },
  ]);
});

test("仓库里已接入组件库的插件：每个前端文件都读得平，规则也看得到真实的按钮组", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = [];
  for (const plugin of readdirSync(root).filter((name) => name.startsWith("paseo-")).sort()) {
    const client = join(root, plugin, "client");
    if (!existsSync(join(root, plugin, "client/kit"))) continue;
    for (const entry of readdirSync(client, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".tsx") && !entry.parentPath.slice(client.length + 1).startsWith("kit")) files.push(join(entry.parentPath, entry.name));
    }
  }
  assert.ok(files.length > 10, `只找到 ${files.length} 个文件`);

  // A file the reader cannot follow is left out of the rule. That it can follow all of these is what keeps the rule worth having.
  const unreadable = files.flatMap((file) => {
    const tree = jsxTree(readFileSync(file, "utf8"));
    return tree.understood ? [] : [`${file.slice(root.length)}：${tree.lost.map((lost) => `第 ${lost.line} 行 ${lost.why}`).join("；")}`];
  });
  assert.deepEqual(unreadable, []);

  const groups = files.flatMap((file) => buttonGroups(readFileSync(file, "utf8")));
  assert.ok(groups.length >= 25, `规则只在现有代码里看到 ${groups.length} 组按钮`);
  assert.ok(groups.some((found) => found.container === "DialogFooter") && groups.some((found) => found.container === "PaneHeader"), "对话框底栏和操作属性里的都该看到");
});
