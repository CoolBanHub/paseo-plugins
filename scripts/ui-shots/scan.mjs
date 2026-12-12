// What no page should show, looked for on every page the stills are taken of:
//
//   words not meant for people   undefined, [object Object], NaN, a template's ${…} left as it
//                                was, a JavaScript error's name, an untranslated key
//   a control without a name     what a screen reader would skip or read as "button"
//   text cut off                 longer than the box that hides what does not fit, with no ellipsis
//   text covered                 something opaque drawn over its last pixel: the handle that
//                                resizes a column, sitting on the end of the column's title
//   a target too small           a control under 24 x 24 css px (asked for: the kit's tags and
//                                boxes are 20 by design, so on a desktop this says more about the
//                                spec than about a defect; on a phone it is worth asking)
//   text too faint               under 4.5:1 against what is really behind it (3:1 when large)
//   a failure without a way out  a notice that says something failed, and no 「重试」 to press
//
// `collectInPage` runs in the page and reads; `findings` is pure and decides, so it can be
// tested. The reading half has no unit test — it needs a page — so a run has to show that each
// rule does fire (what was read as a notice is kept with the still, in results.json). Text in a
// monospace font is not read for words: that is code, a hash or a diff, where they are meant.

/** Words a page never means to show. `why` is said with each finding. */
export const WORDS = [
  { rule: "undefined", pattern: /(?<![\w.$])undefined(?![\w])/g, why: "一个没有值的变量被当成了文字" },
  { rule: "object", pattern: /\[object (?:Object|Promise|Event|RegExp|Window)\]/g, why: "一个对象被当成了文字" },
  { rule: "NaN", pattern: /(?<![\w.$])NaN(?![\w])/g, why: "一个算不出的数字被当成了文字" },
  { rule: "null", pattern: /(?<![\w.$])null(?![\w])/g, why: "一个空值被当成了文字" },
  { rule: "Infinity", pattern: /(?<![\w.$])-?Infinity(?![\w])/g, why: "一个算不出的数字被当成了文字" },
  { rule: "Invalid Date", pattern: /Invalid Date/g, why: "一个算不出的日期被当成了文字" },
  { rule: "template", pattern: /\$\{[^}]*\}/g, why: "模板里的占位没有被替换" },
  { rule: "braces", pattern: /\{\{[^}]*\}\}/g, why: "模板里的占位没有被替换" },
  { rule: "error name", pattern: /(?:^|\s)(?:TypeError|ReferenceError|SyntaxError|RangeError|Unhandled Promise|Error):/g, why: "一个程序错误被原样显示了出来" },
  { rule: "error code", pattern: /(?:^|\s)E[A-Z]{4,}(?![a-z])/g, why: "只有一个错误代码，没有说明发生了什么" },
  { rule: "untranslated key", pattern: /(?<![\w./-])[a-z][\w-]*(?:\.[a-zA-Z][\w-]*){2,}(?![\w/])/g, why: "一个多语言键没有被翻译" },
  { rule: "raw JSON", pattern: /(?:^|\s)[[{]"[\w-]+":\s/g, why: "一串数据被原样显示了出来" },
  { rule: "placeholder copy", pattern: /(?<![\w])TODO(?![\w])|lorem ipsum/gi, why: "占位的文字还留在这里" },
  { rule: "empty brackets", pattern: /[（(]\s*[）)]|[【\[]\s*[】\]]/g, why: "一对空的括号：本来该有内容" },
];

/** Text under this contrast is too faint; large text (24 px, or 18.66 px and bold) gets the lower one. WCAG AA. */
export const CONTRAST = { text: 4.5, large: 3, largePx: 24, largeBoldPx: 18.66, bold: 700 };
/** A control smaller than this, either way, is hard to hit. WCAG 2.5.8. */
export const MIN_TARGET = 24;

/** The words of a notice that says something failed. (What offers the way out, 重试 / 重新, is read in the page.) */
export const FAILURE = /失败|错误|无法|不能|没有保存|没有删除|没有移除|出错了/;

/** What a host's name ends in. A dotted name with one of these at its end is an address in a sentence, not a key left untranslated. */
const HOST_ENDS = new Set(["com", "cn", "net", "org", "io", "ai", "dev", "co", "app", "cloud", "info", "cc", "me", "sh", "so", "tv", "xyz", "top"]);

/**
 * Reads what the plugin shows — every text, every control, what is cut, what is covered, and what is faint — within
 * `rootSelector` (the plugin's panel or screen, and any dialog or sheet open on top). While what matches
 * `overlaySelector` — a dialog, the sheet it becomes on a phone — is in front, only the text inside it is
 * looked at for being covered: the rest is covered by the dialog, as it is meant to be. Runs in the
 * page, so it uses nothing from this file; `data-ui-shots="skip"` marks a subtree that is not to be read.
 */
export function collectInPage(rootSelector, overlaySelector) {
  const ROOT = document.body;
  // Each element's style is read once: a page has many texts, and what is asked of them below asks
  // of their boxes again and again.
  const styles = new Map();
  const styleOf = (el) => {
    let style = styles.get(el);
    if (!style) styles.set(el, (style = getComputedStyle(el)));
    return style;
  };
  // Where the plugin is: what matches `rootSelector` and is in front.
  const roots = [...ROOT.querySelectorAll(rootSelector)].filter((el) => el.getBoundingClientRect().width > 0);
  const overlays = overlaySelector ? roots.filter((el) => el.matches(overlaySelector)) : [];
  const all = (selector) => [...new Set(roots.flatMap((root) => [...root.querySelectorAll(selector)]))];
  const skipOf = (el) => el.closest('[data-ui-shots="skip"]');
  const hidden = (el) => el.closest('[aria-hidden="true"],[hidden],[inert]');
  const own = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent || "").join("").replace(/\s+/g, " ").trim();
  const rectOf = (el) => el.getBoundingClientRect();
  const shown = (el) => {
    const r = rectOf(el);
    if (!(r.width > 0 && r.height > 0)) return false;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const s = styleOf(e);
      if (s.visibility === "hidden" || s.display === "none" || s.opacity === "0") return false;
    }
    return true;
  };
  // What is really behind an element: translucent tints are composited over their background.
  const behind = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const m = styleOf(e).backgroundColor.match(/[\d.]+/g);
      if (!m) continue;
      const [r, g, b, a = 1] = m.map((part) => Number(part));
      if (a === 0) continue;
      layers.push([r, g, b, a]);
      if (a === 1) break;
    }
    let base = layers.pop() ?? [255, 255, 255, 1];
    for (const [r, g, b, a] of layers.reverse()) base = [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a), 1];
    return base.slice(0, 3);
  };
  // The box a text's own characters take up.
  // The boxes a text's own characters take up: one a line.
  const linesOf = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return [...range.getClientRects()];
  };
  const rgb = (color) => {
    const m = color.match(/[\d.]+/g);
    return m ? m.slice(0, 3).map(Number) : null;
  };
  const alpha = (color) => {
    const m = color.match(/[\d.]+/g);
    return !m ? 0 : m.length > 3 ? Number(m[3]) : 1;
  };
  // The nearest box that hides what does not fit, and how far the text reaches past it.
  const cutBy = (el, lines) => {
    const reaches = lines;
    if (!reaches.length) return null;
    for (let box = el, level = 0; box && box !== ROOT && level < 5; box = box.parentElement, level += 1) {
      const s = styleOf(box);
      const x = /hidden|clip/.test(s.overflowX), y = /hidden|clip/.test(s.overflowY);
      // An ellipsis says the cut is meant, and shows that it is one.
      if (s.textOverflow === "ellipsis" && (x || y)) return null;
      if (!x && !y) continue;
      const outer = rectOf(box);
      const past = reaches.reduce((far, r) => ({
        left: Math.max(far.left, outer.left - r.left),
        right: Math.max(far.right, r.right - outer.right),
        top: Math.max(far.top, outer.top - r.top),
        bottom: Math.max(far.bottom, r.bottom - outer.bottom),
      }), { left: 0, right: 0, top: 0, bottom: 0 });
      const over = x ? Math.max(past.left, past.right) : 0, under = y ? Math.max(past.top, past.bottom) : 0;
      if (over > 1 || under > 1) return { x: Math.round(over), y: Math.round(under) };
    }
    return null;
  };
  // Where a text field can be hit: the input itself is only its line of text, the frame around it is the target.
  const hitBox = (el) => {
    let best = rectOf(el);
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return best;
    for (let box = el.parentElement, level = 0; box && level < 3; box = box.parentElement, level += 1) {
      const s = styleOf(box), r = rectOf(box);
      if (r.height < best.height || r.width > best.width * 1.5) break;
      best = r;
      if (parseFloat(s.borderTopWidth) > 0 || parseFloat(s.paddingTop) > 0) break;
    }
    return best;
  };
  const nameOf = (el) => {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const said = by.split(/\s+/).map((id) => (document.getElementById(id)?.textContent || "")).join(" ").trim();
      if (said) return said;
    }
    return (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  };
  const disabled = (el) => el.matches(":disabled") || Boolean(el.closest('[aria-disabled="true"]'));
  // What is drawn above a text at a point, in the order the page paints in: the first thing there with a
  // background of its own, or a picture. A layer that only tints or dims — a hover, the backdrop of a
  // dialog — lets the text show, and so does anything that holds the text.
  const above = (el, x, y) => {
    for (const e of document.elementsFromPoint(x, y)) {
      if (e === el || e.contains(el)) return null;
      if (/^(IMG|SVG|CANVAS|VIDEO)$/.test(e.tagName) || alpha(styleOf(e).backgroundColor) >= 0.9) return e;
    }
    return null;
  };
  // Whether one box lies over another by a pixel at least, both ways: less than that is not seen.
  const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) >= 0.99 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) >= 0.99;
  // The part of a line that can be seen: what is left after every box around it that hides its overflow.
  const seenLine = (el, line) => {
    let { left, top, right, bottom } = line;
    for (let box = el, level = 0; box && box !== ROOT && level < 12; box = box.parentElement, level += 1) {
      const s = styleOf(box), outer = rectOf(box);
      if (s.overflowX !== "visible") { left = Math.max(left, outer.left); right = Math.min(right, outer.right); }
      if (s.overflowY !== "visible") { top = Math.max(top, outer.top); bottom = Math.min(bottom, outer.bottom); }
    }
    return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
  };
  // What is drawn over the last half-pixel of a line of text, at either end and — on the first and the last
  // line — above and below.
  const coveredBy = (el, lines) => {
    for (const [index, whole] of lines.entries()) {
      if (index > 2 && index < lines.length - 3) continue;
      const line = seenLine(el, whole);
      if (!line) continue;
      const points = [[line.right - 0.5, line.top + (line.bottom - line.top) / 2], [line.left + 0.5, line.top + (line.bottom - line.top) / 2]];
      if (index === 0 || index === lines.length - 1) points.push([line.left + (line.right - line.left) / 2, line.top + 0.5], [line.left + (line.right - line.left) / 2, line.bottom - 0.5]);
      for (const [x, y] of points) {
        const top = above(el, x, y);
        if (top && overlaps(line, rectOf(top))) return { width: Math.round(rectOf(top).width), height: Math.round(rectOf(top).height) };
      }
    }
    return null;
  };

  const texts = [], unnamed = [], small = [], cut = [], covered = [], faint = [], notices = [];
  const CONTROL = '[role="button"],[role="checkbox"],[role="switch"],[role="radio"],[role="menuitem"],[role="tab"],[role="option"],button,input,select,textarea,[role="link"]';
  for (const el of all("*")) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || skipOf(el) || hidden(el) || !shown(el)) continue;
    const text = own(el);
    if (text) {
      const s = styleOf(el);
      const box = rectOf(el);
      const fg = rgb(s.color), bg = fg ? behind(el) : null;
      texts.push({ text, tag: el.tagName.toLowerCase(), role: el.closest("[role]")?.getAttribute("role") ?? null, mono: /mono|menlo|courier|consolas|monaco/i.test(s.fontFamily) });
      if (fg && bg && !disabled(el)) {
        faint.push({ text, color: fg, background: bg, size: parseFloat(s.fontSize), weight: Number(s.fontWeight) || 400 });
      }
      const lines = linesOf(el);
      const cut2 = cutBy(el, lines);
      if (cut2) cut.push({ text, ...cut2, role: el.closest("[role]")?.getAttribute("role") ?? null });
      const over = !overlays.length || overlays.some((open) => open.contains(el)) ? coveredBy(el, lines) : null;
      if (over) covered.push({ text, ...over });
    }
    // A notice: what is announced as it appears — an alert, a status, a live region. The kit's Notice is one.
    if (el.matches('[role="alert"],[role="status"],[aria-live]')) notices.push(text || (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120));
    if (!el.matches(CONTROL)) continue;
    const box = hitBox(el);
    const entry = { tag: el.tagName.toLowerCase(), role: el.getAttribute("role") ?? null, width: Math.round(box.width), height: Math.round(box.height), placeholder: el.getAttribute("placeholder") ?? null };
    if (!nameOf(el)) unnamed.push(entry);
    if ((box.width < 24 || box.height < 24) && !disabled(el)) small.push({ ...entry, name: nameOf(el).slice(0, 40) });
  }
  const retry = all('[role="button"],button').some((el) => !hidden(el) && shown(el) && /重试|重新/.test(nameOf(el)));
  // What it says, as a person reads it: the text of each root, the dialog's last.
  const said = roots.map((root) => (root.innerText || "").trim()).filter(Boolean).join("\n\n");
  return { roots: roots.length, said, texts, unnamed, small, cut, covered, faint, notices, retry, viewport: [innerWidth, innerHeight] };
}

