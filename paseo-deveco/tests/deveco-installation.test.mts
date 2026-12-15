import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDevecoInstallation } from "../server/installation.ts";

test("inspect reports a CLI version and skips unresolved launches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deveco-install-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "deveco");
  writeFileSync(script, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.2.6; else exit 2; fi\n');
  chmodSync(script, 0o755);

  const installation = createDevecoInstallation(async () => "0.2.6");
  const signal = new AbortController().signal;
  assert.deepEqual(
    await installation.inspect?.({
      launch: { command: "deveco", args: ["acp"], env: {}, resolved: false },
      signal,
    }),
    { status: "not_installed" },
  );
  assert.deepEqual(
    await installation.inspect?.({
      launch: { command: script, args: ["acp"], env: {}, resolved: true },
      signal,
    }),
    { status: "installed", version: "0.2.6" },
  );
});

test("update checks compare installed and published versions", async () => {
  let latest = "0.2.7";
  const installation = createDevecoInstallation(async () => latest);
  const signal = new AbortController().signal;
  const context = {
    launch: { command: "deveco", args: ["acp"], env: {}, resolved: true },
    signal,
  };

  assert.deepEqual(
    await installation.checkForUpdates?.({ ...context, installedVersion: "0.2.6" }),
    { status: "available", versions: ["0.2.7"] },
  );
  assert.deepEqual(
    await installation.checkForUpdates?.({ ...context, installedVersion: "0.2.7" }),
    { status: "current" },
  );
  assert.equal((await installation.checkForUpdates?.({ ...context, installedVersion: undefined }))?.status, "unknown");
  latest = "not-a-version";
  assert.equal((await installation.checkForUpdates?.({ ...context, installedVersion: "0.2.6" }))?.status, "unknown");
});
