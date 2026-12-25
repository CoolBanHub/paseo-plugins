import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMessageResource } from "../server/media.ts";

describe("downloadMessageResource", () => {
  it("downloads into /tmp so lark-cli accepts the output path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-media-test-"));
    const cli = join(dir, "fake-lark-cli");
    const allowedRoot = process.platform === "win32" ? tmpdir() : "/tmp";
    writeFileSync(
      cli,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const output = args[args.indexOf("--output") + 1];
if (!output.startsWith(${JSON.stringify(allowedRoot)})) {
  console.log(JSON.stringify({ ok: false, error: { message: "unsafe output path" } }));
  process.exit(2);
}
fs.writeFileSync(output, Buffer.from("png-bytes"));
console.log(JSON.stringify({ ok: true }));
`,
    );
    chmodSync(cli, 0o755);
    try {
      const result = await downloadMessageResource({
        cliPath: cli,
        messageId: "om_x",
        fileKey: "img_x",
        type: "image",
      });
      assert.equal(result.bytes.toString(), "png-bytes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
