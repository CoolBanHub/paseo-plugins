import { useState } from "react";
import { Text, View } from "react-native";
import type { LarkBotProviderInfo, LarkBotStatus } from "../shared/contracts.ts";
import type { ChatBinding } from "../shared/settings.ts";
import { Button, ConfirmButton, Dialog, DialogFooter, Notice, useKit, type } from "./kit";
import { bindingFacts, removalNotes, type Outcome } from "./store.ts";

/**
 * 「移除会话」: what taking the chat away means, said before it happens. The
 * way in from its row on the list and the one on its own page both end here.
 * The button at the bottom left takes it away on the usual second press;
 * 「取消」 leaves everything as it was.
 */
export function RemoveChatDialog({
  binding,
  providers,
  status,
  onClose,
  onRemove,
}: {
  binding: ChatBinding;
  providers: LarkBotProviderInfo[];
  /** What the bot has going on, for what this chat still has; null until it was read. */
  status: LarkBotStatus | null;
  onClose(): void;
  /** Takes the chat away; resolves once its save has run. */
  onRemove(chatId: string): Promise<Outcome>;
}) {
  const c = useKit();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const facts = bindingFacts(binding, providers);

  const remove = async () => {
    // A chat that is taken away takes the dialog with it: only a failure is shown here.
    if (pending) return;
    setPending(true);
    setFailure(null);
    try {
      const outcome = await onRemove(binding.chatId);
      if (!outcome.ok) setFailure(`没有移除：${outcome.error}`);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="移除会话"
      icon="Trash2"
      footer={(close) => (
        <DialogFooter
          leading={
            <ConfirmButton
              label="移除"
              confirmLabel="确认移除"
              disabled={pending}
              busy={pending}
              onConfirm={() => {
                void remove();
              }}
            />
          }
        >
          <Button tone="ghost" label="取消" onPress={close} disabled={pending} />
        </DialogFooter>
      )}
    >
      <View style={{ gap: 12 }}>
        <View style={{ gap: 2 }}>
          <Text numberOfLines={2} style={{ ...type.heading, color: c.text }}>
            {binding.chatName || "未命名会话"}
          </Text>
          <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
            {`${binding.chatId} · ${facts.provider}${facts.model ? ` · ${facts.model}` : ""}`}
          </Text>
        </View>
        <View style={{ gap: 8 }}>
          <Text style={{ ...type.body, color: c.text }}>
            移除后，这个会话里的 @ 和消息不再被处理，它的模型、提示词、@ 名单和问题跟踪设置也会一并移除。
          </Text>
          <Text style={{ ...type.body, color: c.text }}>飞书里的群、已有的智能体会话和跟踪表不会被删除。</Text>
          {removalNotes(status, binding.chatId).map((note) => (
            <Text key={note} style={{ ...type.body, color: c.text }}>
              {note}
            </Text>
          ))}
        </View>
        {failure ? (
          <Notice tone="danger" action={<Button size="sm" label="重试" onPress={() => void remove()} />}>
            {failure}
          </Notice>
        ) : null}
      </View>
    </Dialog>
  );
}
