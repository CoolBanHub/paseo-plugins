import test from "node:test";
import assert from "node:assert/strict";
import { inUseText, savedMessage, withDefaultOrder, withFirst } from "../client/cliOrder.ts";
import { createImmediateSave } from "../client/immediateSave.ts";
import { DSH_SOURCES, type DshCliView, type DshSource } from "../shared/dsh-cli.ts";

/**
 * What the dsh source settings page shows of a change before that change is
 * stored, and what it says of one. The page itself is not drawn here: what it
 * shows comes from these functions, which are tried on views directly.
 */

/** A view with a dsh in every source but PATH, in the order given; the first of them is the one in use. */
function view(order: readonly DshSource[], extra: Partial<DshCliView> = {}): DshCliView {
  const sources = order.map((source, index) => ({
    source,
    found: source === "path" ? null : { location: `/where/${source}`, version: `0.3.0-rc.${9 - index}` },
  }));
  const first = sources.find((one) => one.found !== null);
  return {
    order: [...order],
    custom: false,
    file: "~/plugin-data/dsh/cli.json",
    fileProblem: null,
    unknown: [],
    envBin: null,
    active: first?.found ? { source: first.source, found: first.found } : null,
    sources,
    ...extra,
  };
}

const names = (shown: DshCliView) => shown.sources.map((one) => one.source);

test("a source picked is shown first, in the rows too; the others keep their order", () => {
  const base = view(["global", "desktop", "path", "npx"]);
  const shown = withFirst(base, "npx");
  assert.deepEqual(shown.order, ["npx", "global", "desktop", "path"]);
  // The rows are the same ones, put in the new order: what each says of its dsh is not made anew.
  assert.deepEqual(names(shown), shown.order);
  assert.equal(shown.sources[0], base.sources[3]);
  assert.equal(shown.sources[1], base.sources[0]);
  // Nothing else of the page changes: which dsh is in use is read off the rows.
  assert.equal(shown.active, base.active);
  assert.equal(shown.custom, base.custom);
});

test("the default order restored is shown in the rows too, with nothing left of the order file", () => {
  const base = view(["npx", "global", "desktop", "path"], { custom: true, fileProblem: "notJson", unknown: ["bogus"] });
  const shown = withDefaultOrder(base);
  assert.deepEqual(shown.order, [...DSH_SOURCES]);
  // Before, the rows stayed as they were while the order said the default.
  assert.deepEqual(names(shown), [...DSH_SOURCES]);
  assert.deepEqual(shown.sources[0], { source: "desktop", found: { location: "/where/desktop", version: "0.3.0-rc.7" } });
  assert.equal(shown.sources[2].found, null);
  assert.equal(shown.custom, false);
  assert.equal(shown.fileProblem, null);
  assert.deepEqual(shown.unknown, []);
});

test("the page says which dsh is in use, its version, or why no row is the one", () => {
  assert.equal(inUseText(view(DSH_SOURCES, { active: null })), "没有找到 dsh");
  assert.equal(inUseText(view(["global", ...DSH_SOURCES.filter((source) => source !== "global")])), "现在用的是：npm 全局安装（dsh 0.3.0-rc.9）");
  assert.equal(inUseText(view(DSH_SOURCES, { active: { source: "global", found: { location: "/where/global", version: null } } })), "现在用的是：npm 全局安装");
  assert.equal(
    inUseText(view(DSH_SOURCES, { envBin: "~/pinned/bin.js", active: { source: "DSH_BIN", found: { location: "~/pinned/bin.js", version: null } } })),
    "现在用的是环境变量 DSH_BIN 指定的 dsh（~/pinned/bin.js）",
  );
});

test("once stored, what is said names what the next session will use", () => {
  const base = view(DSH_SOURCES);
  assert.equal(savedMessage(base, { prefer: "global" }), "已保存：新开的会话将使用 DeepSeek Harness 桌面应用");
  assert.equal(savedMessage(base, { prefer: null }), "已恢复默认顺序：新开的会话将使用 DeepSeek Harness 桌面应用");
  assert.equal(savedMessage(view(DSH_SOURCES, { active: null }), { prefer: "global" }), "已保存：还没有找到 dsh");
  assert.equal(
    savedMessage(view(DSH_SOURCES, { active: { source: "DSH_BIN", found: { location: "~/pinned/bin.js", version: null } } }), { prefer: "path" }),
    "已保存：去掉环境变量 DSH_BIN 后按新的顺序查找",
  );
});

test("the change that restores the default order reaches the save, wrapped; asked for as a bare null it would be taken for no change", async () => {
  const stored: unknown[] = [];
  const settled: unknown[] = [];
  const saver = createImmediateSave<{ prefer: DshSource | null }, string>({
    save: async (change) => {
      stored.push(change);
      return "stored";
    },
    settled: (outcome, change) => settled.push([outcome.ok, change]),
  });
  // To the saver a null change is what "nothing is asked for yet" looks like, so it is never saved: this is why the
  // page wraps it.
  saver.ask(null as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(stored, []);

  saver.ask({ prefer: null });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(stored, [{ prefer: null }]);
  assert.deepEqual(settled, [[true, { prefer: null }]]);
});
