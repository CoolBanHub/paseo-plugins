import type {
  ProviderEvent,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";

const MAX_PLAUSIBLE_TPS = 1000;

function formatTokenCount(value: number): string {
  if (value < 1000) return String(value);
  const scaled = value / 1000;
  return `${scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10}k`;
}

function formatTokPerSec(tps: number): string {
  return `${tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10} tok/s`;
}

function count(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function decodeTokPerSec(
  outputTokens: number | undefined,
  decodeMs: number | undefined,
): number | undefined {
  if (outputTokens === undefined || outputTokens <= 0 || decodeMs === undefined || decodeMs <= 0) {
    return undefined;
  }
  const tps = outputTokens / (decodeMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_PLAUSIBLE_TPS) return undefined;
  return tps;
}

function hasTokenUsage(usage: ProviderUsage): boolean {
  return [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens].some(
    (value) => typeof value === "number" && value > 0,
  );
}

function usageKey(usage: ProviderUsage): string {
  return [
    usage.inputTokens ?? -1,
    usage.cachedInputTokens ?? -1,
    usage.outputTokens ?? -1,
  ].join("/");
}

export function formatUsageMessage(usage: ProviderUsage, speedTokPerSec?: number): string | undefined {
  const input = count(usage.inputTokens);
  const cached = count(usage.cachedInputTokens);
  const output = count(usage.outputTokens);
  const parts: string[] = [];
  if (input !== undefined) parts.push(`输入 ${formatTokenCount(input)}`);
  if (cached !== undefined) parts.push(`缓存读 ${formatTokenCount(cached)}`);
  if (output !== undefined) parts.push(`输出 ${formatTokenCount(output)}`);
  if (speedTokPerSec !== undefined) parts.push(`速度 ${formatTokPerSec(speedTokPerSec)}`);
  if (parts.length === 0) return undefined;
  return `Token 用量：${parts.join(" · ")}`;
}

interface TurnState {
  turnId: string;
  startedAt: number;
  decodeMs: number;
  windowStart?: number;
  lastContentAt?: number;
  usageKey?: string;
}

interface SessionState {
  active?: TurnState;
  lastCompleted?: TurnState;
}

function closeDecodeWindow(turn: TurnState): void {
  if (turn.windowStart !== undefined && turn.lastContentAt !== undefined) {
    const elapsed = turn.lastContentAt - turn.windowStart;
    if (elapsed > 0) turn.decodeMs += elapsed;
  }
  turn.windowStart = undefined;
  turn.lastContentAt = undefined;
}

function beginTurn(turnId: string, now: number): TurnState {
  return { turnId, startedAt: now, decodeMs: 0 };
}

/**
 * Turns the ACP adapter's observable events into one `Token 用量` row per
 * DevEco Code turn, with decode throughput measured from the first streamed
 * content chunk to the last one (or the turn's wall span when a reply arrives
 * in a single burst). The inner usage event still reaches Paseo for the context
 * meter; this only adds the visible accounting row dsh and ZCode show.
 */
export class DevecoUsageTracker {
  private readonly sessions = new Map<string, SessionState>();

  observe(event: ProviderEvent, now = Date.now()): ProviderEvent | undefined {
    if (event.type === "session.opened") {
      this.sessions.set(event.sessionId, {});
      return undefined;
    }
    if (event.type === "session.closed") {
      this.sessions.delete(event.sessionId);
      return undefined;
    }

    const state = this.sessions.get(this.sessionIdOf(event)) ?? {};
    if (event.type === "session.turn") {
      this.sessions.set(event.sessionId, state);
      if (event.state === "started") {
        state.active = beginTurn(event.turnId, now);
        state.lastCompleted = undefined;
        return undefined;
      }
      const turn = state.active?.turnId === event.turnId ? state.active : undefined;
      if (turn) {
        closeDecodeWindow(turn);
        state.lastCompleted = turn;
        state.active = undefined;
      }
      return undefined;
    }

    const active = state.active;
    if (event.type === "timeline.item") {
      if (!active) return undefined;
      const item = event.item;
      if (item.type === "assistant_message" || item.type === "reasoning") {
        if (active.windowStart === undefined) active.windowStart = now;
        active.lastContentAt = now;
      } else if (item.type === "tool_call") {
        // A tool call ends one model request's streaming window; the reply or
        // next tool call after the tool result starts a new window.
        closeDecodeWindow(active);
      }
      return undefined;
    }

    if (event.type === "session.usage") {
      const turn =
        event.turnId === undefined
          ? active ?? state.lastCompleted
          : active?.turnId === event.turnId
            ? active
            : state.lastCompleted?.turnId === event.turnId
              ? state.lastCompleted
              : undefined;
      if (!turn || !hasTokenUsage(event.usage)) return undefined;
      closeDecodeWindow(turn);
      const outputTokens = count(event.usage.outputTokens);
      const wallMs = Math.max(0, now - turn.startedAt);
      const speed =
        decodeTokPerSec(outputTokens, turn.decodeMs) ?? decodeTokPerSec(outputTokens, wallMs);
      const message = formatUsageMessage(event.usage, speed);
      if (!message) return undefined;

      const key = usageKey(event.usage);
      if (turn.usageKey === key) return undefined;
      turn.usageKey = key;
      const item: ProviderTimelineItem = {
        type: "notification",
        id: `deveco:${event.sessionId}:usage:${turn.turnId}`,
        level: "info",
        message,
      };
      return { type: "timeline.item", sessionId: event.sessionId, item };
    }

    return undefined;
  }

  private sessionIdOf(event: ProviderEvent): string {
    return "sessionId" in event ? event.sessionId : "";
  }
}
