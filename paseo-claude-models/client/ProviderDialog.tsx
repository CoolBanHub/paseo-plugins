import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { envKeyPattern, fetchModelsRpc, type ModelEntry, type ProviderInput, type ProviderView } from "../shared/contracts";
import { PROVIDER_PRESETS, type AuthHeader, type ProviderPreset, type ProviderProtocol } from "../shared/presets";
import {
  Button,
  ChoicePill,
  ConfirmButton,
  Dialog,
  DialogFooter,
  Disclosure,
  Field,
  FieldLabel,
  Hoverable,
  IconTile,
  IconButton,
  MONO_FONT,
  Notice,
  Segmented,
  TextField,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import {
  CheckListBar,
  CheckRows,
  EMPTY_MODEL,
  ModelFields,
  modelDraftTouched,
  plain,
  trimmedModel,
  visibleRows,
  type ModelDraft,
} from "./ModelDialogs";
import {
  addressProblem,
  fetchedEntry,
  keyProblem,
  modelName,
  modelProblem,
  providerInput,
  readWindow,
  type ModelProblem,
  type Outcome,
} from "./models";

/**
 * The two dialogs that look after a provider's connection — where it is and
 * how it is asked for its models. The page holds nothing in between: what is
 * typed here is saved by 「保存」 or lost with 「取消」.
 */

type EnvDraft = { key: string; value: string };
type AliasDraft = { opus: string; sonnet: string; haiku: string };

/** What the dialogs hold. The key is whatever was typed; it leaves only in a save. */
type Draft = {
  label: string;
  baseUrl: string;
  apiKey: string;
  protocol: ProviderProtocol;
  authHeader: AuthHeader;
  env: EnvDraft[];
  aliases: AliasDraft;
};

/** Each field's problem, shown under the field; null everywhere means the form may go out. */
type Problems = Partial<Record<"label" | "baseUrl" | "apiKey" | "env" | "models", string>> & { manual?: ModelProblem };

const PROTOCOL_OPTIONS: readonly { value: ProviderProtocol; label: string }[] = [
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "chat", label: "OpenAI Chat Completions" },
];

const AUTH_OPTIONS: readonly { value: AuthHeader; label: string }[] = [
  { value: "bearer", label: "Authorization: Bearer" },
  { value: "x-api-key", label: "x-api-key" },
];

const ALIAS_LABEL = { opus: "Opus（深度任务）", sonnet: "Sonnet（主力）", haiku: "Haiku（后台 / 子代理）" } as const;

/** An icon and a category hue per preset, so the rows tell each other apart at a glance. */
const PRESET_LOOK: Record<string, { icon: string; hue: "blue" | "purple" | "pink" | "teal" | "gold" }> = {
  deepseek: { icon: "Waves", hue: "blue" },
  glm: { icon: "Sparkles", hue: "purple" },
  kimi: { icon: "Moon", hue: "pink" },
  qwen: { icon: "Cloud", hue: "teal" },
  custom: { icon: "Settings2", hue: "gold" },
};

const customPreset = (): ProviderPreset => PROVIDER_PRESETS.find((entry) => entry.id === "custom")!;

const draftFromPreset = (preset: ProviderPreset): Draft => ({
  label: preset.id === "custom" ? "" : preset.label,
  baseUrl: preset.baseUrl,
  apiKey: "",
  protocol: preset.protocol,
  authHeader: preset.authHeader,
  env: Object.entries(preset.env ?? {}).map(([key, value]) => ({ key, value })),
  aliases: { opus: "", sonnet: "", haiku: "" },
});

const draftFromView = (provider: ProviderView): Draft => ({
  label: provider.label,
  baseUrl: provider.baseUrl,
  apiKey: "",
  protocol: provider.protocol,
  authHeader: provider.authHeader,
  env: Object.entries(provider.env ?? {}).map(([key, value]) => ({ key, value })),
  aliases: {
    opus: provider.aliasOverrides?.opus ?? "",
    sonnet: provider.aliasOverrides?.sonnet ?? "",
    haiku: provider.aliasOverrides?.haiku ?? "",
  },
});

