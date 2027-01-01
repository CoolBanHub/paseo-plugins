import { DEFAULT_TITLE, FENCE_LANGUAGE, MAX_FRAGMENT_BYTES, MAX_TITLE_CHARS } from "../shared/protocol.ts";

/**
 * A `paseo-ui` fence as the host reads it: the fragment, and the title it
 * may declare on its first line. Pure, so the tests can load it in Node.
 */

export interface ParsedWidget {
  /** What the header above the widget says. */
  title: string;
  /** The HTML fragment the frame runs. */
  html: string;
}

/** The line that may open a fragment: a comment naming the fence, with `name="value"` pairs. */
const DIRECTIVE = new RegExp(`^\\s*<!--\\s*${FENCE_LANGUAGE}\\s+([^>]*?)-->[ \\t]*(?:\\r?\\n|$)`, "i");
const ATTRIBUTE = /([a-z][a-z-]*)\s*=\s*"([^"<>]*)"/gi;
const MARKUP = /<[^>]*>/g;

export function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A surrogate pair is one character of four bytes, not two of three.
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function cleanTitle(value: string): string {
  // No markup in a title, and no run of whitespace or newline to break the header's one line.
  const plain = value.replace(MARKUP, "").replace(/\s+/g, " ").trim();
  return plain.slice(0, MAX_TITLE_CHARS);
}

/**
 * The widget a fence holds, or null when the fence is not one: empty, or too
 * large to run. A directive only counts as the first line, and only whole;
 * anywhere else the same comment is just markup.
 */
export function parseWidget(code: string): ParsedWidget | null {
  if (utf8Length(code) > MAX_FRAGMENT_BYTES) return null;
  let html = code;
  let title = DEFAULT_TITLE;
  const directive = DIRECTIVE.exec(code);
  if (directive) {
    html = code.slice(directive[0].length);
    for (const match of directive[1].matchAll(ATTRIBUTE)) {
      if (match[1].toLowerCase() === "title" && cleanTitle(match[2])) title = cleanTitle(match[2]);
    }
  }
  // Whitespace alone is not a widget; the host then keeps the code block.
  if (!html.trim()) return null;
  return { title, html };
}

function fnv1a(text: string, seed: number): number {
  let hash = seed;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * The key a widget's saved state is kept under: the agent it belongs to and
 * its fragment, hashed. The same widget in the same conversation, drawn
 * again after a reload or a scroll, hashes the same; a fragment the model
 * changed is another widget, with no state of its own.
 */
export function widgetKey(agentId: string | undefined, code: string): string {
  const source = `${agentId ?? ""}\u0000${code}`;
  const forward = fnv1a(source, 0x811c9dc5);
  // A second pass from a different seed widens the 32 bits to a key that fits the store's shape.
  const backward = fnv1a(source, (forward ^ 0x9e3779b9) >>> 0);
  return forward.toString(16).padStart(8, "0") + backward.toString(16).padStart(8, "0");
}
