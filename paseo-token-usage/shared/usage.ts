import { z } from "zod";

/**
 * The token usage row, shared by the daemon side that writes it and the
 * client that draws it: what the tap reports, what a timeline row keeps, and
 * the row's wording.
 */

/** The built-in providers whose sessions get token usage rows. */
export const TOKEN_USAGE_PROVIDERS = ["claude", "codex"] as const;
export type TokenUsageProvider = (typeof TOKEN_USAGE_PROVIDERS)[number];

const providerSchema = z.enum(TOKEN_USAGE_PROVIDERS);

export function isTokenUsageProvider(value: unknown): value is TokenUsageProvider {
  return providerSchema.safeParse(value).success;
}

/** Timeline rows this plugin writes, by kind and by the shape of their data. */
export const TOKEN_USAGE_ITEM_KIND = "token-usage";
export const TOKEN_USAGE_ITEM_VERSION = 1;

const count = z.number().int().nonnegative();

/**
 * What one model request used, as the tap read it off the provider's output.
 * Every count is what that request alone used; `decodeMs` is how long the
 * model spent generating it.
 */
export const usageCountsSchema = z.object({
  /** Input tokens that were not served from the prompt cache. */
  input: count.optional(),
  /** Input tokens read from the prompt cache. */
  cacheRead: count.optional(),
  /** Input tokens written to the prompt cache. */
  cacheWrite: count.optional(),
  /** Output tokens, thinking included. */
  output: count.optional(),
  /** Output tokens that were thinking (Codex reports them apart). */
  reasoning: count.optional(),
  /** From the model's first generated frame to its last, while this request ran. */
  decodeMs: count.optional(),
});
export type UsageCounts = z.infer<typeof usageCountsSchema>;

/** What the tap writes to the plugin's socket: one of these per model request, as one JSON line. */
export const usageRecordSchema = usageCountsSchema.extend({
  v: z.literal(1),
  provider: providerSchema,
  /** The Paseo agent whose session the tap sits in. */
  agentId: z.string().min(1).max(128),
  /** Which tap process wrote the record: its pid and start time. */
  tap: z.string().regex(/^[0-9]+\.[0-9a-z]{1,16}$/),
  /** Counts up within one tap process. */
  seq: z.number().int().positive(),
});
export type UsageRecord = z.infer<typeof usageRecordSchema>;

/** What a timeline row keeps: the counts and the provider whose session they came from. */
export const tokenUsageItemDataSchema = usageCountsSchema.extend({
  provider: providerSchema,
});
export type TokenUsageItemData = z.infer<typeof tokenUsageItemDataSchema>;

/** The id of the timeline row a record becomes. Tap and sequence number name a record, so a row is never written twice. */
export function usageItemId(record: UsageRecord): string {
  return `token-usage:${record.tap}:${record.seq}`;
}

/** 999 → "999", 1000 → "1k", 45678 → "46k": the form ZCode's and dsh's rows use. */
export function formatTokenCount(value: number): string {
  if (value < 1000) return String(value);
  const scaled = value / 1000;
  return `${scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10}k`;
}

/**
 * Ceiling for one request's generation rate. A provider that flushes a whole
 * response in one burst makes the frames look simultaneous; any figure above
 * the ceiling is that, not throughput, and is left out instead of reported.
 */
const MAX_PLAUSIBLE_TPS = 1000;

/**
 * Shortest window a rate is read from. A few tokens between two frames a
 * few milliseconds apart give a number that is large and means nothing.
 */
const MIN_DECODE_MS = 100;

/**
 * Generation throughput of one request: its output tokens over the time it
 * spent generating them, the same decode-only measure ZCode's and dsh's rows
 * use. A request without a usable window has none.
 */
export function decodeTokPerSec(outputTokens: number | undefined, decodeMs: number | undefined): number | undefined {
  if (outputTokens === undefined || outputTokens <= 0 || decodeMs === undefined || decodeMs < MIN_DECODE_MS) {
    return undefined;
  }
  const tps = outputTokens / (decodeMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_PLAUSIBLE_TPS) return undefined;
  return tps;
}

export function formatTokPerSec(tps: number): string {
  return `${tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10} tok/s`;
}

/** The row's text, in the form ZCode's and dsh's rows use. */
export function tokenUsageMessage(data: TokenUsageItemData): string {
  const parts: string[] = [];
  if (data.input !== undefined) parts.push(`输入 ${formatTokenCount(data.input)}`);
  if (data.cacheRead !== undefined) parts.push(`缓存读 ${formatTokenCount(data.cacheRead)}`);
  // Every Claude request writes to the cache at times and reads from it at
  // others; a zero write is the usual case, not news.
  if (data.cacheWrite !== undefined && data.cacheWrite > 0) {
    parts.push(`缓存写 ${formatTokenCount(data.cacheWrite)}`);
  }
  if (data.output !== undefined) parts.push(`输出 ${formatTokenCount(data.output)}`);
  if (data.reasoning !== undefined && data.reasoning > 0) parts.push(`推理 ${formatTokenCount(data.reasoning)}`);
  const tps = decodeTokPerSec(data.output, data.decodeMs);
  if (tps !== undefined) parts.push(`速度 ${formatTokPerSec(tps)}`);
  return parts.length ? `Token 用量：${parts.join(" · ")}` : "Token 用量";
}
