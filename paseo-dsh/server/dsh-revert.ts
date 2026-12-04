import type {
  ProviderConnection,
  ProviderConnectRequest,
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
  ProviderPrompt,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { describeRevertedFiles, type DshRevertRegistry } from "./dsh-acp.ts";
import { isDshPromptEcho } from "./dsh-events.ts";

/**
 * Paseo's native session revert for dsh.
 *
 * Paseo shows its rewind entry point on every user message once the session
 * offers the `session.revert.*` capabilities, and answers it with a
 * `session.revert` input carrying the token of the row the user rewound to.
 * For dsh that token is the message's own id inside dsh, so the work happens
 * where that id means something: in the dsh process hosting the session. The
 * connector registers a revert target per live dsh session (see
 * DshRevertRegistry); this wrapper finds it, hands over the token and reports
 * the outcome.
 *
 * Paseo does the rest itself: after a conversation rewind it closes and
 * reopens the provider with history replay (which reads the rewound log) and
 * puts the rewound message back into the composer.
 *
 * Two ids have to be bridged for that:
 * - Paseo's session id, which the input names, against the dsh session id the
 *   registry is keyed by.
 * - The prompt Paseo submitted, which it records under its own
 *   `clientMessageId`, against the message dsh created for it. The bridge
 *   mirrors each prompt's dsh id (see promptEchoUpdate in dsh-events.ts);
 *   the echo is folded into the submitted row as its provider message id,
 *   which is what Paseo sends back as the rewind target of a live prompt.
 */

const REVERT_CAPABILITIES = [
  "session.revert.conversation",
  "session.revert.files",
  "session.revert.both",
];

/** The longest text the bridge mirror carries (see its `cap`). */
const MIRRORED_TEXT_MAX = 20_000;

function withRevertCapabilities(capabilities: readonly string[]): readonly string[] {
  return [...capabilities, ...REVERT_CAPABILITIES.filter((capability) => !capabilities.includes(capability))];
}

/** The text Paseo recorded for a submitted message prompt, as its own row shows it. */
function submittedText(prompt: ProviderPrompt): string | undefined {
  if (prompt.input.type !== "message") return undefined;
  return prompt.input.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/**
 * Whitespace-insensitive comparison key. dsh stores a prompt's text parts the
 * same way Paseo's row joins them, but drops the empty ones.
 */
function echoKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MIRRORED_TEXT_MAX);
}

/** Whether a mirrored prompt text names a submitted prompt. */
function isEchoOf(submitted: string, echoed: string): boolean {
  if (submitted === echoed) return true;
  // A mirrored text near the mirror's length limit is a truncated prefix.
  return echoed.length >= MIRRORED_TEXT_MAX - 1_000 && submitted.startsWith(echoed);
}

function persistedDshSessionId(persistence: ProviderPersistence | undefined): string | undefined {
  const data = persistence?.data;
  const sessionId = data && typeof data === "object" && !Array.isArray(data)
    ? (data as { sessionId?: unknown }).sessionId
    : undefined;
  return typeof sessionId === "string" ? sessionId : undefined;
}

type RevertInput = Extract<ProviderInput, { type: "session.revert" }>;

