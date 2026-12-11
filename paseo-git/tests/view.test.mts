import assert from "node:assert/strict";
import { test } from "node:test";
import { DENSITIES, DENSITY_LABELS, gitViewSettings, gitViewValuesSchema } from "../shared/view.ts";

test("密度是按设备保存的视图设置，缺省标准", () => {
  assert.equal(gitViewSettings.scope, "device", "同一台设备上的面板共用，不属于仓库");
  assert.equal(gitViewSettings.id, "git_manager_view");
  assert.deepEqual(gitViewValuesSchema.parse({}), { density: "standard" });
});

test("密度只有标准和紧凑两档，各有一个中文名", () => {
  assert.deepEqual([...DENSITIES], ["standard", "compact"]);
  for (const density of DENSITIES) {
    assert.ok(DENSITY_LABELS[density].length > 0);
    assert.deepEqual(gitViewValuesSchema.parse({ density }), { density });
  }
  assert.equal(gitViewValuesSchema.safeParse({ density: "dense" }).success, false);
  assert.equal(gitViewValuesSchema.safeParse({ density: 3 }).success, false);
});
