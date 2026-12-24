/**
 * What one model request used, as a tap read it off the provider's output.
 * Every count is what that request alone used; `decodeMs` is how long the
 * model spent generating it. A provider reports what it reports, so any of
 * these may be missing.
 */
export interface UsageCounts {
  /** Input tokens that were not served from the prompt cache. */
  input?: number;
  /** Input tokens read from the prompt cache. */
  cacheRead?: number;
  /** Input tokens written to the prompt cache. */
  cacheWrite?: number;
  /** Output tokens, thinking included. */
  output?: number;
  /** Output tokens that were thinking (Codex reports them apart). */
  reasoning?: number;
  /** From the model's first generated frame to its last, while this request ran. */
  decodeMs?: number;
}

/** One message of a provider's output stream, as parsed JSON. */
export type StreamMessage = Record<string, unknown>;
