// The JSX elements of a source file, as a tree that shows which of them sit side by side — as
// much of one as a rule about neighbours needs ("are these two buttons in one row?").
//
// There is no parser to hand where the repository's own scripts run: CI checks them before any
// plugin's dependencies are installed. So this reads JSX the way it is written. Tags, strings,
// comments, template literals and regular expressions are told apart, and a `{…}` container is
// walked as code. A file that does not come out even — a tag left open, or closed by another name
// — is said not to be understood, and nothing is read from it.

/** After one of these a `<` opens a tag; after anything else that ends a value, it compares. */
const KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "do", "else", "yield", "await", "throw"]);
const NAME = /^[A-Za-z_$][\w$]*(?:[.:][\w$]+)*/;
const IDENT = /[\w$]/;

/**
 * Reads the JSX elements of `source`.
 *
 * Each element is `{ name, line, props, children, slots }`: `name` is the tag ("" for a fragment),
 * `line` is where it starts, `props` is its attribute text as written. `children` lists what is
 * directly inside it, in order, each as one of:
 *
 *   { kind: "element", element }   an element
 *   { kind: "optional", within }   what a `cond && …` shows
 *   { kind: "choice", branches }   the two arms of a `cond ? … : …`; one of them shows
 *   { kind: "each", within }       what the callback of a `list.map(…)` makes once per item
 *
 * `slots` holds the same for the props named in `slots` that the element has — the ones that
 * carry what is shown beside it.
 *
 * `understood` is false when the file did not come out even; `lost` then says where that
 * happened and why, the first few times. Nothing is to be read from such a file.
 */
