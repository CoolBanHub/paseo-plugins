import assert from "node:assert/strict";
import test from "node:test";
import { jsxTree } from "./jsx-tree.mjs";

const named = (tree, name) => tree.elements.filter((element) => element.name === name);

/**
 * What is directly in a list of entries: the tag of each element ("" for a
 * fragment), and for what else can be there the same, one level in.
 */
const outline = (entries) =>
  entries.map((entry) => {
    if (entry.kind === "element") return entry.element.name ? `<${entry.element.name}>` : "<>";
    if (entry.kind === "choice") return { choice: entry.branches.map(outline) };
    return { [entry.kind]: outline(entry.within) };
  });

test("读出元素、行号、属性原文，以及谁直接在谁里面", () => {
  const source = [
    "const a = 1;",
    "export const Page = () => (",
    '  <View style={{ gap: 8 }} title="a > b">',
    "    <Text>你好</Text>",
    '    {ok && <Button tone="primary" label="好" onPress={() => go(a)} />}',
    "  </View>",
    ");",
  ].join("\n");
  const tree = jsxTree(source);
  assert.equal(tree.understood, true);
  const [view] = named(tree, "View");
  assert.equal(view.line, 3);
  assert.equal(view.props, ' style={{ gap: 8 }} title="a > b"');
  assert.deepEqual(outline(view.children), ["<Text>", { optional: ["<Button>"] }]);
  assert.equal(view.children[1].kind, "optional");
  const [button] = named(tree, "Button");
  assert.equal(button.line, 5);
  assert.equal(button.props, ' tone="primary" label="好" onPress={() => go(a)} ');
  assert.equal(named(tree, "Text")[0].line, 4);
});

test("片段是透明的；二选一的两边不同时在；逐项生成的算一个", () => {
  const source = [
    "const page = (",
    "  <>",
    "    <IconButton icon=\"X\" />",
    "    {a ? <One /> : b ? <Two /> : <Three />}",
    "    {wide ? null : (",
    "      <>",
    "        <Four />",
    "      </>",
    "    )}",
    "    {items.map((item) => (",
    "      <Button key={item} label={item} />",
    "    ))}",
    "    {items.map((item) => (item.ok ? <Five /> : <Six />))}",
    "    {items.some((item) => (item.ok ? item : null)) ? <Nine /> : <Ten />}",
    "  </>",
    ");",
  ].join("\n");
  const tree = jsxTree(source);
  assert.equal(tree.understood, true);
  assert.equal(tree.elements[0].name, "");
  assert.equal(tree.elements[0].line, 2);
  assert.deepEqual(outline(tree.elements[0].children), [
    "<IconButton>",
    { choice: [["<One>"], [{ choice: [["<Two>"], ["<Three>"]] }]] },
    { choice: [[], ["<>"]] },
    { each: ["<Button>"] },
    { each: [{ choice: [["<Five>"], ["<Six>"]] }] },
    { choice: [["<Nine>"], ["<Ten>"]] },
  ]);
  const [choice, other, each] = tree.elements[0].children.slice(1);
  assert.equal(choice.kind, "choice");
  assert.equal(other.kind, "choice");
  assert.equal(each.kind, "each");
  assert.equal(named(tree, "Four").length, 1);
});

test("放在属性里的也读：actions 里是并排的，leading 里二选一", () => {
  const source = [
    "<PaneHeader",
    "  actions={",
    "    <>",
    '      <IconButton icon="X" />',
    '      {wide ? null : <Button tone="primary" />}',
    "    </>",
    "  }",
    '  leading={edit ? <Button tone="ghost" /> : <Button tone="primary" />}',
    "/>",
  ].join("\n");
  const tree = jsxTree(source, { slots: ["actions", "leading"] });
  const [header] = named(tree, "PaneHeader");
  assert.equal(header.line, 1);
  assert.deepEqual(outline(header.slots.actions), ["<>"]);
  assert.deepEqual(outline(header.slots.actions[0].element.children), ["<IconButton>", { choice: [[], ["<Button>"]] }]);
  assert.deepEqual(outline(header.slots.leading), [{ choice: [["<Button>"], ["<Button>"]] }]);
  // Without asking for them, the props are not kept.
  assert.deepEqual(jsxTree(source).elements[0].slots, {});
});

