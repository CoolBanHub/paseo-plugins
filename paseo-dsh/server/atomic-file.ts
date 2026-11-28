import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Replace `file` with `content` in one step.
 *
 * Every connection rewrites the dsh patch files while the processes spawned
 * for other connections are still reading them. A plain write empties the
 * file first, and a reader that lands in that gap sees an empty patch — dsh
 * then refuses to start ("must be a top-level YAML array of loader patch
 * entries"). Renaming a fully written sibling into place leaves every reader
 * with either the previous or the next complete file.
 */
export function writeFileAtomic(file: string, content: string | Uint8Array, options?: { mode?: number }): void {
  const temporaryFile = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryFile, content, options);
    renameSync(temporaryFile, file);
  } catch (error) {
    rmSync(temporaryFile, { force: true });
    throw error;
  }
}
