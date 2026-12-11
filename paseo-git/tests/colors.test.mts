import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS_COLORS, inkOn } from "../client/colors.ts";

const luminance = (hex: string) => {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((at) => channel(Number.parseInt(hex.slice(at, at + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

test("状态字母压在 IDEA 的状态色上看得清：黑白里取对比度高的那个，都过 4.5:1", () => {
  for (const color of Object.values(STATUS_COLORS)) {
    const ink = inkOn(color);
    assert.ok(contrast(ink, color) >= 4.5, `${color} 上的 ${ink} 只有 ${contrast(ink, color).toFixed(2)}:1`);
  }
});

test("偏亮的状态色配黑字，偏暗的配白字；白色在改名文件的橄榄色上不够", () => {
  assert.equal(inkOn(STATUS_COLORS.renamed), "#000000");
  assert.equal(inkOn(STATUS_COLORS.modified), "#000000");
  assert.equal(inkOn(STATUS_COLORS.deleted), "#ffffff");
  assert.ok(contrast("#ffffff", STATUS_COLORS.renamed) < 4.5);
});
