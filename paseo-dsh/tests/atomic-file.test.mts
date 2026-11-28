import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../server/atomic-file.ts";

test("writeFileAtomic replaces the content, keeps the mode and leaves no temporary file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-atomic-file-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "web-models.patch.yml");

  writeFileAtomic(file, "- id: llm-pi-ai\n", { mode: 0o600 });
  writeFileAtomic(file, "- id: llm-pi-ai\n  config: {}\n", { mode: 0o600 });

  assert.equal(readFileSync(file, "utf8"), "- id: llm-pi-ai\n  config: {}\n");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["web-models.patch.yml"]);
});
