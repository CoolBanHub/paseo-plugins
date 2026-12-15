import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type ScrollView as ScrollViewType,
  type View as ViewType,
} from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  deleteProviderRpc,
  listProvidersRpc,
  saveProviderRpc,
  testModelRpc,
  type ModelEntry,
  type ProviderInput,
  type ProviderView,
} from "../shared/contracts";
import { formatWindow } from "./format";
import {
  Button,
  ChoicePill,
  Divider,
  EmptyState,
  Hoverable,
  IconButton,
  Icon,
  KitProvider,
  Notice,
  PaneHeader,
  SearchField,
  StatusDot,
  Switch,
  Tag,
  mono,
  nums,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import { RAIL_WIDTH, WIDE_MIN_WIDTH, layoutX, rowWraps } from "./layout";
import { AddModelsDialog, ModelDialog } from "./ModelDialogs";
import {
  afterList,
  changeLog,
  displayAddress,
  isInMenu,
  isModelEnabled,
  modelCounts,
  modelName,
  providerInput,
  searchModels,
  sourceStatus,
  withModelEdited,
  withModelSwitched,
  withModelsAdded,
  withoutModel,
  type Outcome,
  type SourceStatus,
} from "./models";
import { AddProviderDialog, EditProviderDialog } from "./ProviderDialog";

/**
 * Standalone management screen (sidebar entry "Claude 模型管理"), laid out
 * around what it is for: which models the Claude picker offers.
 *
 * The rail on the left names the sources; the list on the right shows every
 * model under its source, one row each, with the switch that puts it in the
 * picker or takes it out. Everything on the page acts at once — there is no
 * form to remember to save. What needs more room (a source's address and
 * key, adding a source, picking models off an endpoint) happens in a dialog
 * that saves or discards on its own.
 */

/** The host's sidebar: `useWindowDimensions` counts it, the pane does not get it. */
const HOST_SIDEBAR = 320;

/**
 * One dialog at a time. It names the provider it is about by id: the dialog
 * is given the provider as the page shows it at each moment, so what it saves
 * goes on top of the page's latest, not of a copy from when it was opened.
 */
type Dialog =
  | { kind: "addProvider" }
  | { kind: "editProvider"; providerId: string }
  | { kind: "addModels"; providerId: string }
  | { kind: "model"; providerId: string; modelId?: string };

/**
 * What the last list request came to. A failed read is not "no providers" —
 * the store may be damaged — so it stays visible until a retry succeeds.
 */
type LoadState = "loading" | "ready" | { failed: string };

/**
 * react-native-web answers where a view is on the window; React Native's own
 * types do not list the method on a `View`. Only the top edge and the height
 * are ever wanted here.
 */
type InWindow = { measureInWindow(done: (x: number, y: number, width: number, height: number) => void): void };
function inWindow(node: { current: unknown }, done: (top: number, height: number) => void): void {
  (node.current as InWindow | null)?.measureInWindow((_, y, __, height) => done(y, height));
}

/** The models of a provider that the picker would offer, counted for its row in the rail. */
const pickerCount = (provider: ProviderView): number =>
  (isInMenu(provider) ? provider.models.filter(isModelEnabled).length : 0);

export function ModelsScreen(props: PluginSurfaceProps) {
  return (
    <KitProvider theme={props.theme}>
      <ModelsPage />
    </KitProvider>
  );
}

function ModelsPage() {
  const c = useKit();
  const toast = useToast();
  const listRpc = useRpc(listProvidersRpc);
  const saveRpc = useRpc(saveProviderRpc);
  const deleteRpc = useRpc(deleteProviderRpc);

  /**
   * The providers as shown. The page runs ahead of the server by whatever was
   * just changed on it — a switch moves the moment it is pressed — and catches
   * up as each save comes back.
   */
  const [providers, setProviders] = useState<ProviderView[]>([]);
  /** The same list as it is right now, between renders too: saves start from handlers and from the end of other saves. */
  const shown = useRef<ProviderView[]>([]);
  /** One count per provider of the changes made on the page. */
  const [changes] = useState(changeLog);
  /** The save of a provider not yet finished; a later save or delete of it waits behind that. */
  const saving = useRef(new Map<string, Promise<Outcome>>());
  const [load, setLoad] = useState<LoadState>("loading");
  /** The source the list shows; null for every source. */
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const width = useWindowDimensions().width;
  const wide = width >= WIDE_MIN_WIDTH;
  const listScroll = useRef<ScrollViewType>(null);
  /** How far down the list is, between scrolls. */
  const scrolled = useRef(0);
  /**
   * Brings what a row just grew into view: the result of its test comes out
   * under the row, and near the bottom of the list that is below the fold —
   * while the row that asked for it is the one being looked at.
   */
  const reveal = useCallback((grown: { current: ViewType | null }): void => {
    if (!grown.current || !listScroll.current) return;
    inWindow(grown, (top, height) => inWindow(listScroll, (listTop, room) => {
      const beyond = top + height + 8 - (listTop + room);
      if (beyond > 0) listScroll.current?.scrollTo({ y: scrolled.current + beyond, animated: true });
    }));
  }, []);
  const onListScroll = useCallback((event: { nativeEvent: NativeScrollEvent }) => {
    scrolled.current = event.nativeEvent.contentOffset.y;
  }, []);

  const show = useCallback((next: ProviderView[]) => {
    shown.current = next;
    setProviders(next);
  }, []);

  /**
   * Asks the server for its list and puts it on the page. `taken` is when the
   * counts were taken for this list; a provider changed on the page since
   * then keeps what the page shows.
   */
  const refresh = useCallback(async (taken = changes.take()): Promise<Outcome> => {
    try {
      const result = await listRpc({});
      if (!result.ok) return { ok: false, error: result.error ?? "未知错误" };
      show(afterList(shown.current, result.providers, (id) => changes.since(taken, id)));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [changes, listRpc, show]);

  useEffect(() => {
    void refresh().then((outcome) => setLoad(outcome.ok ? "ready" : { failed: outcome.error }));
  }, [refresh]);

  const retry = useCallback(() => {
    setLoad("loading");
    void refresh().then((outcome) => setLoad(outcome.ok ? "ready" : { failed: outcome.error }));
  }, [refresh]);

  /** One save request out, the list it comes back with on the page (`taken` as for `refresh`). */
  const send = useCallback(async (input: ProviderInput, taken: ReadonlyMap<string, number>): Promise<Outcome> => {
    try {
      const result = await saveRpc(input);
      if (!result.ok) return { ok: false, error: result.error ?? "未知错误" };
      show(afterList(shown.current, result.providers, (id) => changes.since(taken, id)));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [changes, saveRpc, show]);

  /**
   * Saves one provider. A save carries the whole provider, so saves of one
   * provider go one at a time; `build` runs when its request really goes out,
   * with the provider as the page shows it then, so a change made meanwhile
   * is carried, not undone. A failure goes back to the caller, which decides
   * where it is said.
   */
  const save = useCallback((id: string, build: (provider: ProviderView) => ProviderInput): Promise<Outcome> => {
    const run = (saving.current.get(id) ?? Promise.resolve()).then(async (): Promise<Outcome> => {
      const taken = changes.take();
      const provider = shown.current.find((candidate) => candidate.id === id);
      if (!provider) return { ok: false, error: "这个 Provider 已经不在了" };
      const outcome = await send(build(provider), taken);
      // Not saved, and nothing newer waiting on the page: what the server does hold comes back.
      if (!outcome.ok && !changes.since(taken, id)) await refresh(taken);
      return outcome;
    });
    saving.current.set(id, run);
    return run;
  }, [changes, refresh, send]);

  const select = useCallback((id: string | null) => {
    setSourceId(id);
    setQuery("");
  }, []);

  /**
   * A switch on the page. It moves at once; the save follows right after, so
   * switches pressed one after the other each keep their turn. Only a failure
   * needs saying, and where a source's switch reaches every model under it,
   * `said` tells what it did.
   */
  const flip = useCallback(async (id: string, change: (provider: ProviderView) => ProviderView, said?: string): Promise<void> => {
    changes.note(id);
    show(shown.current.map((provider) => (provider.id === id ? change(provider) : provider)));
    const outcome = await save(id, providerInput);
    if (!outcome.ok) toast.error(`操作失败：${outcome.error}`);
    else if (said) toast.show(said);
  }, [changes, save, show, toast]);

  /** Saves a new provider, then shows it alone: the models it brought are what was just asked for. */
  const addProvider = useCallback(async (input: ProviderInput): Promise<Outcome> => {
    const known = new Set(shown.current.map((provider) => provider.id));
    const outcome = await send(input, changes.take());
    if (!outcome.ok) return outcome;
    const created = shown.current.find((provider) => !known.has(provider.id));
    if (created) {
      setSourceId(created.id);
      toast.show(`已添加 ${created.label}，${pickerCount(created)} 个模型进入选择器`);
    }
    return { ok: true };
  }, [changes, send, toast]);

  /** Takes the provider away with its key. Behind any save of it still running, so that one's result cannot bring it back. */
  const removeProvider = useCallback(async (id: string): Promise<Outcome> => {
    await (saving.current.get(id) ?? Promise.resolve());
    const taken = changes.take();
    const label = shown.current.find((provider) => provider.id === id)?.label ?? "这个 Provider";
    try {
      const result = await deleteRpc({ id });
      if (!result.ok) return { ok: false, error: result.error ?? "未知错误" };
      show(afterList(shown.current, result.providers, (providerId) => changes.since(taken, providerId)));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    setSourceId((current) => (current === id ? null : current));
    toast.show(`已删除 ${label}`);
    return { ok: true };
  }, [changes, deleteRpc, show, toast]);

  if (load === "loading") {
    return (
      <View style={{ flex: 1, backgroundColor: c.bg }}>
        <Loading />
      </View>
    );
  }
  if (typeof load === "object") {
    return (
      <View style={{ flex: 1, backgroundColor: c.bg }}>
        <PaneHeader title="Claude 模型管理" />
        <View style={{ padding: 16 }}>
          <Notice tone="danger" action={<Button size="sm" label="重试" onPress={retry} />}>
            读取 Provider 列表失败：{load.failed}。修好后点「重试」；这期间不能保存或删除 Provider。
          </Notice>
        </View>
      </View>
    );
  }

  // A selected source that was deleted since falls back to every source.
  const selected = sourceId === null ? null : (providers.find((provider) => provider.id === sourceId) ?? null);
  const groups = (selected ? [selected] : providers)
    .map((provider) => ({ provider, models: searchModels(provider.models, query) }))
    .filter((group) => group.models.length > 0);
  const counts = modelCounts(providers);
  const wraps = rowWraps(wide ? width - HOST_SIDEBAR - RAIL_WIDTH : width);

  /** Why a source's models are or are not in the picker, as the header says it. */
  const statusLine = (provider: ProviderView): string => {
    if (!provider.keyConfigured) return "未配 Key，补上后模型才能进入选择器";
    if (!provider.enabled) return "已停用，模型不在选择器";
    const hidden = provider.models.filter((model) => !isModelEnabled(model)).length;
    return `${pickerCount(provider)} 个模型在 Claude 的选择器里${hidden ? ` · ${hidden} 个已隐藏` : ""}`;
  };

  const startAdd = () => setDialog({ kind: "addProvider" });
  const closeDialog = () => setDialog(null);

  const title = selected ? selected.label : "全部模型";
  const matches = groups.reduce((sum, group) => sum + group.models.length, 0);
  /** The line under the title: what the list below is showing. */
  const listLine = (): string => {
    if (selected) return statusLine(selected);
    // A search lists its matches, so the line says how many were found.
    const words = query.trim();
    if (words) return `${matches} 个模型匹配「${words.length > 24 ? `${words.slice(0, 24)}…` : words}」`;
    if (providers.length) return `${counts.inPicker} 个模型在 Claude 的选择器里${counts.hidden ? ` · ${counts.hidden} 个已隐藏` : ""}`;
    return "把自有 API Key 的模型加入 Claude 的模型选择器";
  };
  const subtitle = listLine();

  // The provider a dialog is about, as the page shows it now; it may have changed since the dialog opened.
  const about = dialog && "providerId" in dialog ? (providers.find((provider) => provider.id === dialog.providerId) ?? null) : null;

  const dialogs = (
    <>
      {dialog?.kind === "addProvider" ? (
        <AddProviderDialog onClose={closeDialog} onAdded={addProvider} />
      ) : null}
      {dialog?.kind === "editProvider" && about ? (
        <EditProviderDialog
          provider={about}
          onClose={closeDialog}
          onSaved={(input) => save(about.id, () => input).then((outcome) => {
            if (outcome.ok) toast.show(`已保存 ${about.label}`);
            return outcome;
          })}
          onDeleted={() => removeProvider(about.id)}
        />
      ) : null}
      {dialog?.kind === "addModels" && about ? (
        <AddModelsDialog
          provider={about}
          onClose={closeDialog}
          onAdded={(models) => save(about.id, (latest) => withModelsAdded(latest, models)).then((outcome) => {
            if (outcome.ok) toast.show(`已添加 ${models.length} 个模型到选择器`);
            return outcome;
          })}
        />
      ) : null}
      {dialog?.kind === "model" && about ? (
        <ModelDialog
          provider={about}
          modelId={dialog.modelId}
          onClose={closeDialog}
          onSave={(fields) => save(about.id, (latest) => (dialog.modelId
            ? withModelEdited(latest, dialog.modelId, fields)
            : withModelsAdded(latest, [fields]))).then((outcome) => {
            if (outcome.ok) toast.show(dialog.modelId ? `已保存 ${modelName(fields)}` : `已添加 ${modelName(fields)}`);
            return outcome;
          })}
          onRemove={async () => {
            const target = about.models.find((model) => model.id === dialog.modelId);
            if (!target) return { ok: false, error: "没有要移除的模型" };
            const outcome = await save(about.id, (latest) => withoutModel(latest, target.id));
            if (outcome.ok) toast.show(`已移除 ${modelName(target)}`);
            return outcome;
          }}
        />
      ) : null}
    </>
  );

  const rail = (
    <View
      style={{
        width: RAIL_WIDTH,
        flexShrink: 0,
        backgroundColor: c.surface,
        borderRightWidth: 1,
        borderRightColor: c.line,
      }}
    >
      {/* No title of its own: the host's tab and sidebar entry already name the screen. */}
      <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 8 }}>
        <Text style={{ ...type.label, color: c.muted }}>接入来源</Text>
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 8, gap: 2 }}>
        <SourceRow label="全部模型" count={counts.inPicker} active={sourceId === null} onPress={() => select(null)} />
        {providers.map((provider) => (
          <SourceRow
            key={provider.id}
            label={provider.label}
            count={pickerCount(provider)}
            status={sourceStatus(provider)}
            active={sourceId === provider.id}
            onPress={() => select(provider.id)}
          />
        ))}
      </ScrollView>
      <View style={{ padding: 12, borderTopWidth: 1, borderTopColor: c.line }}>
        <Button icon="Plus" label="添加 Provider" onPress={startAdd} />
      </View>
    </View>
  );

  const list = (
    <View style={{ flex: 1, minWidth: 0 }}>
      <PaneHeader
        stacked={!wide}
        title={title}
        subtitle={subtitle}
        tags={selected && sourceStatus(selected) !== "on" ? (
          <Tag label={sourceStatus(selected) === "noKey" ? "未配 Key" : "已停用"} tone={sourceStatus(selected) === "noKey" ? "warning" : "neutral"} />
        ) : undefined}
        actions={
          <>
            {selected === null && providers.length > 0 ? (
              <View style={{ width: 220 }}>
                <SearchField value={query} onChange={setQuery} placeholder="搜索模型" />
              </View>
            ) : null}
            {wide ? null : <Button icon="Plus" label="添加 Provider" onPress={startAdd} />}
          </>
        }
      />
      {/* Without the rail, the sources become a row of chips above the list. */}
      {wide || providers.length === 0 ? null : (
        <SourceChips
          providers={providers}
          countOf={(provider) => pickerCount(provider)}
          total={counts.inPicker}
          sourceId={sourceId}
          onSelect={select}
        />
      )}
      {providers.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center" }}>
          <EmptyState
            icon="Boxes"
            title="还没有 Provider"
            detail="选一个预设，填上 API Key，它的模型就会进入 Claude 的选择器"
            action={<Button tone="primary" icon="Plus" label="添加第一个 Provider" onPress={startAdd} />}
          />
        </View>
      ) : groups.length === 0 ? (
        <EmptyState
          icon="Search"
          title="没有匹配的模型"
          detail="换个关键词，或清空搜索"
          action={query ? <Button label="清空搜索" onPress={() => setQuery("")} /> : undefined}
        />
      ) : (
        <ScrollView
          ref={listScroll}
          onScroll={onListScroll}
          scrollEventThrottle={64}
          contentContainerStyle={{ padding: 12, paddingBottom: 24, gap: 16 }}
        >
          {groups.map(({ provider, models }) => {
            const status = sourceStatus(provider);
            return (
              <View key={provider.id} style={{ gap: 2 }}>
                <ProviderBar
                  provider={provider}
                  status={status}
                  wraps={wraps}
                  titled={selected === null}
                  onSelect={selected === null ? () => select(provider.id) : undefined}
                  onEdit={() => setDialog({ kind: "editProvider", providerId: provider.id })}
                  onAdd={() => setDialog({ kind: "addModels", providerId: provider.id })}
                  onToggle={(enabled) => {
                    void flip(
                      provider.id,
                      (latest) => ({ ...latest, enabled }),
                      enabled
                        ? `已启用 ${provider.label}，模型回到选择器`
                        : `已停用 ${provider.label}，模型已从选择器移除`,
                    );
                  }}
                />
                {status === "noKey" ? (
                  <Text style={{ ...type.small, color: c.warningText, paddingHorizontal: 12, paddingVertical: 6 }}>
                    没有可用的 Key：点「编辑连接」补上，之后才能启用和修改模型
                  </Text>
                ) : null}
                {models.map((model, index) => (
                  <Fragment key={model.id}>
                    {index > 0 ? <Divider /> : null}
                    <ModelRow
                      provider={provider}
                      model={model}
                      wraps={wraps}
                      reveal={reveal}
                      onToggle={(enabled) => {
                        // The switch is its own feedback; only a failure needs saying.
                        void flip(provider.id, (latest) => withModelSwitched(latest, model.id, enabled));
                      }}
                      onEdit={() => setDialog({ kind: "model", providerId: provider.id, modelId: model.id })}
                    />
                  </Fragment>
                ))}
              </View>
            );
          })}
        </ScrollView>
      )}
      {dialogs}
    </View>
  );

  if (wide) {
    return (
      <View testID="claude-models-page" style={{ flex: 1, flexDirection: "row", backgroundColor: c.bg }}>
        {rail}
        {list}
      </View>
    );
  }
  return (
    <View testID="claude-models-page" style={{ flex: 1, backgroundColor: c.bg }}>
      {list}
    </View>
  );
}

/**
 * The sources as a row of chips, where the window is too narrow for the rail.
 * The chosen chip is scrolled into view, so choosing one from the list below
 * still shows which one is on.
 */
function SourceChips({
  providers,
  countOf,
  total,
  sourceId,
  onSelect,
}: {
  providers: ProviderView[];
  countOf(provider: ProviderView): number;
  total: number;
  sourceId: string | null;
  onSelect(id: string | null): void;
}) {
  const scroller = useRef<ScrollViewType>(null);
  /** Where each chip starts, as the row last laid them out. */
  const [starts, setStarts] = useState<Record<string, number>>({});
  const at = (id: string | null) => (id === null ? 0 : starts[id] ?? 0);

  useEffect(() => {
    // Chosen from the list below, the chip may sit beyond the row's right edge.
    if (sourceId !== null) scroller.current?.scrollTo({ x: Math.max(0, at(sourceId) - 16), animated: false });
  }, [sourceId, starts]);

  const measured = (id: string) => (event: LayoutChangeEvent) => {
    const x = layoutX(event);
    if (x === null) return;
    setStarts((current) => (current[id] === x ? current : { ...current, [id]: x }));
  };

  const chip = (id: string | null, label: string) => (
    <View onLayout={id === null ? undefined : measured(id)}>
      <ChoicePill label={label} active={sourceId === id} onPress={() => onSelect(id)} />
    </View>
  );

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
        {chip(null, `全部 ${total}`)}
        {providers.map((provider) => chip(provider.id, `${provider.label} ${countOf(provider)}`))}
      </View>
    </ScrollView>
  );
}

