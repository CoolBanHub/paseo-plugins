import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHIP_FLOOR,
  CHIP_GAP,
  CHIP_GAP_AFTER,
  FOLD_CHIP_WIDTH,
  HASH_COL_MAX,
  HASH_COL_MIN,
  chipBudget,
  chipFit,
  chipRoom,
  chipsThatFit,
  fitColumn,
  hashColumnWidth,
  longest,
  metricsFor,
  monoAdvance,
} from "../client/metrics.ts";

const sizes = (density: "standard" | "compact") => metricsFor({ phone: false, density });

test("两档密度都取组件库的字号：标准 13/12/11、行高 36，紧凑 12/11/11、行高 28", () => {
  const standard = sizes("standard");
  assert.equal(standard.text, 13);
  assert.equal(standard.meta, 12);
  assert.equal(standard.label, 11);
  assert.equal(standard.mono, 12);
  assert.equal(standard.row, 36);

  const compact = sizes("compact");
  assert.equal(compact.text, 12);
  assert.equal(compact.meta, 11);
  assert.equal(compact.label, 11);
  assert.equal(compact.mono, 11);
  assert.equal(compact.row, 28);
  assert.ok(compact.row < standard.row, "紧凑档的行更矮");
});

test("没有半号，给人看的字不低于 11", () => {
  for (const phone of [false, true]) {
    for (const density of ["standard", "compact"] as const) {
      const m = metricsFor({ phone, density });
      for (const [name, value] of Object.entries(m)) {
        if (typeof value !== "number") continue;
        assert.ok(Number.isInteger(value), `${name} 是整数：${value}`);
      }
      for (const name of ["text", "meta", "label", "mono"] as const) {
        assert.ok(m[name] >= 11, `${name} 不低于 11：${m[name]}`);
      }
    }
  }
});

test("手机布局用标准档的字号，行更高好放两行字", () => {
  const phone = metricsFor({ phone: true, density: "compact" });
  const compact = sizes("compact");
  assert.equal(phone.text, sizes("standard").text, "手机上不因紧凑档缩小正文");
  assert.equal(phone.mono, sizes("standard").mono);
  assert.ok(phone.row > compact.row + 12);
  assert.ok(phone.box >= compact.box, "手指点的勾选框不更小");
});

test("哈希列的默认宽度装得下最长的缩写，10 位的不再折行", () => {
  const hashes = ["2ae77ada9e", "6cec68e772", "1cd491b2bd"];
  for (const density of ["standard", "compact"] as const) {
    const m = sizes(density);
    const width = hashColumnWidth(hashes, m);
    assert.ok(width >= fitColumn(longest(hashes), m.mono), `${density}：列宽不小于十个等宽字符`);
    assert.ok(width <= HASH_COL_MAX);
  }
});

test("哈希列宽度的上下限：空列表取最小值，过长的缩写封顶", () => {
  const m = sizes("standard");
  assert.equal(hashColumnWidth([], m), HASH_COL_MIN);
  assert.equal(hashColumnWidth([""], m), HASH_COL_MIN);
  assert.equal(hashColumnWidth(["a".repeat(60)], m), HASH_COL_MAX);
});

test("缩写越长列越宽；时间列装得下 MM-DD HH:mm", () => {
  const m = sizes("standard");
  const seven = hashColumnWidth(["1234567"], m);
  const twelve = hashColumnWidth(["1234567890ab"], m);
  assert.ok(twelve > seven);
  assert.ok(hashColumnWidth(["1234567"], m) >= HASH_COL_MIN);
  assert.equal(fitColumn("12-11 20:40", m.mono), Math.ceil(11 * monoAdvance(m.mono)) + 20);
  assert.equal(monoAdvance(12), 7.2);
});

test("longest 取字符数最多的一个", () => {
  assert.equal(longest([]), "");
  assert.equal(longest(["ab", "abcde", "x"]), "abcde");
  assert.equal(longest(["标签", "ab"]), "标签", "按字符数而不是字节");
});

test("引用徽章：放得下的整块显示，放不下的从末尾折成「+N」，第一块再窄也留着", () => {
  // 1280 宽的窗口里，说明那一行约 335 宽；徽章最多占它的 45%。
  assert.equal(chipBudget(335), 151);
  assert.equal(chipsThatFit([46, 52], chipBudget(335)), 2, "HEAD 和 main 都短，都显示");
  assert.equal(chipsThatFit([84, 96], chipBudget(335)), 1, "origin/main 之后放不下 origin/HEAD 和「+N」");
  assert.equal(chipsThatFit([84, 96, 46], chipBudget(640)), 3, "行宽了三块都放得下");
  assert.equal(chipsThatFit([136], 126), 1, "第一块比份额还宽也留着");
  assert.equal(chipsThatFit([200, 40, 40], 50), 1);
  assert.equal(chipsThatFit([], 100), 0);
  assert.equal(FOLD_CHIP_WIDTH, 24, "「+N」按内边距加两个等宽字符估");
});

test("手机行的第二行：哈希、作者、时间先占位，徽章用剩下的，但不低于下限", () => {
  // 第二行 301 宽；哈希 72、作者 54、时间 42，中间两道 6 的间隔，徽章和它们之间还有一道。
  const after = 72 + 54 + 42 + 2 * 6;
  assert.equal(chipRoom(301), chipBudget(301), "后面没有别的时还是份额");
  assert.equal(chipRoom(301, after), 301 - after - CHIP_GAP_AFTER, "徽章只占剩下的 115");
  assert.equal(chipRoom(301, 301 - 10), CHIP_FLOOR, "再挤也留下 64");
  assert.ok(chipRoom(301, after) >= CHIP_FLOOR);
});

test("放不下时：已被自己的上限截短的长徽章再让；本来完整的徽章不让，由跟在后面的让", () => {
  assert.equal(chipFit([88], 115, 0), "fits", "chore/deps 放得下");
  assert.equal(chipFit([136], 115, 0), "shorten", "origin/feature/legacy-api 本来就截短了，再短一点");
  assert.equal(chipFit([136], 115, CHIP_GAP + FOLD_CHIP_WIDTH), "shorten", "后面跟着「+N」也一样");
  assert.equal(chipFit([93], 115, CHIP_GAP + FOLD_CHIP_WIDTH), "crowded", "origin/main 加「+N」差几像素：不让");
  assert.equal(chipFit([93, 95], 115, 0), "crowded", "折叠后本不该剩两块；剩了就是放不下，也不裁");
});