export function jsxTree(source, { slots = [] } = {}) {
  const elements = [];
  const lost = [];
  let understood = true;

  const starts = [0];
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) starts.push(at + 1);
  const lineOf = (at) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= at) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };

  const giveUp = (at, why) => {
    // At the end of the file that is its last line, not the empty one after it.
    if (lost.length < 5) lost.push({ line: lineOf(Math.min(at, source.length - 1)), why });
    understood = false;
  };

  /** How much reading one file may take. A reader that lost its place would go round for ever: it stops, and says so. */
  let steps = source.length * 200;
  const outOf = (at) => {
    if (steps-- > 0) return false;
    giveUp(at, "读得太久，停下了");
    return true;
  };

  /** Whether what was read last ends a value. Then a `<` compares, and a `/` divides. */
  let afterValue = false;
  /** The name of the prop whose `{{…}}` value is being read, when it is one of `slots`. */
  let slot = null;

  /** After a comment that starts at `at`. */
  const commentEnd = (at) => {
    if (source[at + 1] === "/") {
      const end = source.indexOf("\n", at);
      return end === -1 ? source.length : end;
    }
    const end = source.indexOf("*/", at + 2);
    if (end === -1) {
      giveUp(at, "注释没有结束");
      return source.length;
    }
    return end + 2;
  };

  /** After a string that starts at `at`; a template literal's `${…}` is walked as code. */
  const stringEnd = (at) => {
    const quote = source[at];
    let index = at + 1;
    while (index < source.length) {
      if (outOf(index)) return index;
      const char = source[index];
      if (char === "\\") index += 2;
      else if (quote === "`" && char === "$" && source[index + 1] === "{") index = code(index + 2).index;
      else if (char === quote) return index + 1;
      else if (quote !== "`" && char === "\n") {
        giveUp(index, "字符串没有闭合");
        return index;
      } else index += 1;
    }
    giveUp(index, "字符串没有闭合");
    return index;
  };

  /** After a regular expression that starts at `at`. */
  const regexEnd = (at) => {
    let inClass = false;
    let index = at + 1;
    while (index < source.length) {
      if (outOf(index)) return index;
      const char = source[index];
      if (char === "\\") index += 2;
      else if (char === "\n") {
        giveUp(index, "正则表达式跨了行");
        return index;
      } else if (char === "/" && !inClass) {
        index += 1;
        while (index < source.length && IDENT.test(source[index])) index += 1;
        return index;
      } else {
        if (char === "[") inClass = true;
        else if (char === "]") inClass = false;
        index += 1;
      }
    }
    giveUp(index, "正则表达式没有结束");
    return index;
  };

  /** Whether a tag opens at `at`: a `<` where no value just ended, with a name or `>` after it. */
  const tagStarts = (at) => source[at] === "<" && !afterValue && /[A-Za-z_$>]/.test(source[at + 1] ?? "");

  /**
   * After the type a tag's name may be given, `<Select<T>…`: what is in the `<…>` is a type — nested, an
   * arrow's `=>`, a string — and not where the props start. `at` itself when there is none.
   */
  const afterTypeArgs = (at) => {
    if (source[at] !== "<") return at;
    let depth = 1;
    let index = at + 1;
    while (index < source.length) {
      if (outOf(index)) return index;
      const char = source[index];
      if (char === "<") depth += 1;
      else if (char === ">") {
        depth -= 1;
        if (depth === 0) return index + 1;
      } else if (char === "=" && source[index + 1] === ">") index += 1;
      else if (char === '"' || char === "'" || char === "`") index = stringEnd(index) - 1;
      else if (char === "/" && (source[index + 1] === "/" || source[index + 1] === "*")) index = commentEnd(index) - 1;
      index += 1;
    }
    giveUp(at, "类型参数没有闭合");
    return index;
  };

  /** The element that starts at `at`, as `{ element, end }`. `{ skip }` when the `<` is not a tag after all, and null when the element does not come out even. */
  const element = (at) => {
    const fragment = source[at + 1] === ">";
    const named = fragment ? null : NAME.exec(source.slice(at + 1));
    // `<T,>` and `<T extends …>` open a generic arrow function's parameter, not a tag.
    if (!fragment && (!named || /^,|^\s+extends\b/.test(source.slice(at + 1 + named[0].length)))) return { skip: true };
    const name = fragment ? "" : named[0];
    const made = { name, line: lineOf(at), props: "", children: [], slots: {} };
    elements.push(made);
    let index = fragment ? at + 2 : at + 1 + name.length;
    index = afterTypeArgs(index);
    const propsStart = index;
    let selfClosing = false;
    afterValue = false;
    slot = null;
    // A fragment has no attributes; what follows it is already inside.
    while (!fragment && index < source.length) {
      if (outOf(index)) return null;
      const char = source[index];
      if (char === "/" && source[index + 1] === ">") {
        selfClosing = true;
        index += 2;
        break;
      } else if (char === ">") {
        index += 1;
        break;
      } else if (char === "{") {
        // The elements in the value read props of their own; keep the name of this one's.
        const held = slot;
        afterValue = false;
        const walked = code(index + 1);
        if (held) made.slots[held] = [...(made.slots[held] ?? []), ...shape(walked.entries)];
        afterValue = false;
        slot = null;
        index = walked.index;
      } else if (char === '"' || char === "'" || char === "`") {
        index = stringEnd(index);
      } else if (char === "/" && (source[index + 1] === "/" || source[index + 1] === "*")) {
        index = commentEnd(index);
      } else if (IDENT.test(char) && !IDENT.test(source[index - 1])) {
        const word = NAME.exec(source.slice(index));
        if (!word) {
          giveUp(index, "属性列表里读到了不是名字的东西");
          return null;
        }
        slot = slots.includes(word[0]) && source[index + word[0].length] === "=" ? word[0] : null;
        index += word[0].length;
      } else index += 1;
    }
    made.props = source.slice(propsStart, index - (selfClosing ? 2 : 1));
    if (selfClosing) return { element: made, end: index };
    const end = children(index, made, name);
    return end === -1 ? null : { element: made, end };
  };

  /** Reads what is inside `made` from `at` until its closing tag; says where that tag ends, or -1 when it is not there. */
  function children(at, made, name) {
    let index = at;
    while (index < source.length) {
      if (outOf(index)) return -1;
      const char = source[index];
      if (char === "<") {
        if (source[index + 1] === "/") {
          const closing = name === "" ? "</>" : NAME.exec(source.slice(index + 2))?.[0];
          if (closing !== name && !(name === "" && source.startsWith("</>", index))) {
            giveUp(index, `标签对不上：等 </${name}>，读到 </${closing ?? ""}>`);
            return -1;
          }
          return index + 2 + name.length + 1;
        }
        afterValue = false;
        const nested = element(index);
        if (nested?.skip) {
          giveUp(index, "标签的位置上不是标签");
          return -1;
        }
        if (!nested) return -1;
        made.children.push({ kind: "element", element: nested.element });
        index = nested.end;
      } else if (char === "{") {
        afterValue = false;
        const walked = code(index + 1);
        made.children.push(...shape(walked.entries));
        index = walked.index;
      } else index += 1;
    }
    giveUp(index, `标签 <${name}> 没有闭合`);
    return -1;
  }

  /**
   * Walks code from `at`, inside a `{{…}}` container, and stops after the container's closing
   * brace. Says what was directly in there — the elements, and the `?`, `:`, `&&`, `=>` between
   * them. When `container` is false it is the whole file, read to its end.
   */
  function code(at, container = true) {
    const entries = [];
    let braces = 0;
    let parens = 0;
    let index = at;
    while (index < source.length) {
      if (outOf(index)) return { index: source.length, entries };
      const char = source[index];
      const next = source[index + 1];
      if (char === "/" && (next === "/" || next === "*")) {
        index = commentEnd(index);
      } else if (char === '"' || char === "'" || char === "`") {
        index = stringEnd(index);
        afterValue = true;
      } else if (char === "/" && !afterValue) {
        index = regexEnd(index);
        afterValue = true;
      } else if (tagStarts(index)) {
        const nested = element(index);
        if (nested?.skip) {
          // Read on from the `<` as from any other sign.
          index += 1;
          continue;
        }
        if (!nested) return { index: source.length, entries };
        // An element right in the container belongs to what is around it there; one further in, in an object or a block, is someone else's.
        if (braces === 0) entries.push({ kind: "element", element: nested.element });
        afterValue = true;
        index = nested.end;
      } else if (char === "}" && braces === 0 && container) {
        return { index: index + 1, entries };
      } else if (IDENT.test(char)) {
        let end = index;
        while (end < source.length && IDENT.test(source[end])) end += 1;
        afterValue = !KEYWORDS.has(source.slice(index, end));
        index = end;
      } else {
        let skip = 0;
        if (char === "{") braces += 1;
        else if (char === "}") {
          // A brace nothing opened: the file is not read as written. Go on from after it.
          if (braces === 0) giveUp(index, "多了一个 }");
          else braces -= 1;
        } else if (char === "(" || char === "[") parens += 1;
        else if (char === ")" || char === "]") parens = Math.max(0, parens - 1);
        else if (container && braces === 0) {
          // Kept with how deep in brackets it is: what the callback of a `list.map(…)` holds is a layer in.
          const mark = (kind) => entries.push({ kind, depth: parens });
          if (char === "?" && next === "?") {
            mark("??");
            skip = 1;
          } else if (char === "?" && next !== ".") mark("?");
          else if (char === ":") mark(":");
          else if ((char === "&" || char === "|") && next === char) {
            mark(char + char);
            skip = 1;
          } else if (char === "=" && next === ">") {
            mark("=>");
            skip = 1;
          }
        }
        // Space and line breaks say nothing; a closing bracket ends a value; the rest is between two.
        if (char === ")" || char === "]") afterValue = true;
        else if (char.trim()) afterValue = false;
        index += 1 + skip;
      }
    }
    return { index, entries };
  }

  code(0, false);
  return { elements, understood, lost };
}

