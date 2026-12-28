import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Text, View, useWindowDimensions, type LayoutChangeEvent, type ScrollView as ScrollViewType } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  larkBotChatMembersRpc,
  larkBotChatsRpc,
  larkBotIssueBaseRpc,
  larkBotProvidersRpc,
  larkBotStatusRpc,
  type LarkBotIssueBase,
  type LarkBotProviderInfo,
  type LarkBotStatus,
  type LarkBotUnmatchedChat,
} from "../shared/contracts.ts";
import type { BotValues, ChatBinding } from "../shared/settings.ts";
import {
  Button,
  Card,
  ChoicePill,
  Divider,
  EmptyState,
  Hoverable,
  Icon,
  IconButton,
  KitProvider,
  Notice,
  PaneHeader,
  StatusDot,
  Tag,
  mono,
  nums,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import { CodeFact, Fact, type MemberCatalog } from "./forms.tsx";
import { AddChatDialog } from "./AddChatDialog.tsx";
import { BindingPage } from "./BindingPage.tsx";
import { CredentialsPage } from "./CredentialsPage.tsx";
import { GlobalSettingsPage } from "./GlobalSettingsPage.tsx";
import { RemoveChatDialog } from "./RemoveChatDialog.tsx";
import { useBotSettings } from "./useBotSettings.ts";
import {
  addableChats,
  bindingFacts,
  cardConsumerLabel,
  chatToAsk,
  consumerLabel,
  errorMessage,
  findBinding,
  findProvider,
  isGuestSession,
  layoutX,
  newBinding,
  permissionLabel,
  sessionState,
  sessionTitle,
  shortAgentId,
  timeAgo,
  TOPIC_ROWS,
  workload,
  withBinding,
  withBindingAdded,
  withoutBinding,
  withoutKey,
  type AddableChat,
  type Change,
  type Outcome,
} from "./store.ts";

/**
 * Standalone Feishu-bot management screen (sidebar entry "飞书机器人").
 *
 * It is laid out around what it is for: which chats the bot answers, and by
 * which model. The list shows one row per chat; the rail names the chats and
 * the two pages of settings that hold for all of them; a chat's own settings
 * are a page of their own. Nothing on the page is a form to remember to
 * save: every change takes effect as it is made, and only what takes
 * something away asks first.
 */

type Page = { kind: "list" } | { kind: "binding"; chatId: string } | { kind: "credentials" } | { kind: "global" };

/** Below this window width the rail becomes a row of chips above the page. */
const WIDE_MIN_WIDTH = 960;

/** Width of the rail while it sits beside the page. */
const RAIL_WIDTH = 224;

/** How often the status is read again while the page is open, so the header keeps up with the bot. */
const STATUS_INTERVAL_MS = 20_000;

/** The chat list is read again when 「添加会话」 opens after this long. */
const CHATS_STALE_MS = 60_000;

/** The id of the chip that opens a chat's page. */
const chipOf = (chatId: string) => `binding:${chatId}`;

export function BotCenterSurface(props: PluginSurfaceProps) {
  // Older hosts hand a screen no navigation: the topic list then shows agent
  // ids without the button that opens them in Paseo.
  const navigation = props.navigation;
  const openAgent = navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined;
  return (
    <KitProvider theme={props.theme}>
      <BotCenter openAgent={openAgent} />
    </KitProvider>
  );
}

function BotCenter({ openAgent }: { openAgent?: (agentId: string) => void }) {
  const c = useKit();
  const toast = useToast();
  const settings = useBotSettings();
  const chatsRpc = useRpc(larkBotChatsRpc);
  const providersRpc = useRpc(larkBotProvidersRpc);
  const chatMembersRpc = useRpc(larkBotChatMembersRpc);
  const statusRpc = useRpc(larkBotStatusRpc);
  const issueBaseRpc = useRpc(larkBotIssueBaseRpc);

  const [status, setStatus] = useState<LarkBotStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [providers, setProviders] = useState<LarkBotProviderInfo[]>([]);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [chatCatalog, setChatCatalog] = useState<{ chatId: string; name: string }[]>([]);
  const [unmatched, setUnmatched] = useState<LarkBotUnmatchedChat[]>([]);
  const [chats, setChats] = useState<{ loading: boolean; error: string | null; at: number }>({
    loading: true,
    error: null,
    at: 0,
  });
  const [memberCatalogs, setMemberCatalogs] = useState<Record<string, MemberCatalog>>({});
  const [ledgers, setLedgers] = useState<Record<string, LarkBotIssueBase>>({});
  const [ledgerBusy, setLedgerBusy] = useState<Record<string, boolean>>({});
  const [ledgerErrors, setLedgerErrors] = useState<Record<string, string | null>>({});
  const [page, setPage] = useState<Page>({ kind: "list" });
  const [adding, setAdding] = useState(false);
  /** The chat 「移除会话」 was opened with, as it was then; null while the dialog is closed. */
  const [removing, setRemoving] = useState<ChatBinding | null>(null);
  const wide = useWindowDimensions().width >= WIDE_MIN_WIDTH;

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await statusRpc({}));
      setStatusError(null);
    } catch (err) {
      setStatusError(errorMessage(err));
    }
  }, [statusRpc]);

  const refreshProviders = useCallback(async () => {
    try {
      const result = await providersRpc({});
      setProviders(result.providers);
      setProvidersError(result.error);
    } catch (err) {
      setProvidersError(errorMessage(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [providersRpc]);

  const refreshChats = useCallback(async () => {
    setChats((now) => ({ ...now, loading: true }));
    try {
      const result = await chatsRpc({});
      setChatCatalog(result.chats);
      setUnmatched(result.unmatched);
      setChats({ loading: false, error: result.error, at: Date.now() });
    } catch (err) {
      setChats((now) => ({ loading: false, error: errorMessage(err), at: now.at }));
    }
  }, [chatsRpc]);

  const refreshAll = useCallback(() => {
    void refreshStatus();
    void refreshProviders();
    void refreshChats();
  }, [refreshChats, refreshProviders, refreshStatus]);

  useEffect(() => {
    // Each loads on its own: the list of chats must not wait for the group list or provider discovery.
    void refreshStatus();
    void refreshProviders();
    void refreshChats();
  }, [refreshChats, refreshProviders, refreshStatus]);

  useEffect(() => {
    const timer = setInterval(() => void refreshStatus(), STATUS_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshStatus]);

  /**
   * A change saved, then the status read again: the listener may have
   * started, stopped or changed app. Credentials are checked with Feishu
   * before they take effect, so those are read once more a moment later.
   */
  const commit = useCallback<Change>((build, said) => {
    const before = settings.current();
    return settings.commit(build, said).then((outcome) => {
      if (!outcome.ok) return outcome;
      void refreshStatus();
      const after = settings.current();
      if (
        before &&
        after &&
        (before.enabled !== after.enabled ||
          before.appId !== after.appId ||
          before.appSecret !== after.appSecret ||
          before.larkCliPath !== after.larkCliPath)
      ) {
        setTimeout(() => void refreshStatus(), 2_500);
      }
      return outcome;
    });
  }, [refreshStatus, settings]);

  const loadMembers = useCallback(
    async (chatId: string) => {
      setMemberCatalogs((now) => ({ ...now, [chatId]: { loading: true, members: now[chatId]?.members ?? [], error: null } }));
      try {
        const result = await chatMembersRpc({ chatId });
        setMemberCatalogs((now) => ({ ...now, [chatId]: { loading: false, members: result.members, error: result.error } }));
      } catch (error) {
        setMemberCatalogs((now) => ({
          ...now,
          [chatId]: { loading: false, members: now[chatId]?.members ?? [], error: errorMessage(error) },
        }));
      }
    },
    [chatMembersRpc],
  );

  /**
   * Creates, checks, tests or clears a chat's ledger. Creation runs as a
   * background job in the plugin, so it is polled until it settles; a table
   * it made is then linked to the chat. Clearing only unlinks it — the table
   * in Feishu stays — and switches tracking off for the chat.
   */
  const ledgerAction = useCallback(
    async (chatId: string, action: "status" | "create" | "test" | "clear"): Promise<void> => {
      setLedgerBusy((now) => ({ ...now, [chatId]: true }));
      setLedgerErrors((now) => ({ ...now, [chatId]: null }));
      try {
        let current = await issueBaseRpc({ action, chatId });
        setLedgers((now) => ({ ...now, [chatId]: current }));
        for (let attempt = 0; current.state === "creating" && attempt < 60; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          current = await issueBaseRpc({ action: "status", chatId });
          setLedgers((now) => ({ ...now, [chatId]: current }));
        }
        if (current.state === "error") setLedgerErrors((now) => ({ ...now, [chatId]: current.error }));
        if (action === "clear") {
          await commit(
            (latest) =>
              withBinding(latest, chatId, { issueTracking: "off", issueBaseToken: "", issueTableId: "", issueBaseUrl: "" }),
            "已清除这个会话的问题跟踪配置；飞书里的 Base 没有删除",
          );
        } else if (action === "create" && current.state === "ready" && current.baseToken && current.tableId) {
          const { baseToken, tableId } = current;
          const baseUrl = current.baseUrl ?? "";
          await commit(
            (latest) =>
              withBinding(latest, chatId, (chat) =>
                chat.issueBaseToken.trim() ? {} : { issueBaseToken: baseToken, issueTableId: tableId, issueBaseUrl: baseUrl },
              ),
            "已创建跟踪表，这个会话的话题会登记进去",
          );
        }
      } catch (error) {
        const message = errorMessage(error);
        setLedgerErrors((now) => ({ ...now, [chatId]: message }));
        toast.error(message);
      } finally {
        setLedgerBusy((now) => ({ ...now, [chatId]: false }));
      }
    },
    [commit, issueBaseRpc, toast],
  );

  /** A chat as it is added: every choice at its default, answered by the first provider Paseo has. */
  const addBinding = useCallback(
    async (chat: AddableChat): Promise<Outcome> => {
      const provider = providers[0];
      if (!provider) return { ok: false, error: "还没有可用的 Provider" };
      const name = chat.chatName || chat.label;
      const outcome = await commit(
        (latest) => withBindingAdded(latest, newBinding(chat.chatId, chat.chatName, provider.id)),
        `已添加 ${name}，默认由 ${provider.label} 处理`,
      );
      if (outcome.ok) {
        setAdding(false);
        setPage({ kind: "binding", chatId: chat.chatId });
      }
      return outcome;
    },
    [commit, providers],
  );

  const openAdd = () => {
    setAdding(true);
    if (Date.now() - chats.at > CHATS_STALE_MS) void refreshChats();
  };

  /**
   * Takes a chat away: its binding, and what the page kept for it — the
   * member list and the ledger status it had read, which a chat added again
   * starts without.
   */
  const removeBinding = async (chatId: string): Promise<Outcome> => {
    const name = settings.current()?.chats.find((chat) => chat.chatId === chatId)?.chatName || chatId;
    const outcome = await commit(
      (latest) => withoutBinding(latest, chatId),
      `已移除 ${name}，这个会话里的 @ 不再被处理`,
    );
    if (!outcome.ok) return outcome;
    setRemoving(null);
    // Its own page, if that is the one on show, gives way to the list.
    setPage((now) => (now.kind === "binding" && now.chatId === chatId ? { kind: "list" } : now));
    setMemberCatalogs((now) => withoutKey(now, chatId));
    setLedgers((now) => withoutKey(now, chatId));
    setLedgerBusy((now) => withoutKey(now, chatId));
    setLedgerErrors((now) => withoutKey(now, chatId));
    return outcome;
  };

  if (settings.load === "loading") {
    return (
      <View testID="lark-bot-page" style={{ flex: 1, backgroundColor: c.bg }}>
        <Loading />
      </View>
    );
  }
  if (typeof settings.load === "object") {
    return (
      <View testID="lark-bot-page" style={{ flex: 1, backgroundColor: c.bg }}>
        <PaneHeader title="飞书机器人" />
        <View style={{ padding: 16 }}>
          <Notice tone="danger" action={<Button size="sm" label="重试" onPress={settings.retry} />}>
            {`读取设置失败：${settings.load.failed}。\n修好后点「重试」；在这之前不能改任何设置。`}
          </Notice>
        </View>
      </View>
    );
  }
  const values = settings.values;
  if (!values) return null;

  // A chat that was removed — here or from another window — is no longer a page to show.
  const selected = page.kind === "binding" ? (findBinding(values, page.chatId) ?? null) : null;
  const showing: Page = page.kind === "binding" && !selected ? { kind: "list" } : page;
  const chip = showing.kind === "binding" && selected ? chipOf(selected.chatId) : showing.kind;
  const open = (id: string) => {
    if (id.startsWith("binding:")) setPage({ kind: "binding", chatId: id.slice("binding:".length) });
    else if (id === "credentials" || id === "global") setPage({ kind: id });
    else setPage({ kind: "list" });
  };
  const toList = () => setPage({ kind: "list" });

  const consumer = status ? consumerLabel(status) : null;
  const credentialNote = !values.enabled
    ? "已停止"
    : values.appId.trim() || status?.currentAppId
      ? null
      : status
        ? "未配置"
        : null;
  const addBlocked = providers.length
    ? null
    : providersError
      ? `读取 Provider 列表失败：${providersError}`
      : providersLoading
        ? "正在读取 Provider 列表…"
        : "Paseo 里没有可用的 Provider。先在 Paseo 里启用一个，会话才有模型可以处理。";

  const rail = (
    <View style={{ width: RAIL_WIDTH, flexShrink: 0, backgroundColor: c.surface, borderRightWidth: 1, borderRightColor: c.line }}>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 12, gap: 2 }}>
        <GroupLabel>会话</GroupLabel>
        <NavRow icon="MessagesSquare" label="会话绑定" count={values.chats.length} active={showing.kind === "list"} onPress={toList} />
        {values.chats.map((binding) => {
          const facts = bindingFacts(binding, providers);
          return (
            <NavRow
              key={binding.chatId}
              icon="MessageCircle"
              label={binding.chatName || binding.chatId}
              note={facts.provider}
              warn={Boolean(facts.problem)}
              active={showing.kind === "binding" && showing.chatId === binding.chatId}
              onPress={() => setPage({ kind: "binding", chatId: binding.chatId })}
            />
          );
        })}
        <GroupLabel>设置</GroupLabel>
        <NavRow
          icon="KeyRound"
          label="应用凭证"
          note={credentialNote}
          warn={credentialNote === "未配置"}
          active={showing.kind === "credentials"}
          onPress={() => setPage({ kind: "credentials" })}
        />
        <NavRow
          icon="SlidersHorizontal"
          label="全局设置"
          active={showing.kind === "global"}
          onPress={() => setPage({ kind: "global" })}
        />
      </ScrollView>
      <View style={{ padding: 12, borderTopWidth: 1, borderTopColor: c.line }}>
        <Button icon="Plus" label="添加会话" onPress={openAdd} />
      </View>
    </View>
  );

  const chips = wide ? null : (
    <NavChips
      items={[
        { id: "list", label: `会话绑定 ${values.chats.length}` },
        ...values.chats.map((binding: ChatBinding) => ({
          id: chipOf(binding.chatId),
          label: binding.chatName || binding.chatId,
        })),
        { id: "credentials", label: "应用凭证" },
        { id: "global", label: "全局设置" },
      ]}
      selected={chip}
      onSelect={open}
    />
  );

  const addDialog = (
    <AddChatDialog
      open={adding}
      onClose={() => setAdding(false)}
      chats={addableChats(values, chatCatalog, unmatched)}
      loading={chats.loading}
      error={chats.error}
      onRetry={() => void refreshChats()}
      blocked={addBlocked}
      onAdd={addBinding}
    />
  );

  // The chat as the page has it now; the one the dialog was opened with while the page shows it as already taken away, so the
  // dialog stays to hear how the save came out instead of coming back new, without the failure, once the page rereads.
  const removeTarget = removing ? chatToAsk(values, removing) : null;
  const removeDialog = removeTarget ? (
    // Keyed on the chat: a failure shown for one chat is not shown for the next.
    <RemoveChatDialog
      key={removeTarget.chatId}
      binding={removeTarget}
      providers={providers}
      status={status}
      onClose={() => setRemoving(null)}
      onRemove={removeBinding}
    />
  ) : null;

  let body: ReactNode;
  if (showing.kind === "binding" && selected) {
    const chatId = selected.chatId;
    body = (
      <BindingPage
        key={chatId}
        binding={selected}
        values={values}
        providers={providers}
        providersError={providersError}
        commit={commit}
        onRemove={() => setRemoving(selected)}
        narrow={!wide}
        memberCatalog={memberCatalogs[chatId]}
        onLoadMembers={() => void loadMembers(chatId)}
        ledger={ledgers[chatId]}
        ledgerBusy={ledgerBusy[chatId] === true}
        ledgerError={ledgerErrors[chatId] ?? null}
        onLedger={(action) => void ledgerAction(chatId, action)}
      />
    );
  } else if (showing.kind === "credentials") {
    body = (
      <CredentialsPage
        settings={{ values, commit, current: settings.current }}
        status={status}
        narrow={!wide}
      />
    );
  } else if (showing.kind === "global") {
    body = <GlobalSettingsPage settings={{ values, commit, current: settings.current }} status={status} narrow={!wide} />;
  } else {
    body = (
      <View style={{ flex: 1, minWidth: 0 }}>
        <PaneHeader
          stacked={!wide}
          title="会话绑定"
          subtitle={values.chats.length ? workload(status, values) : "群里 @ 机器人，就由这里选定的模型处理"}
          tags={consumer ? <Tag label={consumer.text} tone={consumer.tone} /> : undefined}
          actions={
            <>
              <IconButton icon="RefreshCw" label="刷新" onPress={refreshAll} />
              {/* With the rail out of sight, the way to add a chat sits in the header. */}
              {wide ? null : (
                <Button
                  icon="Plus"
                  label="添加会话"
                  tone={values.chats.length ? "primary" : "secondary"}
                  onPress={openAdd}
                />
              )}
            </>
          }
        />
        <OverviewPage
          values={values}
          providers={providers}
          providersError={providersError}
          providersLoading={providersLoading}
          status={status}
          statusError={statusError}
          chatsError={chats.error}
          onRetryProviders={() => void refreshProviders()}
          onRetryChats={() => void refreshChats()}
          onRetryStatus={() => void refreshStatus()}
          onAdd={openAdd}
          onRemove={setRemoving}
          onOpen={(chatId) => setPage({ kind: "binding", chatId })}
          onCredentials={() => setPage({ kind: "credentials" })}
          onGlobal={() => setPage({ kind: "global" })}
          openAgent={openAgent}
        />
      </View>
    );
  }

  return (
    <View testID="lark-bot-page" style={{ flex: 1, flexDirection: "row", backgroundColor: c.bg }}>
      {wide ? rail : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        {chips}
        {body}
      </View>
      {addDialog}
      {removeDialog}
    </View>
  );
}

/** A word at the left of the rail that names the rows under it. */
function GroupLabel({ children }: { children: string }) {
  const c = useKit();
  return (
    <View style={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 4 }}>
      <Text style={{ ...type.label, color: c.muted }}>{children}</Text>
    </View>
  );
}

/** One destination in the rail: an icon, its name and, where it says something, a note on the right. */
function NavRow({
  icon,
  label,
  note,
  warn = false,
  count,
  active,
  onPress,
}: {
  icon: string;
  label: string;
  note?: string | null;
  /** A dot in the warning color in place of the icon: this row needs attention. */
  warn?: boolean;
  count?: number;
  active: boolean;
  onPress(): void;
}) {
  const c = useKit();
  return (
    <Hoverable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ hovered, pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 34,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: radius.control,
        // The marker keeps its width on every row, so selecting one does not shift its text.
        borderLeftWidth: 2,
        borderLeftColor: active ? c.brand : "transparent",
        ...transition,
        backgroundColor: active ? c.selectedWash : pressed ? c.press : hovered ? c.hover : "transparent",
      })}
    >
      {/* As wide as the icon, so a dot and an icon put the name in the same place. */}
      <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
        {warn ? <StatusDot color={c.warning} label="需要处理" /> : <Icon name={icon} size={14} color={active ? c.accent : c.muted} />}
      </View>
      <Text numberOfLines={1} style={{ ...type.body, fontWeight: active ? "600" : "400", color: c.text, flexShrink: 1 }}>
        {label}
      </Text>
      {count !== undefined ? (
        <Text style={{ ...type.small, ...nums, color: active ? c.mutedOnTint : c.muted }}>{count}</Text>
      ) : null}
      {note ? (
        <Text
          numberOfLines={1}
          style={{ ...type.small, color: warn ? c.warningText : active ? c.mutedOnTint : c.muted, maxWidth: 96, flexShrink: 0 }}
        >
          {note}
        </Text>
      ) : null}
    </Hoverable>
  );
}

