// The three Settings pages of the zcode plugin with the zcode fixture (see ../fixtures/zcode.mjs):
// skills in each of the folders its catalog draws from, three coding-plan accounts, and the
// switch for moving between accounts. The Skills page talks to a fake app-server — through the
// fixture the plugin never reaches the real ZCode, which it would otherwise look for at an
// absolute path and start. The steps only type in the search box: every switch on these pages
// saves at once.
//
// Each page is opened by its own address, and says something else once it has drawn: so each
// view names the page it starts from and what it waits for.

export default {
  id: "paseo-zcode",
  kind: "settings",
  screen: "zcode-skills",
  fixtures: ["zcode"],
  ready: /共 \d+ 个 · 开启 \d+ · 停用 \d+/.source,
  views: [
    { name: "skills", title: "Skills", run: "" },
    { name: "skills-search", title: "Skills：搜索", run: "await typeLabel('搜索 skills', 'lark');" },
    {
      name: "usage",
      title: "用量显示",
      screen: "zcode-usage",
      // Drawn once the accounts are read: one row per account, or the empty state.
      ready: /（智谱 API key 套餐）|未发现智谱 API key 套餐/.source,
      run: "",
    },
    {
      name: "failover",
      title: "账号切换",
      screen: "zcode-failover",
      // Drawn once the saved switch is read: the hint says which way it is.
      ready: /已开启：|已关闭：/.source,
      run: "",
    },
  ],
};