/**
 * What the markers in a container say about what is in it: an arm of a choice
 * is not there when the other arm is. The markers least deep in brackets come
 * first — a `cond ? … : …` inside a callback's own brackets belongs to what
 * the callback makes — and each stretch between them is read the same way.
 * What comes out with nothing in it that shows is left out.
 */
function shape(flat) {
  const shows = (entry) => {
    if (entry.kind === "element") return true;
    if (entry.kind === "choice") return entry.branches.some((branch) => branch.some(shows));
    return entry.within.some(shows);
  };
  const marks = flat.filter((entry) => entry.kind !== "element");
  const elements = () => flat.filter((entry) => entry.kind === "element");
  if (!marks.length) return elements();
  const depth = Math.min(...marks.map((entry) => entry.depth));
  const here = (kinds) => flat.findIndex((entry) => entry.depth === depth && kinds.includes(entry.kind));
  const keep = (entries) => entries.filter(shows);
  const question = here(["?"]);
  if (question !== -1) {
    const colon = flat.findIndex((entry, index) => index > question && entry.depth === depth && entry.kind === ":");
    if (colon !== -1) {
      const branches = [shape(flat.slice(question + 1, colon)), shape(flat.slice(colon + 1))];
      return keep([...shape(flat.slice(0, question)), { kind: "choice", branches }]);
    }
  }
  const arrow = here(["=>"]);
  if (arrow !== -1) return keep([...shape(flat.slice(0, arrow)), { kind: "each", within: shape(flat.slice(arrow + 1)) }]);
  const and = here(["&&", "||", "??"]);
  if (and !== -1) return keep([...shape(flat.slice(0, and)), { kind: "optional", within: shape(flat.slice(and + 1)) }]);
  return elements();
}
