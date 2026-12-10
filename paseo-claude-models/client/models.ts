import type { FetchedModel, ModelEntry, ProviderInput, ProviderView } from "../shared/contracts";
import { modelIdPattern } from "../shared/model-id.ts";

/**
 * What the models screen derives from the provider views, and what it sends
 * back for a change. Every action on the page — a switch, an edit, a model
 * added or removed — is one save of the whole provider, built from the view
 * the page holds; these functions build it. No React here, so tests import
 * the file directly.
 */

/**
 * A model is in the picker unless it was switched off. Entries written before
 * the switch existed carry no flag, and count as on.
 */
export function isModelEnabled(model: Pick<ModelEntry, "enabled">): boolean {
  return model.enabled !== false;
}

/** Whether a provider's models can be in the picker at all: switched on, with a key to send. */
export function isInMenu(provider: ProviderView): boolean {
  return provider.enabled && provider.keyConfigured;
}

/** What the page calls a model: its display name, or its id when it has none. */
export function modelName(model: Pick<ModelEntry, "id" | "label">): string {
  return model.label.trim() || model.id;
}

export type SourceStatus = "on" | "off" | "noKey";

/** Why a provider's models are or are not in the picker. No key comes first: nothing can be saved without one. */
export function sourceStatus(provider: ProviderView): SourceStatus {
  if (!provider.keyConfigured) return "noKey";
  return provider.enabled ? "on" : "off";
}

export type ModelCounts = { inPicker: number; hidden: number };

/** How many models the picker offers, and how many are switched off. Models of a stopped provider are neither. */
export function modelCounts(providers: readonly ProviderView[]): ModelCounts {
  const counts: ModelCounts = { inPicker: 0, hidden: 0 };
  for (const provider of providers) {
    for (const model of provider.models) {
      if (!isModelEnabled(model)) counts.hidden += 1;
      else if (isInMenu(provider)) counts.inPicker += 1;
    }
  }
  return counts;
}

/** The models whose id or name contains the search text, in their stored order. */
export function searchModels(models: readonly ModelEntry[], query: string): ModelEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...models];
  return models.filter((model) => model.id.toLowerCase().includes(needle) || model.label.toLowerCase().includes(needle));
}

/** An address to read: the scheme dropped, as the page shows a provider's endpoint. */
export function displayAddress(baseUrl: string): string {
  return baseUrl.replace(/^https?:\/\//i, "");
}

/**
 * The provider exactly as the save request takes it, so a change on the page
 * sends what is stored plus that one change. The key is left out on purpose:
 * omitted, it keeps the stored one.
 */
export function providerInput(provider: ProviderView, changes: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl,
    protocol: provider.protocol,
    authHeader: provider.authHeader,
    enabled: provider.enabled,
    models: provider.models.map((model) => ({
      id: model.id,
      label: model.label,
      ...(model.description ? { description: model.description } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.enabled === false ? { enabled: false } : {}),
    })),
    env: provider.env,
    aliasOverrides: provider.aliasOverrides,
    ...changes,
  };
}

/*
 * A change is a new view of the provider, not a request: the page shows it at
 * once, and the save sends it as it is (`providerInput`). A model switched
 * back on carries `enabled: true` here; the request leaves the flag out.
 */
/** The provider with one of its models switched on or off in the picker. */
export function withModelSwitched(provider: ProviderView, modelId: string, enabled: boolean): ProviderView {
  return { ...provider, models: provider.models.map((model) => (model.id === modelId ? { ...model, enabled } : model)) };
}

export type ModelFields = { id: string; label: string; contextWindow?: number };

/** The provider with one model's id, name or window replaced. An alias that named the old id follows it. */
export function withModelEdited(provider: ProviderView, modelId: string, fields: ModelFields): ProviderView {
  const aliasOverrides = Object.fromEntries(
    Object.entries(provider.aliasOverrides).map(([alias, target]) => [alias, target === modelId ? fields.id : target]),
  );
  return {
    ...provider,
    models: provider.models.map((model) => (model.id === modelId ? { ...model, ...fields } : model)),
    aliasOverrides,
  };
}

