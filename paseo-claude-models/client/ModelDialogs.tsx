import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, useWindowDimensions, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { fetchModelsRpc, testModelRpc, type FetchedModel, type ModelEntry, type ProviderView } from "../shared/contracts";
import type { AuthHeader, ProviderProtocol } from "../shared/presets";
import { formatWindow } from "./format";
import {
  Button,
  ConfirmButton,
  Dialog,
  DialogFooter,
  EmptyState,
  Hoverable,
  CheckMark,
  Notice,
  SearchField,
  Tag,
  TextField,
  mono,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import { displayAddress, fetchedEntry, modelProblem, modelName, readWindow, type ModelProblem, type Outcome } from "./models";

/**
 * The two dialogs that change one provider's models from the page. Each
 * saves on its own: nothing here is a draft that another save has to
 * remember. A model's fields as a form holds them — the window stays text
 * until it is read.
 */

export type ModelDraft = { id: string; label: string; contextWindow: string };

/** No auto-capitalizing or correcting: these forms hold names, endpoints, ids and keys. */
export const plain = { autoCapitalize: "none", autoCorrect: false } as const;

/**
 * Where a live test sends its request. A key typed in a form wins over the
 * stored one; with no key here, the daemon uses the stored one.
 */
export type Connection = {
  providerId?: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  authHeader: AuthHeader;
  apiKey?: string;
};

export const EMPTY_MODEL: ModelDraft = { id: "", label: "", contextWindow: "" };

/** Whether anything was typed into a model's fields. */
export const modelDraftTouched = (draft: ModelDraft): boolean =>
  Boolean(draft.id.trim() || draft.label.trim() || draft.contextWindow.trim());

/** A model's fields without the spaces around them, for telling whether a form changed. */
export const trimmedModel = (draft: ModelDraft): ModelDraft => ({
  id: draft.id.trim(),
  label: draft.label.trim(),
  contextWindow: draft.contextWindow.trim(),
});

/**
 * One model's three fields with a live test under them. The parent owns the
 * values, so it is the one that knows whether the form was left unsaved.
 */
export function ModelFields({
  value,
  onChange,
  connection,
  testable,
  problem = null,
}: {
  value: ModelDraft;
  onChange(value: ModelDraft): void;
  connection: Connection;
  /** False when there is no key to send; 「编辑连接」 is where one goes. */
  testable: boolean;
  /** Why the fields cannot be saved yet, said under the field it is about. */
  problem?: ModelProblem | null;
}) {
  const c = useKit();
  const testRpc = useRpc(testModelRpc);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  /** One minimal live request: key, endpoint and model id all verified. */
  const runTest = async () => {
    const model = value.id.trim();
    if (!model) {
      setResult({ ok: false, text: "请先填写模型 ID" });
      return;
    }
    if (testing) return;
    setTesting(true);
    setResult(null);
    try {
      const outcome = await testRpc({ ...connection, model });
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

  return (
    <View style={{ gap: 12 }}>
      <TextField
        {...plain}
        label="模型 ID"
        placeholder="glm-5.3 或 glm-5.3[1m]"
        value={value.id}
        onChangeText={(id) => onChange({ ...value, id })}
        error={problem?.at === "id" ? problem.text : undefined}
        hint="必须与厂商一致；要 1M 长上下文就在末尾加 [1m]，转发时自动剥掉"
        mono
      />
      <TextField
        {...plain}
        label="显示名（可选）"
        placeholder="GLM-5.3"
        value={value.label}
        onChangeText={(label) => onChange({ ...value, label })}
        hint="只用于模型选择器，留空就用 ID"
      />
      <TextField
        {...plain}
        label="上下文窗口（可选）"
        placeholder="200000"
        value={value.contextWindow}
        onChangeText={(contextWindow) => onChange({ ...value, contextWindow })}
        error={problem?.at === "window" ? problem.text : undefined}
        hint="留空按 Claude Code 默认的 200k 处理自动压缩"
        mono
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Button
          icon="Zap"
          label="测试"
          accessibilityLabel="测试连通性"
          busy={testing}
          disabled={!testable}
          onPress={() => { void runTest(); }}
        />
        <Text style={{ ...type.small, color: c.muted, flex: 1 }}>
          {testable ? "向端点发一条最小请求，验证 Key、地址与模型 ID" : "没有可用的 API Key，先在「编辑连接」里补上"}
        </Text>
      </View>
      {result ? <Notice tone={result.ok ? "success" : "danger"}>{result.text}</Notice> : null}
    </View>
  );
}

export type CheckRow = {
  id: string;
  label: string;
  contextWindow?: number;
  picked: boolean;
  /** Already in the list: ticked, and not there to be picked again. */
  locked?: boolean;
};

/** A checkable row's height, and what surrounds the rows in the add-models dialog: title bar, padding, search bar, actions. */
const CHECK_ROW_HEIGHT = 32;
const AROUND_CHECK_ROWS = 250;
/** The host keeps this much of the window free around a dialog. */
const AROUND_DIALOG = 48;

/**
 * Whether a list of checkable rows fits the dialog without scrolling. The
 * host's dialog is at most 85% of the window; a list that fits lets it hug,
 * a longer one gets the full height, so the actions stay put while it scrolls.
 */
const checkRowsFit = (rows: number, windowHeight: number): boolean =>
  AROUND_CHECK_ROWS + rows * CHECK_ROW_HEIGHT <= (windowHeight - AROUND_DIALOG) * 0.85;

/** The rows a search leaves, by id or name. */
export const visibleRows = (rows: readonly CheckRow[], query: string): CheckRow[] => {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter((row) => row.id.toLowerCase().includes(needle) || row.label.toLowerCase().includes(needle));
};

/** Checkable rows: tick one to pick it. A locked row says it is already in. */
export function CheckRows({ rows, onToggle }: { rows: readonly CheckRow[]; onToggle(id: string): void }) {
  const c = useKit();
  return (
    <View>
      {rows.map((row) => (
        <Hoverable
          key={row.id}
          accessibilityRole="checkbox"
          accessibilityLabel={`${row.picked && !row.locked ? "取消选择" : "选择"} ${row.id}`}
          aria-checked={row.picked}
          disabled={row.locked}
          onPress={() => onToggle(row.id)}
          style={({ hovered, pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: radius.control,
            ...transition,
            backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
          })}
        >
          <CheckMark value={row.picked} />
          <Text numberOfLines={1} style={{ ...type.body, ...mono, color: row.locked ? c.muted : c.text, flexShrink: 1 }}>
            {row.id}
          </Text>
          {row.label ? (
            <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flexShrink: 1 }}>
              {row.label}
            </Text>
          ) : null}
          {row.contextWindow ? <Tag mono label={formatWindow(row.contextWindow)} /> : null}
          {row.locked ? <Tag label="已添加" /> : null}
        </Hoverable>
      ))}
    </View>
  );
}

/** The search box and the count above checkable rows, with 「全选所见」. */
export function CheckListBar({
  rows,
  query,
  onQuery,
  onBulkPick,
}: {
  rows: readonly CheckRow[];
  query: string;
  onQuery(query: string): void;
  /** Ticks or unticks every row the search leaves, in one go. */
  onBulkPick(ids: readonly string[], picked: boolean): void;
}) {
  const c = useKit();
  const open = visibleRows(rows, query).filter((row) => !row.locked);
  const picked = rows.filter((row) => row.picked && !row.locked).length;
  const allPicked = open.length > 0 && open.every((row) => row.picked);
  return (
    <View style={{ gap: 8 }}>
      <SearchField value={query} onChange={onQuery} placeholder="搜索模型 ID / 显示名" />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flex: 1 }}>
          <Text style={{ fontWeight: "600", color: c.text }}>{picked}</Text>
          {" 个已选"}
          {query.trim() ? ` · ${open.length} 个可添加` : ` · 端点共 ${rows.length} 个`}
        </Text>
        <Button
          size="sm"
          label={allPicked ? "清空所见" : "全选所见"}
          disabled={open.length === 0}
          onPress={() => onBulkPick(open.map((row) => row.id), !allPicked)}
        />
      </View>
    </View>
  );
}