/** A source in the rail: its name, how many of its models the picker offers, and why if none. */
function SourceRow({
  label,
  count,
  status,
  active,
  onPress,
}: {
  label: string;
  count: number;
  /** Absent for 「全部」, which is never off. */
  status?: SourceStatus;
  active: boolean;
  onPress(): void;
}) {
  const c = useKit();
  return (
    <Hoverable
      accessibilityRole="button"
      accessibilityLabel={status === undefined ? "全部模型" : `${label} 的模型`}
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
      {status === undefined ? (
        <Icon name="LayoutGrid" size={14} color={active ? c.accent : c.muted} />
      ) : (
        <StatusDot color={dotColor(status, c)} label={status === "on" ? "已启用" : status === "noKey" ? "未配 Key" : "已停用"} />
      )}
      <Text numberOfLines={1} style={{ ...type.body, fontWeight: active ? "600" : "400", color: c.text, flex: 1 }}>
        {label}
      </Text>
      <Text style={{ ...type.small, ...nums, color: active ? c.mutedOnTint : c.muted }}>{count}</Text>
    </Hoverable>
  );
}

function dotColor(status: SourceStatus, c: ReturnType<typeof useKit>): string {
  return status === "on" ? c.success : status === "noKey" ? c.warning : c.faint;
}

