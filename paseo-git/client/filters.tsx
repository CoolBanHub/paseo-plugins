// The toolbar's filters: branch, author, date range and path. Each is a
// control in the toolbar that opens a dialog on the kit's; the dialog hugs
// what it lists, and each control stays lit while its filter is in effect.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { hashStringColor, statusText } from "./colors";
import { isDateKey } from "./format";
import type { AuthorIdentity } from "./identity";
import { Button, DialogFooter, Icon, IconButton, Notice, SearchField, TextField, alpha, mono, nums, radius, transition, type, useKit } from "./kit";
import { Dialog, HoverPressable, ToolButton, rowWash } from "./parts";
import { gitPathsRpc } from "../shared/contracts";
import type { BranchesResult, PathsResult, StatusResult, TagsResult } from "../shared/types";

/** One row of a list to pick one thing from: a branch, an author, a folder. */
export function OptionRow({
  icon,
  label,
  detail,
  color,
  selected,
  onPress,
  trailing,
}: {
  icon?: string;
  label: string;
  detail?: string;
  color?: string;
  selected: boolean;
  onPress: () => void;
  trailing?: boolean;
}) {
  const c = useKit();
  const tint = color ? statusText(color, c.text, c.light) : c.muted;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      aria-checked={selected}
      onPress={onPress}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 32,
        paddingHorizontal: 8,
        borderRadius: radius.control,
        ...transition,
        backgroundColor: selected ? c.selectedWash : rowWash(c, hovered),
      })}
    >
      {icon ? (
        <Icon name={icon} size={14} color={tint} />
      ) : (
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: tint }} />
      )}
      <Text numberOfLines={1} style={{ ...type.body, flex: 1, color: c.text }}>
        {label}
      </Text>
      {/* On the wash of the selected row the muted color is a shade short of 4.5:1. */}
      {detail ? <Text style={{ ...type.small, ...mono, color: selected ? c.mutedOnTint : c.muted }}>{detail}</Text> : null}
      {selected ? <Icon name="Check" size={14} color={c.accent} /> : null}
      {trailing && !selected ? <Icon name="ChevronRight" size={14} color={c.muted} /> : null}
    </HoverPressable>
  );
}

/** A filter's control in the toolbar, with the cross that clears it while it is in effect. */
function FilterControl({
  label,
  accessibilityLabel,
  icon,
  leading,
  active,
  clearLabel,
  onClear,
  onPress,
}: {
  label: string;
  accessibilityLabel?: string;
  icon?: string;
  /** Something drawn before the label in place of an icon, e.g. an author's dot. */
  leading?: ReactNode;
  active: boolean;
  clearLabel: string;
  onClear: () => void;
  onPress: () => void;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
      <ToolButton
        label={label}
        accessibilityLabel={accessibilityLabel}
        icon={icon}
        leading={leading}
        active={active}
        maxWidth={190}
        onPress={onPress}
      />
      {active ? <IconButton icon="X" label={clearLabel} size={20} iconSize={12} onPress={onClear} /> : null}
    </View>
  );
}

/** The name of a group inside a list, e.g. 「本地（9）」. */
function GroupLabel({ children }: { children: ReactNode }) {
  const c = useKit();
  return <Text style={{ ...type.label, color: c.muted, paddingHorizontal: 8, paddingTop: 8 }}>{children}</Text>;
}

/** What a list has to say when nothing in it matches. */
function NothingHere({ children }: { children: ReactNode }) {
  const c = useKit();
  return <Text style={{ ...type.body, color: c.muted, paddingVertical: 8 }}>{children}</Text>;
}

// ---------------------------------------------------------------------------
// branch scope
// ---------------------------------------------------------------------------