type FetchedState =
  | { status: "loading" }
  | { status: "ready"; models: FetchedModel[] }
  | { status: "failed"; error: string };

/**
 * Adds models to a provider that is saved already: the list its endpoint
 * offers, to tick, with a form for an id the endpoint does not list. What is
 * ticked is saved by 「添加所选」 and nothing before.
 */
export function AddModelsDialog({
  provider,
  onClose,
  onAdded,
}: {
  provider: ProviderView;
  onClose(): void;
  /** Saves the models; the dialog closes when it worked. */
  onAdded(models: ModelEntry[]): Promise<Outcome>;
}) {
  const c = useKit();
  const fetchRpc = useRpc(fetchModelsRpc);
  const [view, setView] = useState<"list" | "manual">("list");
  const [fetched, setFetched] = useState<FetchedState>({ status: "loading" });
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<ModelDraft>(EMPTY_MODEL);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<ModelProblem | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const windowHeight = useWindowDimensions().height;
  /**
   * Set once the list has been too long to fit. It stays set: a search that
   * leaves few rows would otherwise shrink the dialog under the field being
   * typed in.
   */
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(async () => {
    setFetched({ status: "loading" });
    try {
      const result = await fetchRpc({ providerId: provider.id, baseUrl: provider.baseUrl, authHeader: provider.authHeader });
      setFetched(result.ok
        ? { status: "ready", models: result.models }
        : { status: "failed", error: result.error ?? "未知错误" });
    } catch (err) {
      setFetched({ status: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }, [fetchRpc, provider]);
  useEffect(() => {
    void load();
  }, [load]);

  const known = useMemo(() => new Set(provider.models.map((model) => model.id)), [provider]);
  const rows: CheckRow[] = fetched.status === "ready"
    ? fetched.models.map((model) => ({
      id: model.id,
      label: model.label ?? "",
      contextWindow: model.contextWindow,
      picked: known.has(model.id) || picked.has(model.id),
      locked: known.has(model.id),
    }))
    : [];
  useEffect(() => {
    if (rows.length && !checkRowsFit(rows.length, windowHeight)) setExpanded(true);
  }, [rows.length, windowHeight]);
  const visible = visibleRows(rows, query);
  const connection: Connection = {
    providerId: provider.id,
    baseUrl: provider.baseUrl,
    protocol: provider.protocol,
    authHeader: provider.authHeader,
  };
  const toggle = (id: string) => setPicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const run = async (models: ModelEntry[]) => {
    if (saving) return;
    setSaving(true);
    const outcome = await onAdded(models);
    setSaving(false);
    if (outcome.ok) onClose();
    else setFailure(outcome.error);
  };

  const addManual = () => {
    const window = readWindow(draft.contextWindow);
    if (window.problem) {
      setProblem({ at: "window", text: window.problem });
      return;
    }
    const fields = { id: draft.id.trim(), label: draft.label.trim(), ...(window.value ? { contextWindow: window.value } : {}) };
    const why = modelProblem({ id: fields.id, window: window.value }, provider.models);
    if (why) {
      setProblem(why);
      return;
    }
    setProblem(null);
    void run([fields]);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`添加模型 · ${provider.label}`}
      icon="Plus"
      // A list too long to fit gets the dialog's full height; everything else only what it fills.
      fill={view === "list" && expanded}
      guard={{ dirty: view === "manual" && modelDraftTouched(draft), onDiscard: onClose }}
      footer={(close) => (view === "list" ? (
        <DialogFooter
          leading={(
            <Button
              tone="ghost"
              icon="Pencil"
              label="手动填写"
              onPress={() => {
                setView("manual");
                setProblem(null);
                setFailure(null);
              }}
            />
          )}
        >
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            icon="Plus"
            label={picked.size ? `添加所选（${picked.size}）` : "添加所选"}
            disabled={picked.size === 0 || saving}
            busy={saving}
            onPress={() => {
              const chosen = fetched.status === "ready"
                ? fetched.models.filter((model) => picked.has(model.id)).map(fetchedEntry)
                : [];
              void run(chosen);
            }}
          />
        </DialogFooter>
      ) : (
        <DialogFooter
          leading={(
            <Button
              tone="ghost"
              icon="List"
              label="返回列表"
              onPress={() => {
                setView("list");
                setFailure(null);
              }}
            />
          )}
        >
          <Button tone="ghost" label="取消" onPress={close} />
          <Button tone="primary" label="添加" busy={saving} onPress={addManual} />
        </DialogFooter>
      ))}
    >
      {failure ? <Notice tone="danger">添加失败：{failure}</Notice> : null}
      {view === "list" ? (
        <View style={{ gap: 8 }}>
          <CheckListBar
            rows={rows}
            query={query}
            onQuery={setQuery}
            onBulkPick={(ids, on) => setPicked((current) => {
              const next = new Set(current);
              for (const id of ids) {
                if (on) next.add(id);
                else next.delete(id);
              }
              return next;
            })}
          />
          {fetched.status === "loading" ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 32 }}>
              <ActivityIndicator size="small" color={c.muted} />
              <Text style={{ ...type.small, color: c.muted }}>正在从 {displayAddress(provider.baseUrl)} 获取模型列表</Text>
            </View>
          ) : fetched.status === "failed" ? (
            <Notice tone="danger" action={<Button size="sm" label="重试" onPress={() => { void load(); }} />}>
              获取失败：{fetched.error}
            </Notice>
          ) : visible.length > 0 ? (
            <CheckRows rows={visible} onToggle={toggle} />
          ) : (
            <EmptyState
              icon="Search"
              title={query.trim() ? "没有匹配的模型" : "端点没有返回模型"}
              detail={query.trim() ? "换个关键词，或点左下角「手动填写」" : "这个端点不列出它的模型，点左下角「手动填写」"}
            />
          )}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <ModelFields
            value={draft}
            onChange={(next) => {
              setDraft(next);
              setProblem(null);
            }}
            connection={connection}
            testable={provider.keyConfigured}
            problem={problem}
          />
        </View>
      )}
    </Dialog>
  );
}