/**
 * The row above a source's models: what it is and what can be done to it as
 * a whole. Pressing its name narrows the list to this source, the way the
 * rail does.
 */
function ProviderBar({
  provider,
  status,
  wraps,
  /** Whether the bar leads with the source's name; the header above a lone source already says it. */
  titled,
  onSelect,
  onEdit,
  onAdd,
  onToggle,
}: {
  provider: ProviderView;
  status: SourceStatus;
  wraps: boolean;
  titled: boolean;
  onSelect?(): void;
  onEdit(): void;
  onAdd(): void;
  onToggle(enabled: boolean): void;
}) {
  const c = useKit();
  // Sideways the facts take the room left; stacked, `flex: 1` would be height.
  const identity = (
    <View style={{ flex: wraps ? undefined : 1, minWidth: 0, gap: 2 }}>
      {titled ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <StatusDot
            color={dotColor(status, c)}
            label={status === "on" ? "已启用" : status === "noKey" ? "未配 Key" : "已停用"}
          />
          <Text numberOfLines={1} style={{ ...type.heading, color: c.text, flexShrink: 1 }}>
            {provider.label}
          </Text>
          {status === "off" ? <Tag label="已停用" /> : null}
          {status === "noKey" ? <Tag label="未配 Key" tone="warning" /> : null}
        </View>
      ) : null}
      <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flexShrink: 1 }}>
        {`${provider.models.length} 个模型${provider.keyHint ? ` · Key ${provider.keyHint}` : ""} · ${displayAddress(provider.baseUrl)}`}
      </Text>
    </View>
  );
  return (
    <View
      style={{
        flexDirection: wraps ? "column" : "row",
        alignItems: wraps ? "stretch" : "center",
        gap: wraps ? 4 : 10,
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: 6,
      }}
    >
      {onSelect && titled ? (
        <Hoverable
          accessibilityRole="button"
          accessibilityLabel={`只看 ${provider.label} 的模型`}
          onPress={onSelect}
          style={({ hovered, pressed }) => ({
            flex: wraps ? undefined : 1,
            minWidth: 0,
            marginHorizontal: -6,
            paddingHorizontal: 6,
            borderRadius: radius.control,
            ...transition,
            backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
          })}
        >
          {identity}
        </Hoverable>
      ) : (
        identity
      )}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
        <Button
          size="sm"
          tone="ghost"
          icon="Plug"
          label="编辑连接"
          accessibilityLabel={`编辑 ${provider.label} 的连接`}
          onPress={onEdit}
        />
        <Button
          size="sm"
          tone="ghost"
          icon="Plus"
          label="添加模型"
          accessibilityLabel={`给 ${provider.label} 添加模型`}
          // Nothing can be saved for a source without a key, so adding waits for 「编辑连接」.
          disabled={!provider.keyConfigured}
          onPress={onAdd}
        />
        <Switch
          accessibilityLabel={`${provider.enabled ? "停用" : "启用"} ${provider.label}`}
          value={provider.enabled}
          disabled={!provider.keyConfigured}
          onValueChange={onToggle}
        />
      </View>
    </View>
  );
}

