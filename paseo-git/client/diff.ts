/**
 * The lines of a unified diff as the viewer draws them (client/DiffView.tsx).
 */

export type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "add"; text: string; newLine: number }
  | { kind: "del"; text: string; oldLine: number }
  | { kind: "context"; text: string; oldLine: number; newLine: number };

/**
 * Everything before the first hunk is git's word about the file — `diff --git`,
 * `index`, the `---`/`+++` pair, `new file mode`, a rename's paths — and none of
 * it is content. An empty patch (an untracked file has one) is no line at all,
 * and the newline git ends its output with is not one either: the viewer says
 * there is no text difference exactly when this returns nothing.
 */
export function parseUnifiedDiff(text: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("@@")) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldLine = Number.parseInt(match[1] ?? "0", 10);
        newLine = Number.parseInt(match[2] ?? "0", 10);
      }
      lines.push({ kind: "hunk", text: raw });
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.length === 0 || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      lines.push({ kind: "add", text: raw.slice(1), newLine: newLine++ });
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "del", text: raw.slice(1), oldLine: oldLine++ });
    } else {
      const body = raw.startsWith(" ") ? raw.slice(1) : raw;
      lines.push({ kind: "context", text: body, oldLine: oldLine++, newLine: newLine++ });
    }
  }
  return lines;
}