/** SRGB to linear, for luminance. */
function linear(channel) {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Contrast ratio of a foreground over a background, both `[r, g, b]`. */
export function contrast(foreground, background) {
  const lum = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const a = lum(foreground), b = lum(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The words in one text that no page should show. */
export function wordsIn(text) {
  const found = [];
  for (const { rule, pattern, why } of WORDS) {
    // Every occurrence, wherever the capitalisation falls.
    const every = new RegExp(pattern.source, pattern.flags.replace("g", "") + "g");
    for (const match of text.matchAll(every)) {
      // platform.deepseek.com is where a key is made, not a key that was never translated.
      if (rule === "untranslated key" && HOST_ENDS.has(match[0].split(".").at(-1).toLowerCase())) continue;
      found.push({ rule, why, match: match[0], text });
    }
  }
  return found;
}

const rounded = (value) => Math.round(value * 100) / 100;

/**
 * What is wrong with a page, from what `collectInPage` read. Each finding says its rule, what was
 * seen and why it matters; the same text is said once a rule.
 */
export function findings(page, { contrast: checkContrast = true, targets = false, target = MIN_TARGET } = {}) {
  const out = [];
  const seen = new Set();
  const add = (rule, message, detail = {}) => {
    const key = `${rule}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ rule, message, ...detail });
  };
  for (const { text } of page.texts.filter((entry) => !entry.mono)) {
    for (const { rule, why, match } of wordsIn(text)) add(rule, `${why}：${excerpt(text, match)}`, { match });
  }
  for (const control of page.unnamed) {
    add("unnamed control", `一个没有名字的控件（${control.role ?? control.tag}${control.placeholder ? "，只有占位文字" : ""}）`, control);
  }
  for (const control of targets ? page.small : []) {
    add("small target", `控件「${control.name || control.role || control.tag}」只有 ${control.width}×${control.height}，不到 ${target}×${target}`, control);
  }
  for (const text of page.cut) {
    add("cut off", `文字被截掉了：${JSON.stringify(excerpt(text.text))}`, text);
  }
  for (const text of page.covered ?? []) {
    add("covered text", `文字被盖住了：${JSON.stringify(excerpt(text.text))} 的最边上压着一个 ${text.width}×${text.height} 的色块`, text);
  }
  if (checkContrast) {
    for (const text of page.faint) {
      const large = text.size >= CONTRAST.largePx || (text.size >= CONTRAST.largeBoldPx && text.weight >= CONTRAST.bold);
      const ratio = rounded(contrast(text.color, text.background));
      if (ratio < (large ? CONTRAST.large : CONTRAST.text)) add("faint text", `文字对比度只有 ${ratio}:1：${JSON.stringify(excerpt(text.text))}`, { ratio, size: text.size });
    }
  }
  if (!page.retry) {
    for (const notice of page.notices) {
      if (FAILURE.test(notice)) add("failure without retry", `提示说了失败，但没有「重试」：${JSON.stringify(excerpt(notice))}`);
    }
  }
  return out;
}

/** The words around a match, as much as names a finding. */
function excerpt(text, match) {
  if (text.length <= 60) return text;
  const at = match ? Math.max(0, text.indexOf(match) - 20) : 0;
  return `${at > 0 ? "…" : ""}${text.slice(at, at + 50)}${at + 50 < text.length ? "…" : ""}`;
}

/** The findings of one page as one line a rule. */
export function summarize(all) {
  const byRule = new Map();
  for (const finding of all) byRule.set(finding.rule, (byRule.get(finding.rule) ?? 0) + 1);
  return [...byRule].sort((a, b) => b[1] - a[1]).map(([rule, count]) => `${rule} ×${count}`).join("、") || "没有发现问题";
}
