// What a run leaves besides the stills: an index to read, a gallery to look at, and — of two
// runs — a page that puts the same view side by side, before and after. All of it plain files that
// open anywhere; the stills are linked, never embedded.

/** The findings of one still as one line, the rules there are most of first. */
export function lineOf(row) {
  if (row.error) return `出错：${row.error.replace(/^Error: /, "").split("\n")[0].slice(0, 120)}`;
  if (!row.findings?.length) return "";
  const byRule = new Map();
  for (const finding of row.findings) byRule.set(finding.rule, (byRule.get(finding.rule) ?? 0) + 1);
  return [...byRule].sort((a, b) => b[1] - a[1]).map(([rule, count]) => `${rule} ×${count}`).join("、");
}

/** How many stills a run has, how many with a finding, how many that failed. */
export function totals(rows) {
  return {
    stills: rows.length,
    flagged: rows.filter((row) => row.findings?.length).length,
    failed: rows.filter((row) => row.error).length,
    findings: rows.reduce((sum, row) => sum + (row.findings?.length ?? 0), 0),
  };
}

/** The index of a run as Markdown: a table, a still a line. */
export function indexMd(title, rows) {
  const { stills, flagged, failed, findings } = totals(rows);
  return [
    `# ${title}`,
    "",
    `截图 ${stills} 张 · 有问题的 ${flagged} 张（共 ${findings} 处）· 出错的 ${failed} 张`,
    "",
    "| 导览 | 画面 | 主题 | 宽度 | 截图 | 问题 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row.tour} | ${row.title ?? row.view} | ${row.theme} | ${row.width} | [图](./${row.still})${row.text ? ` [文字](./${row.text})` : ""} | ${lineOf(row).replace(/\|/g, "\\|")} |`),
    "",
  ].join("\n");
}

const key = (row) => [row.tour, row.view, row.theme, row.width].join("/");

