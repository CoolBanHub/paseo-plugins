/** Minimal shape of timeline.refetch() entries returned by the daemon. */
export interface TimelineEntryLike {
  /** Paseo's id of the turn the item belongs to; absent on older hosts. */
  turnId?: string;
  item?: {
    type?: string;
    text?: string;
  };
}

/** Latest assistant text in a refetched timeline page, if any. */
export function lastAssistantText(entries: readonly TimelineEntryLike[] | undefined): string | null {
  for (let index = (entries?.length ?? 0) - 1; index >= 0; index -= 1) {
    const item = entries?.[index]?.item;
    if (item?.type === "assistant_message" && item.text?.trim()) return item.text.trim();
  }
  return null;
}

/**
 * The entries of the one turn `turnId` names, from a whole-turn refetch of the
 * timeline's tail. Null when there are none: a newer turn has begun since, or
 * the host pages by item and cannot say which turn an entry is from.
 */
export function turnEntries(
  entries: readonly TimelineEntryLike[] | undefined,
  turnId: string,
): TimelineEntryLike[] | null {
  if (!entries) return null;
  const own = entries.filter((entry) => entry.turnId === turnId);
  return own.length > 0 ? own : null;
}

/**
 * True when a person typed this turn in the Paseo client. Everything the
 * daemon delivers to an agent on its behalf — the result of a child agent it
 * is subscribed to, a peer agent's message — is projected as a tool call;
 * only a person's text is a user message. A typed turn is theirs and stays in
 * Paseo rather than being relayed to the chat.
 */
export function isTypedTurn(entries: readonly TimelineEntryLike[]): boolean {
  return entries.some((entry) => entry.item?.type === "user_message");
}