/**
 * One model: what the picker calls it, its id and window, and — all saving
 * at once — the switch that offers it or hides it, a live test, and the
 * pencil that opens its fields.
 */
function ModelRow({
  provider,
  model,
  wraps,
  reveal,
  onToggle,
  onEdit,
}: {
  provider: ProviderView;
  model: ModelEntry;
  wraps: boolean;
  /** Scrolls the list, if it must, to show the result the row is about to grow. */
  reveal(grown: { current: ViewType | null }): void;
  onToggle(enabled: boolean): void;
  onEdit(): void;
}) {
  const c = useKit();
  const testRpc = useRpc(testModelRpc);
  const name = modelName(model);
  const enabled = isModelEnabled(model);
  const usable = provider.keyConfigured;
  // A model is in the picker only while its source is: a stopped source takes
  // its models out together, and their own switches wait for it to come back.
  const inPicker = enabled && isInMenu(provider);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const resultBox = useRef<ViewType>(null);
  useLayoutEffect(() => {
    if (result) reveal(resultBox);
  }, [result, reveal]);

  /** One minimal live request with the stored key: endpoint and this model id verified. */
  const runTest = async () => {
    if (testing) return;
    setTesting(true);
    setResult(null);
    try {
      const outcome = await testRpc({
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        protocol: provider.protocol,
        authHeader: provider.authHeader,
        model: model.id,
      });
      setResult(
        outcome.ok
          ? { ok: true, text: `连通正常 · ${outcome.latencyMs ?? "?"} ms${outcome.reply ? ` · 回复「${outcome.reply}」` : ""}` }
          : { ok: false, text: outcome.error ?? "未知错误" },
      );
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const named = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text
        numberOfLines={1}
        style={{ ...type.body, fontWeight: "500", color: inPicker ? c.text : c.muted, flexShrink: 1 }}
      >
        {name}
      </Text>
      <Tag mono label={model.contextWindow && model.contextWindow >= 4096 ? formatWindow(model.contextWindow) : "默认 200k"} />
    </View>
  );
  const id = (
    <Text numberOfLines={1} style={{ ...type.label, ...mono, color: c.muted }}>
      {model.id}
    </Text>
  );
  const test = (
    <Button
      size="sm"
      tone="ghost"
      icon="Zap"
      label="测试"
      accessibilityLabel={`测试 ${name}`}
      busy={testing}
      disabled={!usable}
      onPress={() => { void runTest(); }}
    />
  );
  const edit = (
    <IconButton
      icon="Pencil"
      label={`编辑模型 ${name}`}
      size={24}
      iconSize={14}
      disabled={!usable}
      onPress={onEdit}
    />
  );
  const toggle = (
    <Switch
      accessibilityLabel={`在选择器里显示 ${name}`}
      value={enabled}
      disabled={!usable || !provider.enabled}
      onValueChange={onToggle}
    />
  );

  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          {named}
          {wraps ? null : id}
        </View>
        {wraps ? toggle : test}
        {wraps ? null : edit}
        {wraps ? null : toggle}
      </View>
      {/* A narrow pane puts the id on a second line, with the two actions after it. */}
      {wraps ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ flex: 1, minWidth: 0 }}>{id}</View>
          {test}
          {edit}
        </View>
      ) : null}
      {result ? (
        <View ref={resultBox}>
          <Notice tone={result.ok ? "success" : "danger"}>{result.text}</Notice>
        </View>
      ) : null}
    </View>
  );
}