const escape = (text) => String(text ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const STYLE = `
  body { margin: 0; padding: 24px; background: #1b1b1f; color: #f5f5f7; font: 14px/1.5 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; } p.lead { margin: 0 0 20px; color: #a0a0a8; }
  .row { display: grid; gap: 16px; margin: 0 0 28px; padding: 12px; background: #242428; border-radius: 8px; }
  .row.two { grid-template-columns: 1fr 1fr; }
  figure { margin: 0; min-width: 0; }
  figcaption { margin-bottom: 6px; color: #c8c8ce; }
  img { display: block; max-width: 100%; height: auto; border: 1px solid #3a3a40; border-radius: 4px; background: #000; }
  img.flagged { border-color: #e5484d; box-shadow: 0 0 0 1px #e5484d; }
  ul { margin: 8px 0 0; padding-left: 18px; color: #f0a3a6; } li { margin: 2px 0; }
  .error { color: #ffd28a; } .ok { color: #6fd08c; } a { color: #8ab4f8; }
`;

const findingsHtml = (row) => {
  if (!row) return "";
  if (row.error) return `<p class="error">出错：${escape(row.error)}</p>`;
  if (!row.findings?.length) return `<p class="ok">没有发现问题</p>`;
  return `<ul>${row.findings.map((finding) => `<li><b>${escape(finding.rule)}</b>：${escape(finding.message)}</li>`).join("")}</ul>`;
};

/** A run as one page to look at: every still with what was found wrong with it, flagged ones outlined in red. */
export function galleryHtml(title, rows, { columns = 2 } = {}) {
  const { stills, flagged, failed, findings } = totals(rows);
  return `<!doctype html>
<meta charset="utf-8">
<title>${escape(title)}</title>
<style>${STYLE} .grid { display: grid; grid-template-columns: repeat(${columns}, minmax(0, 1fr)); gap: 16px; }</style>
<h1>${escape(title)}</h1>
<p class="lead">截图 ${stills} 张 · 有问题的 ${flagged} 张（共 ${findings} 处）· 出错的 ${failed} 张</p>
<div class="grid">
${rows.map((row) => `  <figure>
    <figcaption>${escape(row.title ?? row.view)} · ${escape(row.theme)} · ${row.width}${row.text ? ` · <a href="${encodeURI(row.text)}">文字</a>` : ""}</figcaption>
    <a href="${encodeURI(row.still)}"><img class="${row.error || row.findings?.length ? "flagged" : ""}" loading="lazy" src="${encodeURI(row.still)}" alt="${escape(row.title ?? row.view)}"></a>
    ${findingsHtml(row)}
  </figure>`).join("\n")}
</div>
`;
}

/**
 * Two runs of the same tours, the same still side by side: what was found before on the left,
 * after on the right. A still one of them lacks is said so.
 */
export function pairsOf(beforeRows, afterRows) {
  const earlier = new Map(beforeRows.map((row) => [key(row), row]));
  const later = new Map(afterRows.map((row) => [key(row), row]));
  const keys = [...new Set([...earlier.keys(), ...later.keys()])];
  return keys.map((at) => ({ key: at, before: earlier.get(at), after: later.get(at) }));
}

/** The side-by-side page. `before` and `after` are `{ root, tag, rows }`: where the stills are, relative to this page, and what was found. */
export function compareHtml({ before, after, title }) {
  const pairs = pairsOf(before.rows, after.rows);
  const count = (rows) => rows.reduce((sum, row) => sum + (row.findings?.length ?? 0), 0);
  const side = (run, row) => {
    // The still's address from this page: the run's own directory, when it is not the page's.
    const still = row ? [run.root === "." ? "" : run.root, row.still].filter(Boolean).join("/") : "";
    return row ? `<figure>
    <figcaption>${escape(run.tag)}${row.error ? ' · <span class="error">出错</span>' : ""}</figcaption>
    <a href="${encodeURI(still)}"><img loading="lazy" src="${encodeURI(still)}" alt=""></a>
    ${findingsHtml(row)}
  </figure>` : `<figure><figcaption>${escape(run.tag)}</figcaption><p class="error">没有这一张</p></figure>`;
  };
  return `<!doctype html>
<meta charset="utf-8">
<title>${escape(title)}</title>
<style>${STYLE}</style>
<h1>${escape(title)}</h1>
<p class="lead">左：${escape(before.tag)}（${count(before.rows)} 处）· 右：${escape(after.tag)}（${count(after.rows)} 处）· 共 ${pairs.length} 对</p>
${pairs.map((pair) => `  <div class="row two">
  ${side(before, pair.before)}
  ${side(after, pair.after)}
</div>`).join("\n")}
`;
}

/** The same as Markdown, for a commit message or a report: a pair a line, what was found before and after. */
export function compareMd({ before, after, title }) {
  const pairs = pairsOf(before.rows, after.rows);
  return [
    `# ${title}`,
    "",
    "| 导览 | 画面 | 主题 | 宽度 | 改前 | 改后 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...pairs.map(({ before: b, after: a }) => `| ${a?.tour ?? b?.tour} | ${a?.title ?? b?.title ?? a?.view ?? b?.view} | ${a?.theme ?? b?.theme} | ${a?.width ?? b?.width} | ${lineOf(b ?? {}).replace(/\|/g, "\\|") || "—"} | ${lineOf(a ?? {}).replace(/\|/g, "\\|") || "—"} |`),
    "",
  ].join("\n");
}

/** What a later run shows and the earlier one did not: a finding of the same rule and words, or an error. What was wrong before and still is, is not the change's doing. */
export function introduced(beforeRows, afterRows) {
  const wordsOf = (row) => (row.error ? [`出错：${row.error}`] : (row.findings ?? []).map((finding) => `${finding.rule}|${finding.message}`));
  const earlier = new Map(beforeRows.map((row) => [key(row), new Set(wordsOf(row))]));
  return pairsOf(beforeRows, afterRows).flatMap(({ after }) => {
    if (!after) return [];
    const fresh = wordsOf(after).filter((words) => !earlier.get(key(after))?.has(words));
    return fresh.length ? [{ key: key(after), findings: fresh }] : [];
  });
}
