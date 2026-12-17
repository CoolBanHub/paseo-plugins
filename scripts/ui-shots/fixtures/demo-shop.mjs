import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Builds everything a Git panel is verified with, from nothing, under the
// instance's directory: a fake HOME with git's identity and a few projects.
// Nothing here names the real home directory, and the repositories are rebuilt
// from scratch with fixed authors and dates, so every run gives the same
// commits: stills taken before and after a change show the same repository.
//
//   demoShop(place, { conflict: true })
//
// Without `conflict` the main clone has uncommitted changes of every kind. With
// it those are stashed instead, and a merge that conflicts is left in progress.
//
//   <fakeHome>/.gitconfig           git's identity, and nothing else
//   <fakeHome>/Projects/demo-shop   the main clone: the workspace the panel opens
//   <fakeHome>/Projects/demo-shop-wt  a worktree of it: one commit of its own, two changes not committed
//   <fakeHome>/Projects/platform   a folder of two repositories, for the panel's repository picker
//   <fakeHome>/Projects/notes      a folder that is no repository
//   <dir>/remote.git                origin: a bare repository on disk, until the last line of the build
//   <dir>/other                     a second clone, standing for work pushed elsewhere

export function demoShop(place, { conflict = false } = {}) {
  const V = place.dir;
  const FAKE = place.fakeHome;
  const PROJECTS = join(FAKE, "Projects");
  const SHOP = join(PROJECTS, "demo-shop");
  const WORKTREE = join(PROJECTS, "demo-shop-wt");
  const REMOTE = join(V, "remote.git");
  const OTHER = join(V, "other");
  for (const dir of [FAKE, REMOTE, OTHER, join(place.home, "plugin-data", "git-manager"), place.tmp]) {
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(place.tmp, { recursive: true });
  mkdirSync(FAKE, { recursive: true });
  writeFileSync(
    join(FAKE, ".gitconfig"),
    [
      "[user]",
      "\tname = 林晓",
      "\temail = xiao.lin@example.com",
      "[init]",
      "\tdefaultBranch = main",
      "[advice]",
      "\tdetachedHead = false",
      "[commit]",
      "\tgpgsign = false",
      // A repository of any real size abbreviates hashes to 8 characters and more;
      // a 32-commit one would use 7, which hides the hash column's wrapping.
      "[core]",
      "\tabbrev = 10",
      "",
    ].join("\n"),
  );

// ---- git, with the fake home only --------------------------------------------------------------
const GIT_ENV = { PATH: "/usr/bin:/bin", HOME: FAKE, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LANG: "en_US.UTF-8", TMPDIR: join(V, "tmp") };
const run = (cwd, args, env = {}) => execFileSync("git", args, { cwd, env: { ...GIT_ENV, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Runs git and says how it came out instead of throwing: for the commands that are expected to refuse. */
const tryRun = (cwd, args, env = {}) => {
  try {
    return { code: 0, out: run(cwd, args, env) };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
};

const AUTHORS = [
  ["林晓", "xiao.lin@example.com"],
  ["陈默", "mo.chen@example.com"],
  ["Dana Kim", "dana.kim@example.com"],
];
// Fixed dates: the same commits on every run. The first is a Monday morning three weeks before this was written.
let clock = Date.parse("2026-11-16T09:40:00+08:00");
const advance = (hours) => {
  clock += hours * 3600_000;
};
/** When everything is committed and (unless a commit says otherwise) written: every commit, merges included, gets the clock's time. */
const stamp = (who = 0) => {
  const date = new Date(clock).toISOString();
  return { GIT_COMMITTER_NAME: AUTHORS[who][0], GIT_COMMITTER_EMAIL: AUTHORS[who][1], GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
};

const put = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const drop = (root, path) => rmSync(join(root, path), { force: true });
const move = (root, from, to) => {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  run(root, ["mv", from, to]);
};

/** Stages everything and commits it. `hours` is how long after the commit before it. */
function commit(root, message, { by = 0, hours = 4, differentCommitter = false } = {}) {
  advance(hours);
  const date = new Date(clock).toISOString();
  const [name, email] = AUTHORS[by];
  run(root, ["add", "-A"]);
  run(root, ["commit", "-q", "-m", message], {
    ...stamp(differentCommitter ? (by + 1) % AUTHORS.length : by),
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
  });
}
const merge = (root, branch, message, by = 0) => {
  advance(1);
  run(root, ["merge", "--no-ff", "-q", branch, "-m", message], stamp(by));
};

// ---- demo-shop: the history --------------------------------------------------------------------
mkdirSync(SHOP, { recursive: true });
run(SHOP, ["init", "-q", "-b", "main"]);

put(SHOP, ".gitignore", "node_modules/\ndist/\n.env\ncoverage/\n");
put(SHOP, "README.md", "# demo-shop\n\n一个演示用的商城前端。\n\n## 开发\n\n```sh\nnpm install\nnpm run dev\n```\n\n## 目录\n\n- `src/features/`：按业务域划分的页面和状态\n- `src/api/`：接口客户端\n- `docs/`：设计和约定\n");
put(SHOP, "package.json", `${JSON.stringify({ name: "demo-shop", version: "0.9.0", private: true, type: "module", scripts: { dev: "vite", build: "tsc && vite build", test: "vitest run" } }, null, 2)}\n`);
put(SHOP, "src/app/main.tsx", 'import { render } from "react-dom";\nimport { Router } from "./router";\n\nrender(<Router />, document.getElementById("root")!);\n');
put(SHOP, "src/app/router.tsx", 'export function Router() {\n  return null;\n}\n');
put(SHOP, "src/api/client.ts", 'const BASE = "/api";\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, init);\n  const body = await response.json();\n  return body as T;\n}\n');
put(SHOP, "src/components/Header.tsx", 'export function Header({ title }: { title: string }) {\n  return <header>{title}</header>;\n}\n');
put(SHOP, "src/components/Price.tsx", 'export function Price({ cents }: { cents: number }) {\n  return <span>{(cents / 100).toFixed(0)}</span>;\n}\n');
put(SHOP, "docs/architecture.md", "# 架构\n\n## 分层\n\n页面只和 store 说话，store 只和 api 说话。\n\n## 错误处理\n\n接口错误统一抛 `ApiError`。\n'");
commit(SHOP, "chore: 初始化项目骨架", { hours: 0 });

put(SHOP, "src/features/cart/CartPage.tsx", 'import { cartStore } from "./cartStore";\n\nexport function CartPage() {\n  const items = cartStore((state) => state.items);\n  return <ul>{items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>;\n}\n');
put(SHOP, "src/features/cart/cartStore.ts", 'import { create } from "zustand";\n\nexport const cartStore = create((set) => ({\n  items: [] as { id: string; name: string }[],\n  add: (item: { id: string; name: string }) => set((state) => ({ items: [...state.items, item] })),\n}));\n');
commit(SHOP, "feat: 购物车页面和本地状态");

put(SHOP, "src/api/cart.ts", 'import { request } from "./client";\n\nexport const cartApi = {\n  list: () => request("/cart"),\n  add: (id: string) => request("/cart", { method: "POST", body: JSON.stringify({ id }) }),\n};\n');
commit(SHOP, "feat(cart): 接入购物车接口", { by: 1, hours: 22 });

put(SHOP, "src/features/account/LoginPage.tsx", 'import { login } from "./session";\n\nexport function LoginPage() {\n  return <form onSubmit={(event) => void login(event)}>{/* 表单 */}</form>;\n}\n');
put(SHOP, "src/features/account/session.ts", 'let token: string | null = null;\n\nexport function getToken() {\n  return token;\n}\n\nexport async function login(form: HTMLFormElement) {\n  token = "demo";\n}\n');
commit(SHOP, "feat: 登录页和会话管理", { hours: 6 });

put(SHOP, "src/features/search/SearchBox.tsx", 'import { searchStore } from "./searchStore";\n\nexport function SearchBox() {\n  const query = searchStore((state) => state.query);\n  return <input value={query} placeholder="搜索商品" />;\n}\n');
put(SHOP, "src/features/search/searchStore.ts", 'import { create } from "zustand";\n\nexport const searchStore = create(() => ({ query: "" }));\n');
commit(SHOP, "feat: 站内搜索框", { by: 2, hours: 26 });
run(SHOP, ["tag", "-a", "v0.9.0", "-m", "0.9.0：购物车、登录和搜索的第一版"], stamp());

put(SHOP, "src/features/checkout/CheckoutPage.tsx", 'export function CheckoutPage() {\n  return <main>结算</main>;\n}\n');
commit(SHOP, "feat: 结算页", { by: 1, hours: 8 });

put(SHOP, "src/api/client.ts", 'const BASE = "/api";\n\nexport class ApiError extends Error {\n  constructor(public readonly status: number, message: string) {\n    super(message);\n  }\n}\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, init);\n  const body = await response.json();\n  if (!response.ok) throw new ApiError(response.status, body.message);\n  return body as T;\n}\n');
commit(SHOP, "fix: 请求失败时带上状态码", { hours: 20 });

put(SHOP, "docs/architecture.md", "# 架构\n\n## 分层\n\n页面只和 store 说话，store 只和 api 说话。\n\n## 错误处理\n\n接口错误统一抛 `ApiError`，带状态码；页面按状态码决定提示。\n");
put(SHOP, "docs/release-notes.md", "# 发布记录\n\n## 0.9.0\n\n- 购物车、登录、搜索\n");
commit(SHOP, "docs: 补充错误处理说明，加上发布记录", { by: 2, hours: 30, differentCommitter: true });

put(SHOP, "src/components/Header.tsx", 'export function Header({ title }: { title: string }) {\n  return <header className="header">{title}</header>;\n}\n');
commit(SHOP, "fix: 顶栏在窄屏下换行", { hours: 28 });

// feature/checkout: merged with a merge commit.
run(SHOP, ["checkout", "-q", "-b", "feature/checkout"]);
put(SHOP, "src/features/checkout/payment.ts", 'export const PAYMENT_METHODS = ["alipay", "wechat", "card"] as const;\n');
commit(SHOP, "feat(checkout): 支付方式选择", { by: 1, hours: 3 });
put(SHOP, "src/features/checkout/CheckoutPage.tsx", 'import { PAYMENT_METHODS } from "./payment";\n\nexport function CheckoutPage() {\n  return (\n    <main>\n      <h1>结算</h1>\n      <ul>\n        {PAYMENT_METHODS.map((method) => (\n          <li key={method}>{method}</li>\n        ))}\n      </ul>\n    </main>\n  );\n}\n');
commit(SHOP, "feat(checkout): 地址表单校验", { by: 1, hours: 20 });
put(SHOP, "src/api/orders.ts", 'import { request } from "./client";\n\nexport const ordersApi = {\n  create: (body: unknown) => request("/orders", { method: "POST", body: JSON.stringify(body) }),\n};\n');
commit(SHOP, "feat(checkout): 创建订单接口", { by: 2, hours: 28 });
put(SHOP, "src/features/checkout/coupon.ts", `export function couponMessage(cents: number) {\n  return cents < 0 ? "优惠券金额不能是负数" : null;\n}\n`);
commit(SHOP, "fix(checkout): 优惠券金额为负数时的提示", { hours: 5 });
run(SHOP, ["checkout", "-q", "main"]);
put(SHOP, "src/components/Price.tsx", 'export function Price({ cents }: { cents: number }) {\n  return <span>{(cents / 100).toFixed(2)}</span>;\n}\n');
commit(SHOP, "fix: 金额显示统一保留两位小数", { hours: 30 });
merge(SHOP, "feature/checkout", "Merge branch 'feature/checkout'");
run(SHOP, ["tag", "-a", "v1.0.0", "-m", "1.0.0：结算流程"], stamp(1));

// feature/search: merged too.
run(SHOP, ["checkout", "-q", "-b", "feature/search"]);
put(SHOP, "src/features/search/SearchBox.tsx", 'import { searchStore } from "./searchStore";\n\nexport function SearchBox() {\n  const query = searchStore((state) => state.query);\n  const setQuery = searchStore((state) => state.setQuery);\n  return <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索商品" />;\n}\n');
put(SHOP, "src/features/search/searchStore.ts", 'import { create } from "zustand";\n\nexport const searchStore = create((set) => ({\n  query: "",\n  setQuery: (query: string) => set({ query }),\n}));\n');
commit(SHOP, "feat(search): 搜索词写进 store", { by: 2, hours: 48 });
put(SHOP, "src/api/search.ts", 'import { request } from "./client";\n\nexport const searchApi = {\n  suggest: (query: string) => request(`/search/suggest?q=${encodeURIComponent(query)}`),\n};\n');
commit(SHOP, "feat(search): 联想词接口", { by: 2, hours: 7 });
put(SHOP, "src/features/search/SearchBox.tsx", 'import { searchApi } from "../../api/search";\nimport { searchStore } from "./searchStore";\n\nexport function SearchBox() {\n  const query = searchStore((state) => state.query);\n  const setQuery = searchStore((state) => state.setQuery);\n  return (\n    <input\n      value={query}\n      onChange={(event) => {\n        setQuery(event.target.value);\n        void searchApi.suggest(event.target.value);\n      }}\n      placeholder="搜索商品"\n    />\n  );\n}\n');
commit(SHOP, "feat(search): 输入时请求联想词", { by: 0, hours: 4 });
run(SHOP, ["checkout", "-q", "main"]);
put(SHOP, "src/components/Price.tsx", 'export function Price({ cents, currency = "CNY" }: { cents: number; currency?: string }) {\n  return (\n    <span>\n      {currency} {(cents / 100).toFixed(2)}\n    </span>\n  );\n}\n');
commit(SHOP, "feat: 金额支持币种", { hours: 70 });
merge(SHOP, "feature/search", "Merge branch 'feature/search'", 1);

// hotfix/security-header: from here, and it will conflict with main later.
run(SHOP, ["checkout", "-q", "-b", "hotfix/security-header"]);
put(SHOP, "src/api/client.ts", 'const BASE = "/api";\nconst HEADERS = { "X-Client": "web", "X-Content-Type-Options": "nosniff" };\n\nexport class ApiError extends Error {\n  constructor(public readonly status: number, message: string) {\n    super(message);\n  }\n}\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, { ...init, headers: { ...HEADERS, ...init?.headers } });\n  const body = await response.json();\n  if (!response.ok) throw new ApiError(response.status, body.message);\n  return body as T;\n}\n');
commit(SHOP, "hotfix: 所有请求带上安全响应头", { by: 1, hours: 6 });
run(SHOP, ["checkout", "-q", "main"]);
put(SHOP, "src/api/client.ts", 'const BASE = "/api";\nconst DEFAULTS: RequestInit = { credentials: "include", headers: { "X-Client": "web" } };\n\nexport class ApiError extends Error {\n  constructor(public readonly status: number, message: string) {\n    super(message);\n  }\n}\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, { ...DEFAULTS, ...init, headers: { ...DEFAULTS.headers, ...init?.headers } });\n  const body = await response.json();\n  if (!response.ok) throw new ApiError(response.status, body.message);\n  return body as T;\n}\n');
commit(SHOP, "refactor: 统一请求默认值，带上凭证", { hours: 30 });

// release/1.0: one commit of its own, pushed, never merged.
run(SHOP, ["checkout", "-q", "-b", "release/1.0"]);
put(SHOP, "package.json", `${JSON.stringify({ name: "demo-shop", version: "1.0.1", private: true, type: "module", scripts: { dev: "vite", build: "tsc && vite build", test: "vitest run" } }, null, 2)}\n`);
put(SHOP, "docs/release-notes.md", "# 发布记录\n\n## 1.0.0\n\n- 结算流程\n\n## 0.9.0\n\n- 购物车、登录、搜索\n");
commit(SHOP, "release: 1.0.1 版本号和发布记录", { by: 1, hours: 44 });
run(SHOP, ["tag", "wip"], stamp(1));
run(SHOP, ["checkout", "-q", "main"]);

// Branches that stay local.
run(SHOP, ["checkout", "-q", "-b", "fix/login-redirect"]);
put(SHOP, "src/features/account/LoginPage.tsx", 'import { login } from "./session";\n\nexport function LoginPage({ next = "/" }: { next?: string }) {\n  return <form onSubmit={(event) => void login(event, next)}>{/* 表单 */}</form>;\n}\n');
commit(SHOP, "fix: 登录后跳回原来的页面", { hours: 9 });
put(SHOP, "src/features/account/session.ts", 'let token: string | null = null;\n\nexport function getToken() {\n  return token;\n}\n\nexport async function login(form: HTMLFormElement, next = "/") {\n  token = "demo";\n  location.replace(next);\n}\n');
commit(SHOP, "fix: 外部链接指向登录页时保留来源地址", { hours: 3 });
run(SHOP, ["checkout", "-q", "main"]);

run(SHOP, ["checkout", "-q", "-b", "chore/deps"]);
put(SHOP, ".nvmrc", "22\n");
commit(SHOP, "chore(deps): 固定 Node 版本", { by: 2, hours: 50 });
run(SHOP, ["checkout", "-q", "main"]);

run(SHOP, ["checkout", "-q", "-b", "feature/nav/breadcrumb"]);
put(SHOP, "src/features/nav/Breadcrumb.tsx", 'export function Breadcrumb({ trail }: { trail: string[] }) {\n  return <nav>{trail.join(" / ")}</nav>;\n}\n');
commit(SHOP, "feat(nav): 面包屑组件，支持折叠中间层级", { by: 1, hours: 25 });
run(SHOP, ["checkout", "-q", "main"]);

// ---- origin: pushed from here, then from elsewhere -----------------------------------------------
mkdirSync(REMOTE);
run(REMOTE, ["init", "-q", "--bare", "-b", "main"]);
run(SHOP, ["remote", "add", "origin", REMOTE]);
// What was pushed: main up to here, two branches and the two release tags.
run(SHOP, ["push", "-q", "origin", "main", "release/1.0", "feature/search", "v0.9.0", "v1.0.0"]);
run(SHOP, ["branch", "-q", "--set-upstream-to=origin/main", "main"]);

mkdirSync(join(V, "tmp"), { recursive: true });
run(V, ["clone", "-q", REMOTE, OTHER]);
put(OTHER, "src/api/client.ts", 'const BASE = "/api";\nconst DEFAULTS: RequestInit = { credentials: "include", headers: { "X-Client": "web" } };\n\nexport class ApiError extends Error {\n  constructor(public readonly status: number, message: string) {\n    super(message);\n  }\n}\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, { ...DEFAULTS, ...init, headers: { ...DEFAULTS.headers, ...init?.headers }, signal: AbortSignal.timeout(30_000) });\n  const body = await response.json();\n  if (!response.ok) throw new ApiError(response.status, body.message);\n  return body as T;\n}\n');
commit(OTHER, "fix: 请求超时从 10 秒放宽到 30 秒", { by: 2, hours: 2 });
run(OTHER, ["push", "-q", "origin", "HEAD:main"]);
run(OTHER, ["checkout", "-q", "-b", "feature/legacy-api"]);
put(OTHER, "src/api/legacy.ts", 'import { request } from "./client";\n\nexport const legacyApi = {\n  export: () => request("/legacy/export"),\n};\n');
commit(OTHER, "feat(legacy): 旧版导出接口的兼容层", { by: 2, hours: 20 });
// A message that runs past a row of the log and past a details pane's title, and more files than a phone's
// sheet shows at once: the commit the details are for. Same minute as the one before it, so that no later
// commit moves and the hashes the tour names stay what they are.
put(OTHER, "src/api/legacy.ts", 'import { request } from "./client";\nimport { exportParams } from "./legacy/params";\n\nexport const legacyApi = {\n  export: (query: { from?: string; to?: string; page?: number; pageSize?: number }) => request(`/legacy/export?${exportParams(query)}`),\n};\n');
put(OTHER, "src/api/legacy/params.ts", 'const DAY = 24 * 3600_000;\n\n/** The query of an export: the last thirty days unless a range is given, and no page unless both of its numbers are. */\nexport function exportParams(query: { from?: string; to?: string; page?: number; pageSize?: number }): URLSearchParams {\n  const params = new URLSearchParams();\n  const to = query.to ? Date.parse(query.to) : Date.now();\n  const from = query.from ? Date.parse(query.from) : to - 30 * DAY;\n  params.set("from", new Date(from).toISOString().slice(0, 10));\n  params.set("to", new Date(to).toISOString().slice(0, 10));\n  if (query.page !== undefined && query.pageSize !== undefined) {\n    params.set("page", String(query.page));\n    params.set("pageSize", String(query.pageSize));\n  }\n  return params;\n}\n');
put(OTHER, "src/api/legacy/export.ts", 'import { legacyApi } from "./legacy";\n\nexport const EXPORT_ROW_LIMIT = 10_000;\n\n/** Exports in pages until the server says there is no more, and gives up at the row limit. */\nexport async function exportAll(query: { from?: string; to?: string }) {\n  const rows: string[][] = [];\n  for (let page = 1; page < 1000; page += 1) {\n    const chunk = await legacyApi.export({ ...query, page, pageSize: 500 });\n    rows.push(...chunk.rows);\n    if (chunk.truncated || rows.length >= EXPORT_ROW_LIMIT) break;\n    if (chunk.rows.length < 500) break;\n  }\n  return rows;\n}\n');
put(OTHER, "docs/legacy-export.md", "# 旧版导出接口\n\n`/legacy/export` 给还在用旧客户端的伙伴用，新接入请用 `/export`。\n\n## 参数\n\n- `from`、`to`：时间范围，`YYYY-MM-DD`，缺省最近 30 天\n- `page`、`pageSize`：两个都给才分页\n\n超过 1 万行的导出会截断，响应头里带 `X-Export-Truncated: 1`。\n");
commit(
  OTHER,
  [
    "feat(legacy): 导出接口支持按时间范围筛选，并兼容旧客户端不带分页参数的请求",
    "",
    "旧客户端调 `/legacy/export` 时不带任何参数，这次它们照旧拿到「最近 30 天、一次返回全部」的结果；",
    "返回体里新增的字段它们不读，不受影响。",
    "",
    "- `from`、`to` 缺省为最近 30 天，格式 `YYYY-MM-DD`",
    "- `page` 和 `pageSize` 都给了才分页，只给其一是 400",
    "- 导出超过 1 万行时截断，并在响应头里带 `X-Export-Truncated: 1`",
    "",
    "旧的 `/export/all` 路径再保留一个版本，下个版本删掉。",
  ].join("\n"),
  { by: 2, hours: 0 },
);
run(OTHER, ["push", "-q", "-u", "origin", "feature/legacy-api"]);

// The main clone heard of both: two commits ahead of origin/main, one behind, and a remote branch of its own.
run(SHOP, ["fetch", "-q", "origin"]);

// Two commits nobody else has yet.
put(SHOP, "src/app/router.tsx", 'import { lazy } from "react";\n\nconst CartPage = lazy(() => import("../features/cart/CartPage"));\nconst CheckoutPage = lazy(() => import("../features/checkout/CheckoutPage"));\n\nexport function Router() {\n  return null;\n}\n');
commit(SHOP, "perf: 首屏只加载当前路由的代码", { hours: 40 });
put(SHOP, "src/features/orders/OrderList.tsx", 'export function OrderList({ status }: { status?: string }) {\n  return null;\n}\n');
commit(SHOP, "feat: 订单列表支持按状态筛选", { by: 1, hours: 18 });

// ---- the worktree --------------------------------------------------------------------------------
run(SHOP, ["worktree", "add", "-q", "-b", "feature/worktree-demo", WORKTREE]);
put(WORKTREE, "src/features/nav/NavExperiments.tsx", 'export const NAV_EXPERIMENTS = ["sidebar", "tabs", "command"];\n');
commit(WORKTREE, "feat(nav): 工作树里的导航实验", { by: 1, hours: 3 });
// Not committed there: an edit and a new file, for what the Git panel says of a worktree's changes.
put(WORKTREE, "src/features/nav/NavExperiments.tsx", 'export const NAV_EXPERIMENTS = ["sidebar", "tabs", "command", "palette"];\n');
put(WORKTREE, "notes/nav.md", "# 导航实验\n\n- 命令面板\n");

// ---- what is not committed ----------------------------------------------------------------------
put(SHOP, "scripts/deploy.sh", "#!/bin/sh\nset -eu\nnpm run build\nrsync -a dist/ deploy@example.com:/srv/shop/\n");
put(SHOP, "notes/TODO.md", "# 待办\n\n- 结算页的优惠券\n- 搜索高亮\n");
put(SHOP, "src/components/Banner.tsx", 'export function Banner({ children }: { children: React.ReactNode }) {\n  return <aside>{children}</aside>;\n}\n');
if (conflict) {
  // Put away, not committed: the stash has an entry, and the working tree is clean for the merge.
  run(SHOP, ["stash", "push", "-q", "-u", "-m", "WIP on main: 未提交的改动"]);
  const merged = tryRun(SHOP, ["merge", "hotfix/security-header"], stamp());
  const unresolved = run(SHOP, ["diff", "--name-only", "--diff-filter=U"]);
  if (merged.code === 0 || unresolved.length === 0) throw new Error(`the merge was meant to conflict: ${JSON.stringify(merged)} ${unresolved}`);
} else {
  put(SHOP, "src/components/Header.tsx", 'export function Header({ title, back }: { title: string; back?: boolean }) {\n  return (\n    <header className="header">\n      {back ? <button>返回</button> : null}\n      {title}\n    </header>\n  );\n}\n');
  put(SHOP, "docs/architecture.md", "# 架构\n\n## 分层\n\n页面只和 store 说话，store 只和 api 说话。\n\n## 错误处理\n\n接口错误统一抛 `ApiError`，带状态码；页面按状态码决定提示。\n\n## 请求\n\n所有请求都带凭证，默认 30 秒超时。\n");
  // Staged: a change, a new file, a rename.
  put(SHOP, "src/api/client.ts", 'const BASE = "/api";\nconst DEFAULTS: RequestInit = { credentials: "include", headers: { "X-Client": "web" } };\n\nexport class ApiError extends Error {\n  constructor(public readonly status: number, message: string) {\n    super(message);\n  }\n}\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const response = await fetch(BASE + path, { ...DEFAULTS, ...init, headers: { ...DEFAULTS.headers, ...init?.headers }, signal: AbortSignal.timeout(30_000) });\n  const body = await response.json();\n  if (!response.ok) throw new ApiError(response.status, body.message);\n  return body as T;\n}\n');
  put(SHOP, "src/api/coupons.ts", 'import { request } from "./client";\n\nexport const couponsApi = {\n  validate: (code: string) => request(`/coupons/${code}/validate`),\n};\n');
  move(SHOP, "src/components/Price.tsx", "src/components/Money.tsx");
  run(SHOP, ["add", "src/api/client.ts", "src/api/coupons.ts"]);
  // Unstaged: a change and a deletion.
  drop(SHOP, "src/features/orders/OrderList.tsx");
}

// ---- platform: two repositories in one folder, and one folder that is none -----------------------
for (const [name, first] of [
  ["api", "feat: 健康检查接口"],
  ["web", "feat: 登录页"],
]) {
  const root = join(PROJECTS, "platform", name);
  mkdirSync(root, { recursive: true });
  run(root, ["init", "-q", "-b", "main"]);
  put(root, "README.md", `# platform-${name}\n`);
  commit(root, first, { hours: 0 });
  put(root, "src/index.ts", "export const name = " + JSON.stringify(name) + ";\n");
  commit(root, "chore: 加上入口文件", { by: 1, hours: 30 });
}
put(join(PROJECTS, "platform"), "README.md", "# platform\n\n`api/` 和 `web/` 是两个独立的仓库。\n");
put(join(PROJECTS, "notes"), "README.md", "# notes\n\n不是仓库。\n");

// From here on origin is a closed loopback port: the panel's fetch fails the way it does when the
// remote cannot be reached, which the tour's `fetch-unreachable` view is for. No other view asks
// the remote, and the bare repository stays where it is for `other`.
run(SHOP, ["remote", "set-url", "origin", "http://127.0.0.1:1/demo-shop.git"]);

  return (
    `demo-shop ${run(SHOP, ["rev-list", "--count", "--all"])} 个提交，HEAD ${run(SHOP, ["rev-parse", "--short=8", "HEAD"])} 在 ${run(SHOP, ["branch", "--show-current"])} 上；` +
    `相对 origin/main 领先/落后 ${run(SHOP, ["rev-list", "--left-right", "--count", "main...origin/main"]).split("\t").join("/")}` +
    (conflict ? "；一个没解决的合并，改动已 stash" : "；未提交的改动各种都有")
  );
}