/** The provider without one model. An alias that named it goes back to 「自动」. */
export function withoutModel(provider: ProviderView, modelId: string): ProviderView {
  return {
    ...provider,
    models: provider.models.filter((model) => model.id !== modelId),
    aliasOverrides: Object.fromEntries(
      Object.entries(provider.aliasOverrides).filter(([, target]) => target !== modelId),
    ),
  };
}

/** The provider with models added at the end. Ones it lists already are left as they are. */
export function withModelsAdded(provider: ProviderView, added: readonly ModelEntry[]): ProviderView {
  const known = new Set(provider.models.map((model) => model.id));
  return { ...provider, models: [...provider.models, ...added.filter((model) => !known.has(model.id))] };
}

/**
 * What the page shows once the server has listed the providers: its version
 * of each — a change just saved comes back in the server's own words — except
 * for a provider changed on the page after the list was asked for. That
 * change is newer than the list and still waiting for a save of its own.
 */
export function afterList(
  shown: readonly ProviderView[],
  listed: readonly ProviderView[],
  changedSince: (id: string) => boolean,
): ProviderView[] {
  return listed.map((provider) => {
    const mine = shown.find((candidate) => candidate.id === provider.id);
    return mine && changedSince(provider.id) ? mine : provider;
  });
}

/**
 * Counts the changes made on the page, per provider. Whoever asks the server
 * for its list takes the counts first; a provider counted more since then
 * was changed while the list was on its way (`afterList` keeps that change).
 */
export function changeLog() {
  const counts = new Map<string, number>();
  return {
    note(id: string): void {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    },
    take(): ReadonlyMap<string, number> {
      return new Map(counts);
    },
    since(taken: ReadonlyMap<string, number>, id: string): boolean {
      return (counts.get(id) ?? 0) > (taken.get(id) ?? 0);
    },
  };
}

/** A model as the vendor's endpoint listed it, in the shape the provider stores. */
export function fetchedEntry(model: FetchedModel): ModelEntry {
  return {
    id: model.id,
    label: model.label ?? "",
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
  };
}

/** Why a context window as typed cannot be saved. */
const WINDOW_PROBLEM = "上下文窗口需为不小于 4096 的数字";

/** What a person typed into the context-window field: a number, nothing, or why it is not acceptable. */
export function readWindow(text: string): { value?: number; problem?: string } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 4096) return { problem: WINDOW_PROBLEM };
  return { value };
}

/** Why a model's fields cannot be saved, and the field it is said under. */
export type ModelProblem = { at: "id" | "window"; text: string };

/**
 * Why a model's fields cannot be saved, or null when they can. `existing`
 * holds the provider's other models, so an edit does not collide with itself.
 */
export function modelProblem(
  fields: { id: string; window?: number },
  existing: readonly Pick<ModelEntry, "id">[],
): ModelProblem | null {
  const id = fields.id.trim();
  if (!id) return { at: "id", text: "请填写模型 ID" };
  if (!modelIdPattern.test(id)) return { at: "id", text: "模型 ID 含非法字符（1M 窗口标识只能用小写 [1m] 结尾）" };
  if (existing.some((model) => model.id === id)) return { at: "id", text: "这个模型已经在列表里" };
  if (fields.window !== undefined && (!Number.isInteger(fields.window) || fields.window < 4096)) {
    return { at: "window", text: WINDOW_PROBLEM };
  }
  return null;
}

/** How a save came out: quiet when it worked, carrying the daemon's reason when it did not. */
export type Outcome = { ok: true } | { ok: false; error: string };

/** What is wrong with an address before the daemon is asked; null when it reads as one. */
export function addressProblem(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "请填写 API 地址";
  try {
    new URL(trimmed);
    return null;
  } catch {
    return "API 地址格式不正确，要带上 https://";
  }
}

/** What is wrong with a key as typed; null when the daemon will take it. Never says what the key is. */
export function keyProblem(value: string): string | null {
  if (!value.trim()) return "请填写 API Key";
  const key = value.trim();
  if (key.length < 8 || key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) return "API Key 格式不正确";
  return null;
}
