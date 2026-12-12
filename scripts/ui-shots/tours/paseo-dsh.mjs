// The one Settings page of the dsh plugin with the dsh fixture (see ../fixtures/dsh.mjs): the
// skills that sessions have reported and which of them are switched off. The page reads one file
// and runs no dsh; the steps only type in the search box.
//
// It is a Settings page of the host, opened by its address; with a single page the host draws no
// strip of tabs above it (measured on Paseo 0.21.1).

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
  ],
};