/** Wrap the provider so Paseo's rewind entry point reaches the connector that owns the dsh session. */
export function withDshRevert(
  provider: ProviderRegistration,
  targets: DshRevertRegistry,
): ProviderRegistration {
  return {
    ...provider,
    async connect(request: ProviderConnectRequest): Promise<ProviderConnection> {
      const connection = await provider.connect(request);
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent): void => {
        for (const listener of listeners) listener(event);
      };
      // Paseo session id -> dsh session id, learned from the persistence the
      // adapter reports when a session opens.
      const dshSessions = new Map<string, string>();
      // Submitted prompts still waiting for dsh's echo, per Paseo session.
      const pendingPrompts = new Map<string, Array<{ clientMessageId: string; text: string }>>();
      // File results of a combined rewind, shown once the replay replaced the timeline.
      const postReplayNotices = new Map<string, { id: string; message: string }>();

      /** Give the row Paseo recorded for a prompt the id dsh assigned to it: that row's rewind anchor. */
      const foldPromptEcho = (event: Extract<ProviderEvent, { type: "timeline.item" }>): void => {
        const echoed = event.item;
        if (echoed.type !== "user_message" || typeof echoed.messageId !== "string") return;
        const pending = pendingPrompts.get(event.sessionId) ?? [];
        const key = echoKey(echoed.text);
        const index = pending.findIndex((entry) => isEchoOf(echoKey(entry.text), key));
        // A prompt Paseo did not submit through this connection has no row to
        // fold into; the echo must not render as a duplicate message.
        if (index < 0) return;
        const [prompt] = pending.splice(index, 1);
        emit({
          type: "timeline.item",
          sessionId: event.sessionId,
          item: {
            type: "user_message",
            id: echoed.messageId,
            messageId: echoed.messageId,
            clientMessageId: prompt.clientMessageId,
            text: prompt.text,
            revertToken: echoed.messageId,
          },
        });
      };

      const unsubscribe = connection.onEvent((event) => {
        if (event.type === "session.opened") {
          const dshSessionId = persistedDshSessionId(event.persistence);
          if (dshSessionId) dshSessions.set(event.sessionId, dshSessionId);
          emit({ ...event, capabilities: withRevertCapabilities(event.capabilities) });
          return;
        }
        if (event.type === "session.persistence") {
          const dshSessionId = persistedDshSessionId(event.persistence);
          if (dshSessionId) dshSessions.set(event.sessionId, dshSessionId);
        } else if (event.type === "session.closed" || event.type === "session.runtime_failed") {
          dshSessions.delete(event.sessionId);
          pendingPrompts.delete(event.sessionId);
        } else if (event.type === "session.prompt_result" && event.result.type === "failed") {
          // A prompt dsh never admitted gets no echo; stop waiting for one.
          const pending = pendingPrompts.get(event.sessionId);
          const index = pending?.findIndex((entry) => entry.clientMessageId === event.clientMessageId) ?? -1;
          if (pending && index >= 0) pending.splice(index, 1);
        } else if (event.type === "timeline.item" && isDshPromptEcho(event.item)) {
          foldPromptEcho(event);
          return;
        } else if (event.type === "session.ready") {
          const dshSessionId = dshSessions.get(event.sessionId);
          const notice = dshSessionId ? postReplayNotices.get(dshSessionId) : undefined;
          if (dshSessionId && notice) {
            postReplayNotices.delete(dshSessionId);
            emit({
              type: "timeline.item",
              sessionId: event.sessionId,
              item: { type: "notification", id: notice.id, level: "info", message: notice.message },
            });
          }
        }
        emit(event);
      });

      const revert = async (input: RevertInput): Promise<void> => {
        const fail = (message: string): void => {
          emit({ type: "request.failed", requestId: input.requestId, error: { message } });
        };
        const dshSessionId = dshSessions.get(input.sessionId);
        const target = dshSessionId === undefined ? undefined : targets.get(dshSessionId);
        if (!dshSessionId || !target) {
          fail("dsh 会话当前未连接，无法回退；请重新打开该会话后重试");
          return;
        }
        if (typeof input.token !== "string" || !input.token) {
          fail("找不到要回退的消息，请重新打开会话后重试");
          return;
        }
        try {
          if (input.scope === "files") {
            const files = target.revertFiles(await target.locate(input.token));
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: {
                type: "notification",
                id: `dsh:revert-files:${input.requestId}`,
                level: files.undone.length ? "info" : "warning",
                message: `文件回退：${describeRevertedFiles(files)}`,
              },
            });
          } else {
            const rewind = await target.withdraw(input.token);
            if (input.scope === "both") {
              // Paseo replaces the timeline with the replayed log next; the
              // file result only survives by riding on that replay.
              const files = rewind.cut >= 0
                ? describeRevertedFiles(target.revertFiles(rewind.cut))
                : "未执行，dsh 未返回这条消息的位置";
              postReplayNotices.set(dshSessionId, {
                id: `dsh:revert-files:${input.requestId}`,
                message: `文件回退：${files}`,
              });
            }
          }
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
      };

      return {
        get version() {
          return connection.version;
        },
        get capabilities() {
          return withRevertCapabilities(connection.capabilities);
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async send(input: ProviderInput) {
          if (input.type === "session.revert") {
            await revert(input);
            return;
          }
          if (input.type === "session.prompt") {
            const text = submittedText(input.prompt);
            // The send below stays open for the prompt's whole turn, so the
            // prompt waits for its echo before it yields.
            if (text !== undefined) {
              let pending = pendingPrompts.get(input.sessionId);
              if (!pending) pendingPrompts.set(input.sessionId, (pending = []));
              pending.push({ clientMessageId: input.prompt.clientMessageId, text });
            }
          }
          await connection.send(input);
        },
        async close() {
          unsubscribe();
          listeners.clear();
          dshSessions.clear();
          pendingPrompts.clear();
          postReplayNotices.clear();
          await connection.close();
        },
      };
    },
  };
}
