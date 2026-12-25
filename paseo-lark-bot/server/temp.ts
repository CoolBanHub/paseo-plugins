import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Create a temp directory that lark-cli is allowed to read and write.
 *
 * lark-cli restricts file paths to its cwd, /tmp, and ~/files. On macOS,
 * os.tmpdir() points at /var/folders, so downloads there are rejected and
 * uploads staged there cannot be opened.
 */
export function larkCliTempDir(prefix: string): string {
  if (process.platform !== "win32") {
    try {
      return mkdtempSync(join("/tmp", prefix));
    } catch {
      // Fall back to the platform temp dir when /tmp is unavailable.
    }
  }
  return mkdtempSync(join(tmpdir(), prefix));
}
