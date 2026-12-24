// The two Settings pages of the dsh plugin with the dsh fixture (see ../fixtures/dsh.mjs): the
// skills that sessions have reported and which of them are switched off, and where the dsh of a
// new session comes from. The Skills page reads one file and runs no dsh, and its steps only type
// in the search box. The 来源 page reads what each source has installed, none of it run; every
// control on it saves at once, so it is only looked at.
//
// Each page is opened by its own address, and says something else once it has drawn: so the
// second view names the page it starts from and what it waits for. With two pages the host draws
// a strip of tabs above them (measured on Paseo 0.22.3).

export default {
  id: "paseo-dsh",
  kind: "settings",
  screen: "dsh-skills",
  fixtures: ["dsh"],
  // Drawn once the list is counted — the count line is there whether or not anything was reported.
  ready: /共 \d+ 个 · 开启 \d+ · 停用 \d+/.source,
  views: [
    { name: "skills", title: "Skills", run: "" },
    { name: "skills-search", title: "Skills：搜索", run: "await typeLabel('搜索 skills', 'lark');" },
    {
      name: "cli",
      title: "来源",
      screen: "dsh-cli",
      // Drawn once the sources are looked at: the select's hint says which dsh is in use, or that there is none.
      ready: /现在用的是|没有找到 dsh/.source,
      run: "",
    },
  ],
};