/** The draft without the spaces around its values and its empty rows, for telling whether it changed. */
const trimmed = (draft: Draft): Draft => ({
  ...draft,
  label: draft.label.trim(),
  baseUrl: draft.baseUrl.trim(),
  apiKey: draft.apiKey.trim(),
  env: draft.env.map((entry) => ({ key: entry.key.trim(), value: entry.value })).filter((entry) => entry.key || entry.value),
  aliases: { opus: draft.aliases.opus.trim(), sonnet: draft.aliases.sonnet.trim(), haiku: draft.aliases.haiku.trim() },
});

/** The address with its trailing slash off, the way the daemon stores it. */
const bareAddress = (value: string): string => value.trim().replace(/\/+$/, "");

/**
 * Adds a provider: a preset to start from, then its connection and the
 * models it brings. Presets come with an address, an auth scheme and their
 * usual models ticked, so most of the time only the key is left to type.
 */
export function AddProviderDialog({
  onClose,
  onAdded,
}: {
  onClose(): void;
  /** Saves the new provider; the dialog closes when it worked. */
  onAdded(input: ProviderInput): Promise<Outcome>;
}) {
  const c = useKit();
  const fetchRpc = useRpc(fetchModelsRpc);
  /** null while a preset is being chosen. */
  const [presetId, setPresetId] = useState<string | null>(null);
  const preset = PROVIDER_PRESETS.find((entry) => entry.id === presetId) ?? customPreset();
  const [draft, setDraft] = useState<Draft>(() => draftFromPreset(preset));
  /** What the provider will list, each with whether it goes in. */
  const [models, setModels] = useState<{ entry: ModelEntry; included: boolean }[]>([]);
  /** Set while a model is being filled in by hand. */
  const [manual, setManual] = useState<ModelDraft | null>(null);
  const [problems, setProblems] = useState<Problems>({});
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const startPreset = (id: string) => {
    const chosen = PROVIDER_PRESETS.find((entry) => entry.id === id) ?? customPreset();
    setPresetId(id);
    setDraft(draftFromPreset(chosen));
    setModels(chosen.models.map((entry) => ({ entry: { ...entry }, included: true })));
  };

  const patch = (changes: Partial<Draft>) => setDraft((current) => ({ ...current, ...changes }));
  const step = presetId === null ? "preset" : manual ? "manual" : "form";
  const dirty = presetId !== null
    && (JSON.stringify(trimmed(draft)) !== JSON.stringify(trimmed(draftFromPreset(preset)))
      || models.some((model) => !model.included)
      || models.length !== preset.models.length);

  /** Asks the endpoint what it has; what comes back joins the list unticked. */
  const discover = async () => {
    const found: Problems = {};
    const address = addressProblem(draft.baseUrl);
    if (address) found.baseUrl = address;
    const key = keyProblem(draft.apiKey);
    if (key) found.apiKey = key;
    setProblems(found);
    if (Object.keys(found).length) return;
    if (fetching) return;
    setFetching(true);
    setFetchError(null);
    try {
      const result = await fetchRpc({
        baseUrl: draft.baseUrl.trim(),
        authHeader: draft.authHeader,
        apiKey: draft.apiKey.trim(),
      });
      if (!result.ok) {
        setFetchError(`获取失败：${result.error ?? "未知错误"}`);
      } else if (!result.models.length) {
        setFetchError("端点没有返回模型，手动填写 ID 也行");
      } else {
        setModels((current) => {
          const known = new Set(current.map((model) => model.entry.id));
          const additions = result.models
            .filter((model) => !known.has(model.id))
            .map((model) => ({ entry: fetchedEntry(model), included: false }));
          return [...current, ...additions];
        });
      }
    } catch (err) {
      setFetchError(`获取失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFetching(false);
    }
  };

  const addManual = () => {
    if (!manual) return;
    const window = readWindow(manual.contextWindow);
    if (window.problem) {
      setProblems({ manual: { at: "window", text: window.problem } });
      return;
    }
    const why = modelProblem({ id: manual.id, window: window.value }, models.map((model) => model.entry));
    if (why) {
      setProblems({ manual: why });
      return;
    }
    setProblems({});
    setModels((current) => [...current, {
      entry: {
        id: manual.id.trim(),
        label: manual.label.trim(),
        ...(window.value ? { contextWindow: window.value } : {}),
      },
      included: true,
    }]);
    setManual(null);
  };

  const save = async () => {
    const found: Problems = {};
    if (!draft.label.trim()) found.label = "请填写名称";
    const address = addressProblem(draft.baseUrl);
    if (address) found.baseUrl = address;
    const key = keyProblem(draft.apiKey);
    if (key) found.apiKey = key;
    const chosen = models.filter((model) => model.included).map((model) => model.entry);
    if (!chosen.length) found.models = "至少选一个模型";
    setProblems(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    const outcome = await onAdded({
      label: draft.label.trim(),
      baseUrl: draft.baseUrl.trim(),
      protocol: draft.protocol,
      authHeader: draft.authHeader,
      enabled: true,
      models: chosen,
      env: { ...(preset.env ?? {}) },
      aliasOverrides: {},
      apiKey: draft.apiKey.trim(),
    });
    setSaving(false);
    if (outcome.ok) onClose();
    else setFailure(outcome.error);
  };

  const rows = models.map((model) => ({
    id: model.entry.id,
    label: model.entry.label,
    contextWindow: model.entry.contextWindow,
    picked: model.included,
  }));
  const visible = visibleRows(rows, query);
  const included = models.filter((model) => model.included).length;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={presetId === null ? "添加 Provider" : `添加 Provider · ${preset.id === "custom" ? "自定义" : preset.label}`}
      icon="Plus"
      guard={{ dirty: step !== "preset" && (dirty || Boolean(manual && modelDraftTouched(manual))), onDiscard: onClose }}
      footer={(close) => (step === "preset" ? (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
        </DialogFooter>
      ) : (
        <DialogFooter
          leading={manual ? (
            <Button
              tone="ghost"
              icon="List"
              label="返回模型列表"
              onPress={() => {
                setManual(null);
                setProblems({});
              }}
            />
          ) : (
            // Choosing again starts the form over; that is what the button says.
            <Button tone="ghost" icon="ChevronLeft" label="换一个预设" onPress={() => setPresetId(null)} />
          )}
        >
          <Button tone="ghost" label="取消" onPress={close} disabled={saving} />
          {manual ? (
            <Button tone="primary" icon="Plus" label="添加到列表" onPress={addManual} />
          ) : (
            <Button tone="primary" label="添加" busy={saving} onPress={() => { void save(); }} />
          )}
        </DialogFooter>
      ))}
    >
      {presetId === null ? (
        <View style={{ gap: 4 }}>
          {PROVIDER_PRESETS.map((entry) => {
            const look = PRESET_LOOK[entry.id] ?? PRESET_LOOK.custom;
            return (
              <Hoverable
                key={entry.id}
                accessibilityRole="button"
                accessibilityLabel={`用 ${entry.label} 预设添加`}
                onPress={() => startPreset(entry.id)}
                style={({ hovered, pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  padding: 10,
                  borderRadius: radius.control,
                  borderWidth: 1,
                  ...transition,
                  borderColor: hovered || pressed ? c.accent : "transparent",
                  backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
                })}
              >
                <IconTile name={look.icon} color={c[look.hue]} size={32} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ ...type.body, fontWeight: "600", color: c.text }}>
                    {entry.label}
                  </Text>
                  <Text numberOfLines={1} style={{ ...type.small, color: c.muted }}>
                    {entry.description}
                  </Text>
                </View>
              </Hoverable>
            );
          })}
          <Text style={{ ...type.small, color: c.muted, paddingHorizontal: 10, paddingTop: 4 }}>
            预设填好了地址、鉴权和常用模型，下一步都能改
          </Text>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          {failure ? <Notice tone="danger">添加失败：{failure}</Notice> : null}
          <TextField
            {...plain}
            label="名称"
            placeholder={preset.id === "custom" ? "我的 vLLM" : preset.label}
            value={draft.label}
            onChangeText={(label) => patch({ label })}
            error={problems.label}
          />
          <TextField
            {...plain}
            label="API 地址"
            placeholder="https://api.deepseek.com/anthropic"
            value={draft.baseUrl}
            onChangeText={(baseUrl) => patch({ baseUrl })}
            error={problems.baseUrl}
            hint="Anthropic 兼容端点填根地址；OpenAI 兼容端点填到 /v1 之前"
            mono
          />
          <TextField
            {...plain}
            label="API Key"
            placeholder="粘贴 API Key"
            value={draft.apiKey}
            onChangeText={(apiKey) => patch({ apiKey })}
            error={problems.apiKey}
            hint={preset.keyHint}
            secureTextEntry
          />
          <Disclosure label="高级设置" defaultOpen={preset.id === "custom"}>
            <Field label="协议">
              <Segmented
                accessibilityLabel="协议"
                value={draft.protocol}
                options={PROTOCOL_OPTIONS}
                onChange={(protocol) => patch({ protocol })}
              />
            </Field>
            <Field label="鉴权头">
              <Segmented
                accessibilityLabel="鉴权头"
                value={draft.authHeader}
                options={AUTH_OPTIONS}
                onChange={(authHeader) => patch({ authHeader })}
              />
            </Field>
          </Disclosure>
          {manual ? (
            <View style={{ gap: 12 }}>
              <ModelFields
                value={manual}
                onChange={(next) => {
                  setManual(next);
                  setProblems({});
                }}
                connection={{ baseUrl: draft.baseUrl, protocol: draft.protocol, authHeader: draft.authHeader, apiKey: draft.apiKey.trim() }}
                testable
                problem={problems.manual}
              />
            </View>
          ) : (
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <FieldLabel>模型</FieldLabel>
                <Text numberOfLines={1} style={{ ...type.small, color: c.muted, flex: 1 }}>
                  {included} 个将进入选择器
                </Text>
                <Button size="sm" icon="RefreshCw" label="从端点获取" busy={fetching} onPress={() => { void discover(); }} />
                <Button size="sm" icon="Plus" label="手动添加" onPress={() => setManual(EMPTY_MODEL)} />
              </View>
              {fetchError ? <Notice tone="danger">{fetchError}</Notice> : null}
              {problems.models ? (
                <Text style={{ ...type.small, color: c.dangerText }}>{problems.models}</Text>
              ) : null}
              {models.length === 0 ? (
                <Text style={{ ...type.small, color: c.muted }}>
                  这个预设不带模型：从端点获取，或手动添加
                </Text>
              ) : (
                <>
                  {models.length > 8 ? (
                    <CheckListBar
                      rows={rows}
                      query={query}
                      onQuery={setQuery}
                      onBulkPick={(ids, picked) => setModels((current) => current.map((model) => (
                        ids.includes(model.entry.id) ? { ...model, included: picked } : model
                      )))}
                    />
                  ) : null}
                  <CheckRows
                    rows={visible}
                    onToggle={(id) => setModels((current) => current.map((model) => (
                      model.entry.id === id ? { ...model, included: !model.included } : model
                    )))}
                  />
                </>
              )}
            </View>
          )}
        </View>
      )}
    </Dialog>
  );
}

/**
 * Edits where a provider is and how it asks for its models; 「删除」 at the
 * bottom left takes the whole provider, its key included.
 */
export function EditProviderDialog({
  provider,
  onClose,
  onSaved,
  onDeleted,
}: {
  provider: ProviderView;
  onClose(): void;
  /** Saves the changes; the dialog closes when it worked. */
  onSaved(input: ProviderInput): Promise<Outcome>;
  /** Takes the provider away, key included; the dialog closes when it worked. */
  onDeleted(): Promise<Outcome>;
}) {
  const c = useKit();
  const [draft, setDraft] = useState<Draft>(() => draftFromView(provider));
  const initial = draftFromView(provider);
  const [problems, setProblems] = useState<Problems>({});
  const [saving, setSaving] = useState<"save" | "delete" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const dirty = JSON.stringify(trimmed(draft)) !== JSON.stringify(trimmed(initial));
  // The daemon will not send a stored key to an address it was not saved for.
  const addressChanged = bareAddress(draft.baseUrl) !== bareAddress(provider.baseUrl);
  const patch = (changes: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...changes }));
    setProblems({});
  };

  const save = async () => {
    const found: Problems = {};
    if (!draft.label.trim()) found.label = "请填写名称";
    const address = addressProblem(draft.baseUrl);
    if (address) found.baseUrl = address;
    if (addressChanged && !draft.apiKey.trim()) found.apiKey = "API 地址已变更，请重新输入 API Key";
    const env: Record<string, string> = {};
    for (const entry of draft.env) {
      const key = entry.key.trim();
      if (!key) continue;
      if (!envKeyPattern.test(key)) {
        found.env = `环境变量名不合法：${key}`;
        break;
      }
      env[key] = entry.value;
    }
    const aliasOverrides: Record<string, string> = {};
    for (const [alias, chosen] of Object.entries(draft.aliases)) {
      const target = chosen.trim();
      if (target) aliasOverrides[alias] = target;
    }
    setProblems(found);
    if (Object.keys(found).length) return;
    setSaving("save");
    const outcome = await onSaved(providerInput(provider, {
      label: draft.label.trim(),
      baseUrl: draft.baseUrl.trim(),
      protocol: draft.protocol,
      authHeader: draft.authHeader,
      env,
      aliasOverrides,
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    }));
    setSaving(null);
    if (outcome.ok) onClose();
    else setFailure(`没有保存：${outcome.error}`);
  };

  const remove = async () => {
    if (saving) return;
    setSaving("delete");
    const outcome = await onDeleted();
    setSaving(null);
    if (outcome.ok) onClose();
    else setFailure(`没有删除：${outcome.error}`);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`编辑连接 · ${provider.label}`}
      icon="Plug"
      guard={{ dirty, onDiscard: onClose }}
      footer={(close) => (
        <DialogFooter
          leading={(
            <ConfirmButton
              label="删除"
              confirmLabel="确认删除"
              disabled={saving !== null}
              busy={saving === "delete"}
              onConfirm={() => { void remove(); }}
            />
          )}
        >
          <Button tone="ghost" label="取消" onPress={close} disabled={saving !== null} />
          <Button tone="primary" label="保存" busy={saving === "save"} onPress={() => { void save(); }} />
        </DialogFooter>
      )}
    >
      <View style={{ gap: 12 }}>
        {failure ? <Notice tone="danger">{failure}</Notice> : null}
        <TextField
          {...plain}
          label="名称"
          placeholder="DeepSeek"
          value={draft.label}
          onChangeText={(label) => patch({ label })}
          error={problems.label}
        />
        <TextField
          {...plain}
          label="API 地址"
          placeholder="https://api.deepseek.com/anthropic"
          value={draft.baseUrl}
          onChangeText={(baseUrl) => patch({ baseUrl })}
          error={problems.baseUrl}
          hint="Anthropic 兼容端点填根地址；OpenAI 兼容端点填到 /v1 之前"
          mono
        />
        <TextField
          {...plain}
          label="API Key"
          placeholder={
            !provider.keyConfigured
              ? "粘贴 API Key"
              : addressChanged
                ? "API 地址已变更，请重新输入 API Key"
                : `已保存 ${provider.keyHint ?? ""}，留空保持不变`
          }
          value={draft.apiKey}
          onChangeText={(apiKey) => patch({ apiKey })}
          error={problems.apiKey}
          hint={!provider.keyConfigured ? "没有可用的 Key：补上之后才能启用、保存和添加模型" : undefined}
          secureTextEntry
        />
        <Disclosure label="高级设置">
          <Field label="协议">
            <Segmented
              accessibilityLabel="协议"
              value={draft.protocol}
              options={PROTOCOL_OPTIONS}
              onChange={(protocol) => patch({ protocol })}
            />
          </Field>
          <Field label="鉴权头">
            <Segmented
              accessibilityLabel="鉴权头"
              value={draft.authHeader}
              options={AUTH_OPTIONS}
              onChange={(authHeader) => patch({ authHeader })}
            />
          </Field>
          <Field
            label="别名映射"
            hint="Claude Code 内部的 Opus / Sonnet / Haiku 用哪个模型；留「自动」时 Opus / Sonnet 跟随会话所选模型，Haiku 与子代理取快速模型"
          >
            <View style={{ gap: 8 }}>
              {(["opus", "sonnet", "haiku"] as const).map((alias) => (
                <View key={alias} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <Text numberOfLines={2} style={{ ...type.small, color: c.text, width: 132, flexShrink: 0 }}>
                    {ALIAS_LABEL[alias]}
                  </Text>
                  <ChoicePill
                    label="自动"
                    active={draft.aliases[alias] === ""}
                    onPress={() => patch({ aliases: { ...draft.aliases, [alias]: "" } })}
                  />
                  {provider.models.map((model) => (
                    <ChoicePill
                      key={model.id}
                      label={modelName(model)}
                      active={draft.aliases[alias] === model.id}
                      onPress={() => patch({ aliases: { ...draft.aliases, [alias]: model.id } })}
                    />
                  ))}
                </View>
              ))}
            </View>
          </Field>
          <Field
            label="会话环境变量"
            hint="注入到该 Provider 会话的额外变量；值里可用 ${API_KEY} 引用已保存的 Key（推荐）"
          >
            <View style={{ gap: 8 }}>
              {draft.env.map((entry, index) => (
                <View key={`env-${index}`} style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
                  <TextField
                    {...plain}
                    wrapStyle={{ flex: 1 }}
                    label={index === 0 ? "变量名" : undefined}
                    accessibilityLabel="环境变量名"
                    placeholder="Z_AI_API_KEY"
                    value={entry.key}
                    onChangeText={(key) => patch({ env: draft.env.map((item, at) => (at === index ? { ...item, key } : item)) })}
                    mono
                  />
                  <TextField
                    {...plain}
                    wrapStyle={{ flex: 1.4 }}
                    label={index === 0 ? "值" : undefined}
                    accessibilityLabel="环境变量值"
                    placeholder="${API_KEY}"
                    value={entry.value}
                    onChangeText={(value) => patch({ env: draft.env.map((item, at) => (at === index ? { ...item, value } : item)) })}
                    mono
                  />
                  <IconButton
                    icon="X"
                    label="移除环境变量"
                    size={24}
                    iconSize={14}
                    danger
                    onPress={() => patch({ env: draft.env.filter((_, at) => at !== index) })}
                  />
                </View>
              ))}
              <Text style={{ ...type.small, color: c.muted }}>
                <Text style={{ fontFamily: MONO_FONT }}>ANTHROPIC_BASE_URL</Text>
                {" / "}
                <Text style={{ fontFamily: MONO_FONT }}>ANTHROPIC_AUTH_TOKEN</Text>
                {" / "}
                <Text style={{ fontFamily: MONO_FONT }}>ANTHROPIC_API_KEY</Text>
                {" 由插件接管，不可配置"}
              </Text>
              <Button
                icon="Plus"
                label="添加环境变量"
                onPress={() => patch({ env: [...draft.env, { key: "", value: "" }] })}
              />
            </View>
          </Field>
        </Disclosure>
      </View>
    </Dialog>
  );
}
