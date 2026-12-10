import assert from "node:assert/strict";
import { test } from "node:test";
import { formatWindow } from "../client/format.ts";
import { LIST_WIDTH, WIDE_MIN_WIDTH, stacksHeader } from "../client/layout.ts";

test("context windows read in the largest unit that divides them", () => {
  assert.equal(formatWindow(1_000_000), "1M 窗口");
  assert.equal(formatWindow(204_800), "200k 窗口");
  assert.equal(formatWindow(262_144), "256k 窗口");
  // 200000 is not a multiple of 1024 but is of 1000.
  assert.equal(formatWindow(200_000), "200k 窗口");
  assert.equal(formatWindow(4096), "4k 窗口");
  assert.equal(formatWindow(123_457), "123457 窗口");
});

test("only a pane too narrow for one row folds its header", () => {
  assert.equal(stacksHeader(390), true);
  assert.equal(stacksHeader(559), true);
  assert.equal(stacksHeader(560), false);
  assert.equal(stacksHeader(1000), false);
  // The list leaves the split panes a header's worth of room.
  assert.ok(WIDE_MIN_WIDTH - LIST_WIDTH > 560);
});
