import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Button, Dialog, DialogFooter, EmptyState, Hoverable, Icon, Notice, SearchField, Tag, radius, transition, useKit, type } from "./kit";
import type { AddableChat, Outcome } from "./store.ts";

/**
 * 「添加会话」: the chats the bot can see and no binding covers yet. Each
 * one is added by pressing it — that is the whole step — and its page opens
 * to pick the model.
 */
export function AddChatDialog({
  open,
  onClose,
  chats,
  loading,
  error,
  onRetry,
  /** Why nothing can be added right now, when so. */
  blocked,
  onAdd,
}: {
  open: boolean;
  onClose(): void;
  chats: readonly AddableChat[];
  loading: boolean;
  /** What reading the list came to, when it failed. */
  error: string | null;
  onRetry(): void;
  blocked: string | null;
  /** Adds the chat; resolves once it is saved. */
  onAdd(chat: AddableChat): Promise<Outcome>;
}) {
  const c = useKit();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  // Each opening starts with the whole list.
  useEffect(() => {
    if (open) setQuery("");
  }, [open]);
  const words = query.trim().toLowerCase();
  const shown = words
    ? chats.filter((chat) => `${chat.label} ${chat.chatId} ${chat.note ?? ""}`.toLowerCase().includes(words))
    : chats;

  const pick = async (chat: AddableChat) => {
    if (adding) return;
    setAdding(chat.chatId);
    try {
      if ((await onAdd(chat)).ok) onClose();
    } finally {
      setAdding(null);
    }
  };

  let body: ReactNode;
  if (blocked) {
    body = (
      <Notice tone="warning" action={<Button size="sm" label="重试" onPress={onRetry} />}>
        {blocked}
      </Notice>
    );
  } else if (error) {
    body = (
      <Notice tone="danger" action={<Button size="sm" label="重试" onPress={onRetry} />}>
        读取会话列表失败：{error}
      </Notice>
    );
  } else if (loading && chats.length === 0) {
    body = <Text style={{ ...type.body, color: c.muted }}>正在读取机器人可见的会话…</Text>;
  } else if (chats.length === 0) {
    body = (
      <EmptyState
        icon="MessageCircle"
        title="没有可以添加的会话"
        detail="先把机器人拉进飞书群，或者等有人给机器人发过消息，再点「重新读取」"
        action={<Button label="重新读取" onPress={onRetry} disabled={loading} />}
      />
    );
  } else if (shown.length === 0) {
    body = <EmptyState icon="Search" title="没有匹配的会话" detail="换个关键词，或清空搜索" />;
  } else {
    body = (
      <View style={{ gap: 2 }}>
        {shown.map((chat) => (
          <Hoverable
            key={chat.chatId}
            accessibilityRole="button"
            accessibilityLabel={`添加 ${chat.label}`}
            disabled={adding !== null}
            aria-busy={adding === chat.chatId || undefined}
            onPress={() => void pick(chat)}
            style={({ hovered, pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              minHeight: 44,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.control,
              ...transition,
              backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
            })}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={{ ...type.body, fontWeight: "500", color: c.text }}>
                {chat.label}
              </Text>
              {chat.note ? (
                <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
                  {chat.note}
                </Text>
              ) : null}
            </View>
            {adding === chat.chatId ? (
              <Tag label="添加中…" />
            ) : (
              <Icon name="Plus" size={14} color={c.muted} />
            )}
          </Hoverable>
        ))}
      </View>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="添加会话"
      icon="Plus"
      fill
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
        </DialogFooter>
      )}
    >
      <View style={{ flex: 1, minHeight: 240, gap: 10 }}>
        {chats.length > 6 ? (
          <SearchField value={query} onChange={setQuery} placeholder="搜索会话" autoFocus={false} />
        ) : null}
        {body}
      </View>
    </Dialog>
  );
}
