import { DSH_SOURCES, type DshCliView, type DshSource } from "../shared/dsh-cli.ts";

/**
 * What the dsh source settings screen says of a view, and what it shows of a
 * change before that change is stored. Pure functions on the view the server
 * answers, so that they are tried without drawing the page.
 */

/** What a source is to the person using the page. */
export const SOURCE_LABELS: Record<DshSource, string> = {
  desktop: "DeepSeek Harness 桌面应用",
  global: "npm 全局安装",
  path: "PATH 上的 dsh",
  npx: "npx 缓存",
};

/** The same, short, for a sentence that names them all. */
export const SOURCE_SHORT: Record<DshSource, string> = {
  desktop: "桌面应用",
  global: "npm 全局",
  path: "PATH",
  npx: "npx 缓存",
};

/** How a source without a dsh gets one. */
export const SOURCE_HINTS: Record<DshSource, string> = {
  desktop: "装 DeepSeek Harness 桌面应用",
  global: "npm install -g @deepseek-ai/dsh",
  path: "终端里 which dsh 找得到的那个",
  npx: "跑过一次 npx @deepseek-ai/dsh 之后才有",
};

/**
 * A change: the source to look in first, or null for the default order. It
 * is wrapped because `createImmediateSave` takes a bare null as "nothing is
 * asked for": asked for as null, restoring the default order was dropped.
 */
export type Change = { prefer: DshSource | null };

/** The rows of `view` put in `order`. */
const inOrder = (view: DshCliView, order: readonly DshSource[]) =>
  order.map((source) => view.sources.find((one) => one.source === source) ?? { source, found: null });

/** `view` with `source` looked in first, the others keeping their order: what is shown while the change is stored. */
export function withFirst(view: DshCliView, source: DshSource): DshCliView {
  const order = [source, ...view.order.filter((one) => one !== source)];
  return { ...view, order, sources: inOrder(view, order) };
}

/**
 * `view` as the default order asks, nothing left in the order file: what is
 * shown while that change is stored. The rows follow the order; before they
 * did not, and the page showed the old rows under a default order.
 */
export function withDefaultOrder(view: DshCliView): DshCliView {
  return {
    ...view,
    order: [...DSH_SOURCES],
    sources: inOrder(view, DSH_SOURCES),
    custom: false,
    fileProblem: null,
    unknown: [],
  };
}

/** What the page says of the dsh a new session is started from. */
export function inUseText(view: DshCliView): string {
  if (!view.active) return "没有找到 dsh";
  const { source, found } = view.active;
  if (source === "DSH_BIN") return `现在用的是环境变量 DSH_BIN 指定的 dsh（${found.location}）`;
  return `现在用的是：${SOURCE_LABELS[source]}${found.version ? `（dsh ${found.version}）` : ""}`;
}

/** What is said once a change is stored: what the next session will use. */
export function savedMessage(view: DshCliView, change: Change): string {
  const leads = change.prefer === null ? "已恢复默认顺序" : "已保存";
  if (!view.active) return `${leads}：还没有找到 dsh`;
  const { source } = view.active;
  if (source === "DSH_BIN") return `${leads}：去掉环境变量 DSH_BIN 后按新的顺序查找`;
  return `${leads}：新开的会话将使用 ${SOURCE_LABELS[source]}`;
}
