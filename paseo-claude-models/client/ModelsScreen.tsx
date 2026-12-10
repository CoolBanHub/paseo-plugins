import { useCallback, useEffect, useState } from "react";
import { Text, View, useWindowDimensions } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { listProvidersRpc, saveProviderRpc, type ProviderView } from "../shared/contracts";
import { PresetPicker, ProviderEditor } from "./ProviderEditor";
import {
  Button,
  EmptyState,
  Hoverable,
  KitProvider,
  Notice,
  PaneHeader,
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
import { LIST_WIDTH, WIDE_MIN_WIDTH } from "./layout";

/**
 * Standalone management screen (sidebar entry "Claude 模型管理"): provider list on
 * the left, the selected provider's editor on the right. Narrow windows stack
 * the two panes and navigate between them with a back button. Toggling a
 * provider's switch saves immediately (models join/leave the Claude picker);
 * everything else is a draft until the editor's save action.
 */

type Selection =
  | { kind: "none" }
  | { kind: "picker" }
  | { kind: "new"; presetId: string }
  | { kind: "provider"; id: string };

/**
 * What the last list request came to. A failed read is not "no providers" —
 * the store may be damaged — so it stays visible until a retry succeeds.
 */
type LoadState = "loading" | "ready" | { failed: string };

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

  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [load, setLoad] = useState<LoadState>("loading");
  const [selection, setSelection] = useState<Selection>({ kind: "none" });
  const [editorDirty, setEditorDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Bumped to remount the editor after an out-of-band toggle of its provider. */
  const [editorNonce, setEditorNonce] = useState(0);
  const wide = useWindowDimensions().width >= WIDE_MIN_WIDTH;

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok) {
        setProviders(result.providers);
        setLoad("ready");
      } else {
        setLoad({ failed: result.error ?? "未知错误" });
      }
    } catch (err) {
      setLoad({ failed: err instanceof Error ? err.message : String(err) });
    }
  }, [listRpc]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const retry = useCallback(() => {
    setLoad("loading");
    void reload();
  }, [reload]);

  const onDirtyChange = useCallback((dirty: boolean) => {
    setEditorDirty(dirty);
  }, []);

  /** Switching panes is blocked while the editor holds unsaved edits. */
  const guardUnsaved = useCallback(() => {
    if (!editorDirty) return true;
    toast.error("有未保存的修改，请先保存或放弃");
    return false;
  }, [editorDirty, toast]);

  const selectProvider = useCallback((id: string) => {
    if (!guardUnsaved()) return;
    setSelection({ kind: "provider", id });
  }, [guardUnsaved]);

  const startNew = useCallback(() => {
    if (!guardUnsaved()) return;
    setSelection({ kind: "picker" });
  }, [guardUnsaved]);

  const backToList = useCallback(() => {
    if (!guardUnsaved()) return;
    setSelection({ kind: "none" });
  }, [guardUnsaved]);

  /** The sidebar switch saves immediately: enabled providers feed the picker. */
  const toggle = useCallback(async (provider: ProviderView, enabled: boolean) => {
    if (busy) return;
    if (selection.kind === "provider" && selection.id === provider.id && editorDirty) {
      toast.error("这个 Provider 有未保存的修改，请先保存或放弃再启停");
      return;
    }
    setBusy(true);
    try {
      const result = await saveRpc({
        id: provider.id,
        label: provider.label,
        baseUrl: provider.baseUrl,
        protocol: provider.protocol,
        authHeader: provider.authHeader,
        enabled,
        models: provider.models,
        env: provider.env,
        aliasOverrides: provider.aliasOverrides,
      });
      if (result.ok) {
        setProviders(result.providers);
        toast.show(
          enabled
            ? `已启用 ${provider.label}，模型回到选择器`
            : `已停用 ${provider.label}，模型已从选择器移除`,
        );
        // Remount the editor of the same provider so its form reflects the toggle.
        if (selection.kind === "provider" && selection.id === provider.id) {
          setEditorNonce((nonce) => nonce + 1);
        }
      } else {
        toast.error(`操作失败：${result.error ?? "未知错误"}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [busy, editorDirty, saveRpc, selection, toast]);

  /** After saving a new provider, switch the pane onto the created entry. */
  const onSaved = useCallback((saved: ProviderView[]) => {
    if (selection.kind === "new") {
      const known = new Set(providers.map((provider) => provider.id));
      const created = saved.find((provider) => !known.has(provider.id));
      setSelection(created ? { kind: "provider", id: created.id } : { kind: "none" });
    }
    setProviders(saved);
  }, [providers, selection.kind]);

  const onDeleted = useCallback((saved: ProviderView[]) => {
    setProviders(saved);
    setSelection({ kind: "none" });
  }, []);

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

  const selected = selection.kind === "provider"
    ? providers.find((provider) => provider.id === selection.id) ?? null
    : null;
  const enabledModelCount = providers
    .filter((provider) => provider.enabled)
    .reduce((count, provider) => count + provider.models.length, 0);

  const emptyState = (
    <EmptyState
      icon="Boxes"
      title="还没有 Provider"
      detail="选一个预设开始：端点、鉴权与常用模型已预填，全部可改。保存后其模型出现在 Claude 的模型选择器（描述为「自定义模型 · …」）"
      action={
        <Button
          tone="primary"
          icon="Plus"
          label="添加第一个 Provider"
          accessibilityLabel="新建 Provider"
          onPress={startNew}
        />
      }
    />
  );

  const listPane = (
    <View
      style={{
        width: wide ? LIST_WIDTH : undefined,
        flex: wide ? undefined : 1,
        backgroundColor: c.surface,
        borderRightWidth: wide ? 1 : 0,
        borderRightColor: c.line,
      }}
    >
      <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text numberOfLines={1} style={{ ...type.title, color: c.text, flexShrink: 1 }}>
            Claude 模型管理
          </Text>
          {providers.length > 0 ? (
            // The pane is too narrow for the button's full name, so it reads 「新建」
            // here and keeps its full name for screen readers.
            <Button size="sm" icon="Plus" label="新建" accessibilityLabel="新建 Provider" onPress={startNew} />
          ) : null}
        </View>
        <Text numberOfLines={2} style={{ ...type.small, color: c.muted }}>
          把自有 API Key 的模型（DeepSeek、GLM、Kimi 等）加入 Claude 的模型选择器
        </Text>
        {providers.length > 0 ? (
          <Text numberOfLines={2} style={{ ...type.small, ...nums, color: c.muted, marginTop: 4 }}>
            {providers.length} 个 Provider · {enabledModelCount} 个模型在选择器
          </Text>
        ) : null}
      </View>
      {providers.length === 0 ? (
        // Side by side, the empty state and its one action live in the detail pane.
        wide ? null : emptyState
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 8, gap: 2 }}>
          {providers.map((provider) => (
            <ProviderRow
              key={provider.id}
              provider={provider}
              selected={selection.kind === "provider" && selection.id === provider.id}
              busy={busy}
              onSelect={() => selectProvider(provider.id)}
              onToggle={(value) => { void toggle(provider, value); }}
            />
          ))}
        </ScrollView>
      )}
    </View>
  );

  let detailPane;
  if (selection.kind === "picker") {
    // Stacked panes have no list to click, so the picker needs its own way back.
    detailPane = (
      <PresetPicker
        onPick={(presetId) => setSelection({ kind: "new", presetId })}
        onBack={wide ? undefined : backToList}
      />
    );
  } else if (selection.kind === "new" || selected !== null) {
    detailPane = (
      <ProviderEditor
        key={selection.kind === "new" ? `new-${selection.presetId}` : `provider-${selected?.id}-${editorNonce}`}
        initial={selection.kind === "new" ? null : selected}
        presetId={selection.kind === "new" ? selection.presetId : "custom"}
        wide={wide}
        showBack={!wide}
        onBack={backToList}
        onDirtyChange={onDirtyChange}
        onSaved={onSaved}
        onDeleted={onDeleted}
      />
    );
  } else {
    const hint = providers.length === 0 ? emptyState : (
      <EmptyState
        icon="Boxes"
        title="选择一个 Provider 查看"
        detail="从左侧选择一个 Provider 编辑，或点右上角的「新建」；请求经本机代理按所选模型路由到对应厂商"
      />
    );
    detailPane = (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
        {hint}
      </View>
    );
  }

  if (wide) {
    return (
      <View style={{ flex: 1, flexDirection: "row", backgroundColor: c.bg }}>
        {listPane}
        <View style={{ flex: 1, minWidth: 0 }}>{detailPane}</View>
      </View>
    );
  }
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      {selection.kind === "none" ? listPane : detailPane}
    </View>
  );
}

function ProviderRow({
  provider, selected, busy, onSelect, onToggle,
}: {
  provider: ProviderView;
  selected: boolean;
  busy: boolean;
  onSelect(): void;
  onToggle(enabled: boolean): void;
}) {
  const c = useKit();
  const shown = provider.models.slice(0, 2);
  const hidden = provider.models.length - shown.length;
  return (
    <Hoverable
      accessibilityRole="button"
      accessibilityLabel={`编辑 ${provider.label}`}
      disabled={busy}
      onPress={onSelect}
      style={({ hovered, pressed }) => ({
        // The marker keeps its width on every row, so selecting one does not shift its text.
        borderLeftWidth: 2,
        borderLeftColor: selected ? c.brand : "transparent",
        borderRadius: radius.control,
        paddingHorizontal: 6,
        paddingVertical: 7,
        gap: 2,
        ...transition,
        backgroundColor: selected ? c.selectedWash : pressed ? c.press : hovered ? c.hover : "transparent",
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <StatusDot color={provider.enabled ? c.success : c.faint} label={provider.enabled ? "已启用" : "已停用"} />
        <Text numberOfLines={1} style={{ ...type.body, fontWeight: "500", color: c.text, flexShrink: 1 }}>
          {provider.label}
        </Text>
        <Switch
          accessibilityLabel={`${provider.enabled ? "停用" : "启用"} ${provider.label}`}
          value={provider.enabled}
          disabled={busy}
          onValueChange={onToggle}
        />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 16 }}>
        <Text numberOfLines={1} style={{ ...type.label, ...mono, color: c.muted, flexShrink: 1 }}>
          {provider.baseUrl}
        </Text>
        {!provider.keyConfigured ? <Tag label="未配 Key" tone="warning" /> : null}
      </View>
      {provider.models.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, paddingLeft: 16, paddingTop: 4 }}>
          {shown.map((model) => <Tag key={model.id} mono label={model.label || model.id} />)}
          {hidden > 0 ? <Tag mono label={`+${hidden}`} /> : null}
        </View>
      ) : null}
    </Hoverable>
  );
}
