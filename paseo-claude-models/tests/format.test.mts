import assert from "node:assert/strict";
import { test } from "node:test";
import { formatWindow } from "../client/format.ts";
import { RAIL_WIDTH, WIDE_MIN_WIDTH, layoutX, rowWraps } from "../client/layout.ts";

test("context windows read in the largest unit that divides them", () => {
  assert.equal(formatWindow(1_000_000), "1M 窗口");
  assert.equal(formatWindow(204_800), "200k 窗口");
  assert.equal(formatWindow(262_144), "256k 窗口");
  // 200000 is not a multiple of 1024 but is of 1000.
  assert.equal(formatWindow(200_000), "200k 窗口");
  assert.equal(formatWindow(4096), "4k 窗口");
  assert.equal(formatWindow(123_457), "123457 窗口");
});

test("only a pane too narrow for one row folds its model rows", () => {
  assert.equal(rowWraps(390), true);
  assert.equal(rowWraps(559), true);
  assert.equal(rowWraps(560), false);
  assert.equal(rowWraps(1000), false);
  // A 1280 window leaves the list a header's worth of room beside the rail.
  assert.ok(1280 - 320 - RAIL_WIDTH > 560);
});

test("a chip's position is read from the event itself, not from the event after React Native recycles it", () => {
  assert.equal(layoutX({ nativeEvent: { layout: { x: 42 } } }), 42);
  assert.equal(layoutX({ nativeEvent: { layout: { x: 0 } } }), 0);
  // A state updater runs after the handler; by then the event carries no layout.
  assert.equal(layoutX({ nativeEvent: null }), null);
  assert.equal(layoutX(null), null);
});