export function BranchScopeDropdown({
  branches,
  tags,
  status,
  scope,
  onChange,
}: {
  branches: BranchesResult | null;
  tags: TagsResult | null;
  status: StatusResult | null;
  scope: string;
  onChange: (ref: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const match = (name: string) => needle.length === 0 || name.toLowerCase().includes(needle);
  const locals = (branches?.locals ?? []).filter((branch) => match(branch.shortName));
  const remotes = (branches?.remotes ?? []).filter((branch) => match(branch.shortName));
  const tagList = (tags?.tags ?? []).filter((tag) => match(tag.shortName));
  const label = scope === "ALL" ? "所有分支" : scope.replace(/^refs\/(heads|remotes|tags)\//, "");
  const pick = (ref: string) => {
    onChange(ref);
    setOpen(false);
  };

  return (
    <>
      <FilterControl
        icon="GitBranch"
        label={label}
        active={scope !== "ALL"}
        clearLabel="清除分支筛选"
        onClear={() => onChange("ALL")}
        onPress={() => {
          setQuery("");
          setOpen(true);
        }}
      />

      <Dialog open={open} onOpenChange={setOpen} title="按分支筛选" icon="GitBranch" footer={() => null}>
        <SearchField value={query} onChange={setQuery} placeholder="搜索分支…" />
        <View style={{ gap: 2 }}>
          <OptionRow
            icon="GitMerge"
            label="所有分支"
            detail={`${(branches?.locals.length ?? 0) + (branches?.remotes.length ?? 0)} 个引用`}
            selected={scope === "ALL"}
            onPress={() => pick("ALL")}
          />
          {locals.length > 0 ? <GroupLabel>本地（{locals.length}）</GroupLabel> : null}
          {locals.map((branch) => (
            <OptionRow
              key={branch.name}
              label={branch.shortName}
              color={hashStringColor(branch.name)}
              detail={
                branch.isCurrent
                  ? "当前"
                  : branch.ahead || branch.behind
                    ? [branch.ahead ? `领先 ${branch.ahead}` : "", branch.behind ? `落后 ${branch.behind}` : ""].filter(Boolean).join("、")
                    : undefined
              }
              selected={scope === branch.name}
              onPress={() => pick(branch.name)}
            />
          ))}
          {remotes.length > 0 ? <GroupLabel>远程（{remotes.length}）</GroupLabel> : null}
          {remotes.map((branch) => (
            <OptionRow
              key={branch.name}
              label={branch.shortName}
              color={hashStringColor(branch.name)}
              selected={scope === branch.name}
              onPress={() => pick(branch.name)}
            />
          ))}
          {tagList.length > 0 ? <GroupLabel>标签（{tagList.length}）</GroupLabel> : null}
          {tagList.map((tag) => (
            <OptionRow
              key={tag.name}
              icon="Tag"
              label={tag.shortName}
              detail={tag.commitHash.slice(0, 7)}
              selected={scope === tag.name}
              onPress={() => pick(tag.name)}
            />
          ))}
          {locals.length === 0 && remotes.length === 0 && tagList.length === 0 ? (
            <NothingHere>{status?.ok === false ? "读取分支失败" : "没有匹配的分支"}</NothingHere>
          ) : null}
        </View>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// author
// ---------------------------------------------------------------------------

export function AuthorDropdown({
  authors,
  value,
  onChange,
}: {
  authors: readonly AuthorIdentity[];
  /** Selected identity key (see identityKey); empty clears the filter. */
  value: string;
  onChange: (value: string) => void;
}) {
  const c = useKit();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  // Emails are searchable too, so one of several same-named identities can be picked by hand.
  const filtered = authors.filter(
    (author) =>
      needle.length === 0 || author.name.toLowerCase().includes(needle) || author.email.toLowerCase().includes(needle),
  );
  const active = value.length > 0;
  const selected = active ? authors.find((author) => author.key === value) : undefined;
  const selectedLabel = selected?.label ?? value;
  const color = active ? statusText(hashStringColor(selectedLabel), c.text, c.light) : c.muted;

  return (
    <>
      <FilterControl
        accessibilityLabel={`按作者筛选（当前：${active ? selectedLabel : "全部"}）`}
        label={active ? selectedLabel : "作者"}
        leading={<View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />}
        active={active}
        clearLabel="清除作者筛选"
        onClear={() => onChange("")}
        onPress={() => {
          setQuery("");
          setOpen(true);
        }}
      />

      <Dialog open={open} onOpenChange={setOpen} title="按作者筛选" icon="User" footer={() => null}>
        <SearchField value={query} onChange={setQuery} placeholder="搜索名字或邮箱…" />
        <View style={{ gap: 2 }}>
          <OptionRow
            label="全部作者"
            detail={`${authors.reduce((sum, author) => sum + author.count, 0)} 条`}
            selected={!active}
            onPress={() => {
              onChange("");
              setOpen(false);
            }}
          />
          {filtered.map((author) => (
            <OptionRow
              key={author.key}
              label={author.label}
              detail={`${author.count} 条`}
              color={hashStringColor(author.label)}
              selected={value === author.key}
              onPress={() => {
                onChange(author.key);
                setOpen(false);
              }}
            />
          ))}
          {filtered.length === 0 ? <NothingHere>没有匹配的作者（列表来自已加载的提交）</NothingHere> : null}
        </View>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// date range with calendar
// ---------------------------------------------------------------------------

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

function formatDay(date: Date): string {
  const pad = (value: number) => value.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseDay(key: string): Date | null {
  if (!isDateKey(key)) return null;
  const date = new Date(`${key}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

interface CalendarCell {
  key: string;
  day: number;
  inMonth: boolean;
}

function monthCells(year: number, month: number): CalendarCell[] {
  const first = new Date(year, month, 1);
  const offset = (first.getDay() + 6) % 7; // Monday-first
  const start = new Date(year, month, 1 - offset);
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i += 1) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    cells.push({
      key: formatDay(date),
      day: date.getDate(),
      inMonth: date.getMonth() === month,
    });
  }
  return cells;
}

export function DateRangeDropdown({
  from,
  to,
  onFrom,
  onTo,
}: {
  from: string;
  to: string;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
}) {
  const c = useKit();
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(() => {
    const anchor = parseDay(from) ?? new Date();
    return { year: anchor.getFullYear(), month: anchor.getMonth() };
  });

  const active = from.length > 0 || to.length > 0;
  const cells = useMemo(() => monthCells(cursor.year, cursor.month), [cursor]);
  const todayKey = formatDay(new Date());

  const setRange = (nextFrom: string, nextTo: string) => {
    onFrom(nextFrom);
    onTo(nextTo);
  };

  const shiftMonth = (delta: number) => {
    setCursor((current) => {
      const date = new Date(current.year, current.month + delta, 1);
      return { year: date.getFullYear(), month: date.getMonth() };
    });
  };

  const pickDay = (key: string) => {
    if (!from || (from && to)) {
      onFrom(key);
      onTo("");
      return;
    }
    if (key < from) {
      onFrom(key);
      return;
    }
    onTo(key === from ? from : key);
  };

  const preset = (days: number | "thisMonth") => {
    const today = new Date();
    if (days === "thisMonth") {
      const first = new Date(today.getFullYear(), today.getMonth(), 1);
      setRange(formatDay(first), todayKey);
    } else if (days === 0) {
      setRange(todayKey, todayKey);
    } else {
      const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days);
      setRange(formatDay(start), todayKey);
    }
  };

  const label = active ? `${from ? from.slice(5) : "…"} ~ ${to ? to.slice(5) : "…"}` : "日期";

  return (
    <>
      <FilterControl
        icon="Calendar"
        label={label}
        active={active}
        clearLabel="清除日期筛选"
        onClear={() => setRange("", "")}
        onPress={() => {
          const anchor = parseDay(from) ?? new Date();
          setCursor({ year: anchor.getFullYear(), month: anchor.getMonth() });
          setOpen(true);
        }}
      />

      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="按日期筛选（本地时间）"
        icon="Calendar"
        footer={() => (
          <DialogFooter leading={<Text style={{ ...type.small, color: c.muted }}>先点起始日，再点结束日；单日只点一次后重复点当天即可</Text>}>
            <Button tone="primary" label="完成" onPress={() => setOpen(false)} />
          </DialogFooter>
        )}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {(
            [
              ["今天", 0],
              ["昨天", 1],
              ["最近 7 天", 6],
              ["最近 30 天", 29],
              ["本月", "thisMonth" as const],
            ] as const
          ).map(([title, days]) => (
            <Button key={title} size="sm" tone="secondary" label={title} onPress={() => preset(days)} />
          ))}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <IconButton icon="ChevronLeft" label="上个月" onPress={() => shiftMonth(-1)} />
          <Text style={{ ...type.body, fontWeight: "600", ...nums, color: c.text }}>
            {cursor.year} 年 {cursor.month + 1} 月
          </Text>
          <IconButton icon="ChevronRight" label="下个月" onPress={() => shiftMonth(1)} />
        </View>

        <View>
          <View style={{ flexDirection: "row" }}>
            {WEEKDAYS.map((weekday) => (
              <View key={weekday} style={{ flex: 1, alignItems: "center", paddingBottom: 4 }}>
                <Text style={{ ...type.label, color: c.muted }}>{weekday}</Text>
              </View>
            ))}
          </View>
          {Array.from({ length: 6 }, (_, week) => (
            <View key={week} style={{ flexDirection: "row" }}>
              {cells.slice(week * 7, week * 7 + 7).map((cell) => {
                const isFrom = cell.key === from && from.length > 0;
                const isTo = cell.key === to && to.length > 0;
                const inRange = from.length > 0 && to.length > 0 && cell.key > from && cell.key < to;
                const isToday = cell.key === todayKey;
                const filled = isFrom || isTo;
                return (
                  <HoverPressable
                    key={cell.key}
                    accessibilityRole="button"
                    accessibilityLabel={cell.key}
                    disabled={!cell.inMonth}
                    onPress={() => pickDay(cell.key)}
                    style={({ hovered }) => ({
                      flex: 1,
                      aspectRatio: 46 / 34,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: radius.control,
                      ...transition,
                      opacity: cell.inMonth ? 1 : 0.4,
                      backgroundColor: filled ? c.brand : inRange ? c.selectedWash : cell.inMonth ? rowWash(c, hovered) : "transparent",
                      borderWidth: isToday && !filled ? 1 : 0,
                      borderColor: c.accent,
                    })}
                  >
                    <Text
                      style={{
                        ...type.body,
                        ...mono,
                        color: filled ? c.brandText : cell.inMonth ? c.text : c.muted,
                      }}
                    >
                      {cell.day}
                    </Text>
                  </HoverPressable>
                );
              })}
            </View>
          ))}
        </View>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// path browser
// ---------------------------------------------------------------------------

/** The dialog's list of a directory's entries gives up this much height before it scrolls. */
const LIST_MAX_HEIGHT = 320;

export function PathDropdown({
  repoPath,
  value,
  onChange,
}: {
  repoPath: string | null;
  value: string;
  onChange: (value: string) => void;
}) {
  const c = useKit();
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState("");
  const [result, setResult] = useState<PathsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [manual, setManual] = useState("");
  const pathsRpc = useRpc(gitPathsRpc);
  const repoRef = useRef<string | null>(null);

  const load = useCallback(
    async (target: string) => {
      if (!repoPath) return;
      setLoading(true);
      try {
        const next = await pathsRpc({ repoPath, dir: target });
        // The panel may have moved to another repository while git was running.
        if (repoRef.current !== repoPath) return;
        setResult(next);
        if (next.ok) setDir(next.dir);
      } catch {
        if (repoRef.current !== repoPath) return;
        setResult({ ok: false, error: "读取目录失败", dir: target, dirs: [], files: [] });
      } finally {
        setLoading(false);
      }
    },
    [pathsRpc, repoPath],
  );

  // Another repository: the browser must show its tree, starting at the root.
  useEffect(() => {
    repoRef.current = repoPath;
    setResult(null);
    setDir("");
  }, [repoPath]);

  useEffect(() => {
    if (open && result === null) {
      void load("");
    }
  }, [load, open, result]);

  const crumbs = dir.length > 0 ? dir.split("/") : [];
  const select = (path: string) => {
    onChange(path);
    setOpen(false);
  };

  return (
    <>
      <FilterControl
        icon="Folder"
        label={value.length > 0 ? value : "路径"}
        active={value.trim().length > 0}
        clearLabel="清除路径筛选"
        onClear={() => onChange("")}
        onPress={() => {
          setManual("");
          setOpen(true);
          if (result === null) void load("");
        }}
      />

      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="按路径筛选"
        icon="Folder"
        footer={() => (
          <DialogFooter
            leading={
              <TextField
                accessibilityLabel="手动输入的路径"
                mono
                value={manual}
                onChangeText={setManual}
                placeholder="或手动输入路径，如 src/"
                wrapStyle={{ flex: 1, minWidth: 0 }}
              />
            }
          >
            <Button tone="primary" label="应用" disabled={manual.trim().length === 0} onPress={() => select(manual.trim())} />
          </DialogFooter>
        )}
      >
        {/* breadcrumb */}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 2 }}>
          <Crumb label="仓库根目录" onPress={() => void load("")} mono />
          {crumbs.map((crumb, index) => (
            <View key={crumbs.slice(0, index + 1).join("/")} style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ ...type.small, ...mono, color: c.muted }}> / </Text>
              <Crumb label={crumb} mono onPress={() => void load(crumbs.slice(0, index + 1).join("/"))} />
            </View>
          ))}
          {dir.length > 0 ? (
            <Button size="sm" tone="secondary" label="选定此目录" onPress={() => select(dir)} />
          ) : null}
        </View>

        <View
          style={{
            borderRadius: radius.control,
            borderWidth: 1,
            borderColor: c.line,
            padding: 4,
          }}
        >
          {loading ? (
            <View style={{ paddingVertical: 32, alignItems: "center" }}>
              <ActivityIndicator color={c.muted} />
            </View>
          ) : result?.ok ? (
            <ScrollView style={{ maxHeight: LIST_MAX_HEIGHT }} nestedScrollEnabled>
              <DirectoryList result={result} onLoad={load} onSelect={select} />
            </ScrollView>
          ) : (
            <Notice tone="danger">{result?.error ?? "读取目录失败"}</Notice>
          )}
        </View>
      </Dialog>
    </>
  );
}

/** A step of the path the browser is in; pressing it goes back to that folder. */
function Crumb({ label, onPress, mono: isMono }: { label: string; onPress: () => void; mono?: boolean }) {
  const c = useKit();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ hovered }) => ({
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: radius.control,
        backgroundColor: rowWash(c, hovered),
      })}
    >
      <Text style={{ ...type.body, ...(isMono ? mono : null), fontWeight: "600", color: c.accent }}>{label}</Text>
    </HoverPressable>
  );
}

function DirectoryList({
  result,
  onLoad,
  onSelect,
}: {
  result: PathsResult;
  onLoad: (dir: string) => void;
  onSelect: (path: string) => void;
}) {
  const c = useKit();
  return (
    <View style={{ gap: 1 }}>
      {result.dirs.map((name) => {
        const fullPath = result.dir.length > 0 ? `${result.dir}/${name}` : name;
        return (
          <View key={fullPath} style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ flex: 1 }}>
              <OptionRow icon="Folder" label={name} selected={false} onPress={() => onSelect(fullPath)} />
            </View>
            <IconButton icon="ChevronRight" label={`进入 ${name}`} size={24} iconSize={14} onPress={() => onLoad(fullPath)} />
          </View>
        );
      })}
      {result.files.map((name) => (
        <OptionRow
          key={name}
          icon="FileText"
          label={name}
          selected={false}
          onPress={() => onSelect(result.dir.length > 0 ? `${result.dir}/${name}` : name)}
        />
      ))}
      {result.dirs.length === 0 && result.files.length === 0 ? (
        <Text style={{ ...type.body, color: c.muted, padding: 8 }}>此目录下没有跟踪的文件</Text>
      ) : null}
    </View>
  );
}