test("标签前后的代码不被看错：除号、正则、字符串、模板、注释、泛型、比较", () => {
  const source = [
    "const ratio = 4 / 3;",
    "const half = (width: number): number => width / 2;",
    "const words = (text: string): string[] => text.split(/[,，\\s]+/u).filter(Boolean);",
    'const quote = "a <b> c </d>";',
    "const note = `ratio ${ratio < 2 ? '<' : '>'} end`;",
    "// <View>not here</View>",
    "/* <Text>nor here</Text> */",
    "const ids: Array<string> = [];",
    "const ref = useRef<HTMLDivElement>(null);",
    "const keyed = new Map<string, { done: boolean }>();",
    "const generic = <T,>(item: T) => item;",
    "const other = <T extends object>(item: T) => item;",
    "function pick<T extends object>(item: T): T {",
    "  return item;",
    "}",
    "if (ids.length < 3 && ratio > 1) {",
    "  body = <View label=\"a > b\" note={'x </View> y'} count={ids.length < 3 ? 1 : 2}>x{1 < 2 ? \"y\" : \"z\"}</View>;", 
    "}",
  ].join("\n");
  const tree = jsxTree(source);
  assert.equal(tree.understood, true);
  assert.deepEqual(tree.elements.map((element) => element.name), ["View"]);
  const [view] = named(tree, "View");
  assert.equal(view.line, 17);
  assert.match(view.props, /label="a > b"/);
  assert.match(view.props, /note=\{'x <\/View> y'\}/);
  assert.match(view.props, /ids\.length < 3 \? 1 : 2/);
});

test("标签名后面给了类型的也读得平：那段类型不算属性，嵌套的、带 => 的、带字符串的都对得上", () => {
  const source = [
    "const page = (",
    "  <>",
    "    <SettingsSelect<DshSource>",
    '      label="优先使用"',
    "      onValueChange={prefer}",
    "    />",
    "    <Picker<Record<string, number[]>> options={many} />",
    "    <Grid<(item: Item) => string> render={cell} />",
    '    <Choice<"a" | "b"> value={one} />',
    "    <Select<DshSource> value={now}>",
    "      {label ? <Text>{label}</Text> : null}",
    "    </Select>",
    "  </>",
    ");",
  ].join("\n");
  const tree = jsxTree(source);
  assert.equal(tree.understood, true);
  assert.deepEqual(tree.elements.map((element) => element.name), ["", "SettingsSelect", "Picker", "Grid", "Choice", "Select", "Text"]);
  const [select] = named(tree, "SettingsSelect");
  assert.equal(select.line, 3);
  assert.equal(select.props, ["", '      label="优先使用"', "      onValueChange={prefer}", "    "].join("\n"));
  assert.deepEqual(outline(named(tree, "Select")[0].children), [{ choice: [["<Text>"], []] }]);
});

test("读不平的文件说出来：哪里、为什么；对不上、没闭合、字符串没收尾", () => {
  const mismatch = jsxTree("const a = (\n  <View>\n    <Text>x</Text>\n  </Card>\n);\n");
  assert.equal(mismatch.understood, false);
  assert.equal(mismatch.lost[0].line, 4);
  assert.match(mismatch.lost[0].why, /等 <\/View>，读到 <\/Card>/);

  const open = jsxTree("const a = (\n  <View>\n    <Text>x</Text>\n);\nconst b = 2;\n");
  assert.equal(open.understood, false);
  assert.equal(open.lost[0].line, 5);
  assert.match(open.lost[0].why, /没有闭合/);

  const fragment = jsxTree("const a = (\n  <>\n    <Text>x</Text>\n);\n");
  assert.equal(fragment.understood, false);
  assert.match(fragment.lost[0].why, /<> 没有闭合/);

  const quote = jsxTree("const label = 'open\nconst next = 1;\n");
  assert.equal(quote.understood, false);
  assert.match(quote.lost[0].why, /字符串没有闭合/);

  const even = jsxTree("const a = 1;\nconst b = `x ${a} y`;\n");
  assert.equal(even.understood, true);
  assert.deepEqual(even.lost, []);
});