/**
 * Edits one model's id, name and window, or adds one by hand. 「保存」 puts
 * it straight into the provider; 「移除」 needs the usual second press.
 */
export function ModelDialog({
  provider,
  modelId,
  onClose,
  onSave,
  onRemove,
}: {
  provider: ProviderView;
  /** The model to edit; absent to add one. */
  modelId?: string;
  onClose(): void;
  /** Saves the fields; the dialog closes when it worked. */
  onSave(fields: ModelEntry): Promise<Outcome>;
  /** Takes the model out of the provider; the dialog closes when it is gone. */
  onRemove(): Promise<Outcome>;
}) {
  const model = modelId ? provider.models.find((entry) => entry.id === modelId) : undefined;
  const c = useKit();
  const initial: ModelDraft = model
    ? { id: model.id, label: model.label, contextWindow: model.contextWindow ? String(model.contextWindow) : "" }
    : EMPTY_MODEL;
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState<"save" | "remove" | null>(null);
  const [problem, setProblem] = useState<ModelProblem | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const dirty = JSON.stringify(trimmedModel(draft)) !== JSON.stringify(trimmedModel(initial));
  const onlyModel = Boolean(model) && provider.models.length === 1;

  const save = async () => {
    const window = readWindow(draft.contextWindow);
    if (window.problem) {
      setProblem({ at: "window", text: window.problem });
      return;
    }
    const fields = { id: draft.id.trim(), label: draft.label.trim(), ...(window.value ? { contextWindow: window.value } : {}) };
    // Another model of the same provider must not already carry this id.
    const why = modelProblem({ id: fields.id, window: window.value }, provider.models.filter((entry) => entry !== model));
    if (why) {
      setProblem(why);
      return;
    }
    setProblem(null);
    setPending("save");
    const outcome = await onSave(model ? { ...model, ...fields } : fields);
    setPending(null);
    if (outcome.ok) onClose();
    else setFailure(outcome.error);
  };

  const remove = async () => {
    if (pending) return;
    setPending("remove");
    const outcome = await onRemove();
    setPending(null);
    if (outcome.ok) onClose();
    else setFailure(`没有移除：${outcome.error}`);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={model ? `编辑模型 · ${modelName(model)}` : `添加模型 · ${provider.label}`}
      icon="Boxes"
      guard={{ dirty, onDiscard: onClose }}
      footer={(close) => (
        <DialogFooter
          leading={model && !onlyModel ? (
            <ConfirmButton
              label="移除"
              confirmLabel="确认移除"
              disabled={pending !== null}
              busy={pending === "remove"}
              onConfirm={() => { void remove(); }}
            />
          ) : null}
        >
          <Button tone="ghost" label="取消" onPress={close} disabled={pending !== null} />
          <Button tone="primary" label={model ? "保存" : "添加"} busy={pending === "save"} onPress={() => { void save(); }} />
        </DialogFooter>
      )}
    >
      <View style={{ gap: 12 }}>
        <ModelFields
          value={draft}
          onChange={(next) => {
            setDraft(next);
            setProblem(null);
          }}
          connection={{
            providerId: provider.id,
            baseUrl: provider.baseUrl,
            protocol: provider.protocol,
            authHeader: provider.authHeader,
          }}
          testable={provider.keyConfigured}
          problem={problem}
        />
        {onlyModel ? (
          <Text style={{ ...type.small, color: c.muted }}>
            这是这个来源仅剩的模型，移除前要先添加别的；不想用它，关掉行末的开关就行
          </Text>
        ) : null}
        {failure ? <Notice tone="danger">{failure}</Notice> : null}
      </View>
    </Dialog>
  );
}
