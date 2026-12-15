import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderModel,
  ProviderMode,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";

// DevEco Code's own modes are build/goal/plan. Labels stay short so they fit
// Paseo's composer pills; descriptions keep the meaning of each mode.
const MODE_LABELS: Readonly<Record<string, Pick<ProviderMode, "label" | "description">>> = {
  build: {
    label: "构建",
    description: "默认模式：按配置的权限执行工具。",
  },
  goal: {
    label: "目标",
    description: "多轮目标驱动，带可验证的终止条件。",
  },
  plan: {
    label: "计划",
    description: "计划模式：禁止编辑工具。",
  },
};

const DEVECO_MODEL_PREFIX = "DevEco Code/";

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map((mode) => {
    const metadata = MODE_LABELS[mode.id];
    return metadata ? { ...mode, ...metadata } : mode;
  });
}

function decorateModels(models: readonly ProviderModel[]): ProviderModel[] {
  return models.map((model) => {
    if (!model.label.startsWith(DEVECO_MODEL_PREFIX)) return model;
    const label = model.label.slice(DEVECO_MODEL_PREFIX.length).trim();
    return label ? { ...model, label } : model;
  });
}

function decorateCatalog(catalog: ProviderCatalog): ProviderCatalog {
  return {
    ...catalog,
    models: decorateModels(catalog.models),
    modes: decorateModes(catalog.modes),
  };
}

function decorateConfig(config: ProviderConfigState): ProviderConfigState {
  return {
    ...config,
    models: decorateModels(config.models),
    modes: decorateModes(config.modes),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const entry = asRecord(block);
    if (!entry || entry.type !== "content") continue;
    const body = asRecord(entry.content);
    if (body?.type === "text" && typeof body.text === "string" && body.text.length > 0) {
      parts.push(body.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function toolDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const input = asRecord(call.input);
  if (!input) return undefined;

  // DevEco reports its write tool as an ACP edit with `content` instead of
  // old/new strings. Paseo's edit row would otherwise lose the written text.
  if (
    call.kind === "edit" &&
    typeof input.filePath === "string" &&
    typeof input.content === "string" &&
    typeof input.oldString !== "string" &&
    typeof input.newString !== "string"
  ) {
    return { type: "write", filePath: input.filePath, content: input.content };
  }

  // DevEco puts a shell call's exit code under rawOutput.metadata.exit.
  if (call.kind === "execute" && typeof input.command === "string") {
    const output = asRecord(call.output);
    const metadata = asRecord(output?.metadata);
    const exitCode =
      typeof metadata?.exit === "number"
        ? metadata.exit
        : typeof output?.exitCode === "number"
          ? output.exitCode
          : undefined;
    const text = contentText(call.content) ?? (typeof output?.output === "string" ? output.output : undefined);
    return {
      type: "shell",
      command: input.command,
      cwd: typeof input.cwd === "string" ? input.cwd : undefined,
      output: text,
      exitCode,
    };
  }

  return undefined;
}

export const devecoTransformer: AcpTransformer = {
  discover(catalog) {
    return decorateCatalog(catalog);
  },
  config(state) {
    return decorateConfig(state);
  },
  toolCall(call) {
    const detail = toolDetail(call);
    return detail ? { ...call, detail } : call;
  },
};