/**
 * The rail's destinations as a row of chips, where the window is too narrow
 * for the rail. The chosen chip is scrolled into view, so choosing one from
 * the list below still shows which one is on.
 */
function NavChips({
  items,
  selected,
  onSelect,
}: {
  items: readonly { id: string; label: string }[];
  selected: string;
  onSelect(id: string): void;
}) {
  const scroller = useRef<ScrollViewType>(null);
  /** Where each chip starts, as the row last laid them out. */
  const [starts, setStarts] = useState<Record<string, number>>({});

  useEffect(() => {
    // Chosen from the list, the chip may sit beyond the row's right edge.
    if (selected !== "list") scroller.current?.scrollTo({ x: Math.max(0, (starts[selected] ?? 0) - 16), animated: false });
  }, [selected, starts]);

  const measured = (id: string) => (event: LayoutChangeEvent) => {
    const x = layoutX(event);
    if (x === null) return;
    setStarts((now) => (now[id] === x ? now : { ...now, [id]: x }));
  };

  return (
    // A scroller with no height of its own loops with its content over who is
    // the taller, so the row says how tall it is: one 26px chip and its padding.
    <ScrollView
      ref={scroller}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ height: 42, flexGrow: 0 }}
      contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 8 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {items.map((item) => (
          <View key={item.id} onLayout={measured(item.id)}>
            <ChoicePill label={item.label} active={selected === item.id} onPress={() => onSelect(item.id)} />
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/**
 * The list: one row per chat, saying who answers it, then what the bot is
 * doing — its connection, the topics it has open and its scheduled jobs.
 * What is wrong stands at the top, each with the step that fixes it.
 */
function OverviewPage({
  values,
  providers,
  providersError,
  providersLoading,
  status,
  statusError,
  chatsError,
  onRetryProviders,
  onRetryChats,
  onRetryStatus,
  onAdd,
  onOpen,
  onRemove,
  onCredentials,
  onGlobal,
  openAgent,
}: {
  values: BotValues;
  providers: LarkBotProviderInfo[];
  providersError: string | null;
  providersLoading: boolean;
  status: LarkBotStatus | null;
  statusError: string | null;
  chatsError: string | null;
  onRetryProviders(): void;
  onRetryChats(): void;
  onRetryStatus(): void;
  onAdd(): void;
  onOpen(chatId: string): void;
  /** Opens 「移除会话」 for a chat; nothing is taken away until it says so. */
  onRemove(binding: ChatBinding): void;
  onCredentials(): void;
  onGlobal(): void;
  /** Shows an agent in Paseo; absent on hosts that give a screen no navigation. */
  openAgent?(agentId: string): void;
}) {
  const c = useKit();
  const consumer = status ? consumerLabel(status) : null;
  const card = status ? cardConsumerLabel(status.cardConsumerState) : null;
  const unread = statusError ? "读取失败" : "正在读取…";
  return (
    <ScrollView contentContainerStyle={{ padding: 12, paddingBottom: 24, gap: 16 }}>
      {statusError ? (
        <Notice tone="danger" action={<Button size="sm" label="重试" onPress={onRetryStatus} />}>
          读取运行状态失败：{statusError}
        </Notice>
      ) : null}
      {!values.enabled ? (
        <Notice tone="info" action={<Button size="sm" label="去启用" onPress={onCredentials} />}>
          事件监听已停止：机器人不再接收飞书消息，应用和会话绑定都还在。
        </Notice>
      ) : null}
      {status && !status.cliPath ? (
        <Notice tone="danger" action={<Button size="sm" label="填写路径" onPress={onGlobal} />}>
          找不到 lark-cli，机器人无法收发消息。装好它，或在全局设置里填上它的路径。
        </Notice>
      ) : null}
      {status?.enabled && status.lastError ? <Notice tone="danger">事件监听出错：{status.lastError}</Notice> : null}
      {status?.enabled && status.cardLastError ? (
        <Notice tone="danger">问题卡片回调出错：{status.cardLastError}</Notice>
      ) : null}
      {providersError ? (
        <Notice tone="warning" action={<Button size="sm" label="重试" onPress={onRetryProviders} />}>
          读取 Provider 列表失败：{providersError}
        </Notice>
      ) : null}
      {chatsError ? (
        <Notice tone="warning" action={<Button size="sm" label="重试" onPress={onRetryChats} />}>
          读取会话列表失败：{chatsError}。已经绑定的会话照常处理，只是暂时不能添加新的。
        </Notice>
      ) : null}

      {values.chats.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center" }}>
          <EmptyState
            icon="MessageCircle"
            title={providersLoading ? "正在读取…" : "还没有会话绑定"}
            detail="把机器人拉进飞书群，再在这里把这个群加进来；之后群里 @ 机器人，就会由选定的模型处理"
            action={
              providersLoading ? undefined : <Button tone="primary" icon="Plus" label="添加第一个会话" onPress={onAdd} />
            }
          />
        </View>
      ) : (
        <View style={{ gap: 2 }}>
          {values.chats.map((binding, index) => (
            <Fragment key={binding.chatId}>
              {index > 0 ? <Divider /> : null}
              <BindingRow
                binding={binding}
                providers={providers}
                busy={Boolean(status?.sessions.some((session) => session.chatId === binding.chatId && session.busy))}
                onPress={() => onOpen(binding.chatId)}
                onRemove={() => onRemove(binding)}
              />
            </Fragment>
          ))}
        </View>
      )}

      <Card title="运行状态" hint="插件与飞书、lark-cli 的连接情况">
        <Fact
          label="事件监听"
          value={status ? (consumer ? consumer.text : "未知") : unread}
          problem={Boolean(status?.enabled && status.lastError)}
        />
        <Fact
          label="问题卡片回调"
          value={status ? (card ? card.text : "未知") : unread}
          problem={Boolean(status?.enabled && status.cardLastError)}
        />
        <Fact label="待答问题" value={status ? String(status.pendingQuestions) : unread} />
        <CodeFact
          label="lark-cli"
          value={status ? status.cliPath ?? "没有找到（在全局设置里填路径）" : unread}
          problem={Boolean(status && !status.cliPath)}
        />
        <CodeFact label="当前应用" value={status ? status.currentAppId ?? "未配置" : unread} />
        <CodeFact label="机器人身份" value={status ? status.botOpenId ?? "尚未读取" : unread} />
      </Card>

      <TopicSessionsCard status={status} unread={unread} openAgent={openAgent} />

      <Card
        title={status ? `定时任务（${status.cron.length}）` : "定时任务"}
        hint="在会话里用 /cron 管理，这里只读。每次运行使用新会话，结果发到绑定的会话"
      >
        {status === null ? (
          <Text style={{ ...type.body, color: c.muted }}>{unread}</Text>
        ) : status.cron.length === 0 ? (
          <Text style={{ ...type.body, color: c.muted }}>
            现在没有定时任务。可在会话里发送 /cron add 0 6 * * * 总结 GitHub trending。
          </Text>
        ) : (
          status.cron.map((job) => (
            <View key={job.id} style={{ gap: 3 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text numberOfLines={1} style={{ ...type.body, fontWeight: "600", ...mono, color: c.text, flexShrink: 1 }}>
                  {job.expression}
                </Text>
                <Tag label={job.enabled ? "启用" : "暂停"} tone={job.enabled ? "success" : "neutral"} />
                <Text numberOfLines={1} style={{ ...type.label, ...mono, ...nums, color: c.muted, flexShrink: 1 }}>
                  {job.id}
                </Text>
              </View>
              <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
                {job.prompt}
              </Text>
              <Text style={{ ...type.small, ...nums, color: c.muted }}>
                下次 {job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "—"}
                {job.lastRunAt ? ` · 上次 ${new Date(job.lastRunAt).toLocaleString()}` : ""}
              </Text>
              {job.lastError ? (
                <Text numberOfLines={1} style={{ ...type.small, color: c.dangerText }}>
                  上次失败：{job.lastError}
                </Text>
              ) : null}
            </View>
          ))
        )}
      </Card>
    </ScrollView>
  );
}

/**
 * Which agent sits behind which topic. Paseo lists an agent by its title, and
 * from there nothing leads back to the topic it answers; this table is where
 * the two meet, newest first, archived ones included — the agent is still
 * there and comes back on the topic's next message. The button at the end of
 * a row opens that agent in Paseo.
 */
function TopicSessionsCard({
  status,
  unread,
  openAgent,
}: {
  status: LarkBotStatus | null;
  /** What the card says while the status cannot be read. */
  unread: string;
  /** Absent on hosts that give a screen no navigation. */
  openAgent?: (agentId: string) => void;
}) {
  const c = useKit();
  const [expanded, setExpanded] = useState(false);
  // The status refreshes every few seconds; the choice to see all stays.
  const rows = status ? (expanded ? status.sessions : status.sessions.slice(0, TOPIC_ROWS)) : [];
  const hidden = status ? status.sessionTotal - rows.length : 0;
  return (
    <Card
      title={status ? `话题会话（${status.sessionTotal}）` : "话题会话"}
      hint="群聊里一个话题对应一个智能体会话，最近用过的排在前面；已归档的智能体在话题里有新消息时会自动恢复"
    >
      {status === null ? (
        <Text style={{ ...type.body, color: c.muted }}>{unread}</Text>
      ) : status.sessions.length === 0 ? (
        <Text style={{ ...type.body, color: c.muted }}>现在没有话题会话。群里 @ 机器人之后，这里会列出每个话题和它的智能体。</Text>
      ) : (
        <View style={{ gap: 10 }}>
          {rows.map((session) => {
            const title = sessionTitle(session);
            const state = sessionState(session);
            const agentId = session.agentId;
            return (
              <View key={`${session.chatId}:${session.topicKey}`} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <Text numberOfLines={1} style={{ ...type.body, color: c.text }}>
                    <Text style={{ fontWeight: "500" }}>{session.chatName || session.chatId}</Text>
                    {" · "}{title}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                    {isGuestSession(session.topicKey) ? <Tag label="访客" /> : null}
                    <Tag label={state.text} tone={state.tone} />
                    {session.queued > 0 ? <Tag label={`排队 ${session.queued}`} tone="warning" /> : null}
                    <Text numberOfLines={1} style={{ ...type.small, ...mono, ...nums, color: c.muted }}>
                      智能体 {shortAgentId(agentId)} · {timeAgo(session.lastActivityAt)}
                    </Text>
                  </View>
                </View>
                {openAgent && agentId ? (
                  <IconButton
                    icon="ExternalLink"
                    label={`在 Paseo 中打开「${title}」的智能体`}
                    onPress={() => openAgent(agentId)}
                  />
                ) : null}
              </View>
            );
          })}
          {hidden > 0 || expanded ? (
            <Button
              size="sm"
              tone="ghost"
              label={expanded ? "只看最近的" : `显示更多（还有 ${hidden} 个）`}
              onPress={() => setExpanded((value) => !value)}
            />
          ) : null}
          {expanded && hidden > 0 ? (
            <Text style={{ ...type.small, color: c.muted }}>更早的 {hidden} 个话题没有列出。</Text>
          ) : null}
        </View>
      )}
    </Card>
  );
}

/**
 * One chat: its name, who answers it, and what else is true of it. Pressing
 * the row opens its settings; the bin at the end of it opens 「移除会话」.
 */
function BindingRow({
  binding,
  providers,
  busy,
  onPress,
  onRemove,
}: {
  binding: ChatBinding;
  providers: LarkBotProviderInfo[];
  /** Whether a turn is running in this chat right now. */
  busy: boolean;
  onPress(): void;
  /** Opens 「移除会话」 for this chat. */
  onRemove(): void;
}) {
  const c = useKit();
  const facts = bindingFacts(binding, providers);
  const provider = findProvider(providers, binding.provider);
  const name = binding.chatName || binding.chatId;
  // A permission of its own is worth seeing in the list: it is what keeps a chat from doing more than it may.
  const ownPermission =
    binding.permission && binding.permission !== provider?.defaultPermission
      ? permissionLabel(provider, binding.permission)
      : null;
  return (
    // The way in and the way out sit side by side, neither inside the other, so each is pressed on its own.
    <View style={{ flexDirection: "row", alignItems: "center", paddingRight: 4 }}>
      <Hoverable
        accessibilityRole="button"
        accessibilityLabel={`打开 ${name} 的设置`}
        onPress={onPress}
        style={({ hovered, pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 12,
          paddingRight: 4,
          paddingVertical: 10,
          borderRadius: radius.card,
          ...transition,
          backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {facts.problem ? <StatusDot color={c.warning} label="需要处理" /> : null}
            <Text numberOfLines={1} style={{ ...type.body, fontWeight: "500", color: c.text, flexShrink: 1 }}>
              {binding.chatName || "未命名会话"}
            </Text>
            {facts.short ? <Tag label={facts.short} tone="warning" /> : null}
            {ownPermission ? <Tag label={ownPermission} /> : null}
            {binding.issueTracking === "auto" ? <Tag label="跟踪话题" /> : null}
            {binding.allowedUsers.length ? <Tag label={`${binding.allowedUsers.length} 人可 @`} /> : null}
          </View>
          <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
            {binding.chatId} · {facts.provider}
            {facts.model ? ` · ${facts.model}` : ""}
          </Text>
        </View>
        {busy ? <Tag label="处理中" tone="warning" /> : null}
        <Icon name="ChevronRight" size={14} color={c.muted} />
      </Hoverable>
      <IconButton icon="Trash2" label={`移除会话 ${name}`} danger onPress={onRemove} />
    </View>
  );
}
