import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, PanResponder, Text, View, type LayoutChangeEvent } from "react-native";
import { REF_COLORS, laneColor, statusText } from "./colors";
import { formatRelativeTime, formatShortTime } from "./format";
import { committerDiffers, identityKey } from "./identity";
import {
  Button,
  EmptyState,
  Icon,
  alpha,
  mono,
  nums,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import {
  CHIP_FLOOR,
  CHIP_GAP,
  CHIP_GAP_AFTER,
  CHIP_MAX,
  CHIP_SHARE,
  FOLD_CHIP_WIDTH,
  HASH_COL_MAX,
  chipFit,
  chipRoom,
  chipsThatFit,
  fitColumn,
  hashColumnWidth,
  type Metrics,
} from "./metrics";
import { Dialog, HoverPressable, rowWash, useCopy, useMetrics } from "./parts";
import { ContextMenuModal, MenuButton, type MenuItem } from "./ContextMenu";
import { DENSITIES, DENSITY_LABELS, type Density } from "../shared/view";
import {
  DESKTOP_GRAPH,
  PHONE_GRAPH,
  ROOMY_GRAPH,
  computeGraph,
  graphWidth,
  laneX,
  rowSegments,
  type GraphGeometry,
  type GraphRow,
} from "./graph";
import type { CommitSummary } from "../shared/types";

const MIN_COL_W = 40;

/** Room between the chips of a row and what shares their line. */
const LINE_GAP = 6;

export interface CommitActions {
  onCherryPick: (hash: string) => void;
  onCheckoutCommit: (hash: string) => void;
  onReset: (hash: string, mode: "soft" | "mixed" | "hard") => void;
  onRevert: (hash: string) => void;
  onCreateBranchHere: (hash: string) => void;
  onCreateTagHere: (hash: string) => void;
}

function GraphCell({
  row,
  isHead,
  isMerge,
  geometry,
}: {
  row: GraphRow;
  isHead: boolean;
  isMerge: boolean;
  geometry: GraphGeometry;
}) {
  const c = useKit();
  const { verticals, diagonals } = rowSegments(row, geometry);
  const color = laneColor(row.nodeLane);
  const rowHeight = geometry.rowHeight;
  const mid = rowHeight / 2;
  return (
    <View style={{ width: "100%", height: rowHeight }}>
      {verticals.map((segment, index) => (
        <View
          key={`v${index}`}
          style={{
            position: "absolute",
            left: laneX(segment.lane, geometry) - 1,
            top: segment.top,
            width: 2,
            // Rows tile the graph and each rounds its own segment to device pixels, so on a
            // screen whose scale is not an integer a lane shows hairline gaps at the row
            // seams. A segment that reaches the bottom runs one pixel into the next row.
            height: Math.max(1, segment.height) + (segment.top + segment.height >= rowHeight ? 1 : 0),
            backgroundColor: laneColor(segment.lane),
          }}
        />
      ))}
      {diagonals.map((segment, index) => {
        const x1 = laneX(segment.fromLane, geometry);
        const x2 = laneX(segment.toLane, geometry);
        const y1 = segment.fromY;
        const y2 = segment.toY;
        const dx = x2 - x1;
        const dy = y2 - y1;
        // One pixel over-long for the same reason as the verticals: it closes the seam to
        // the lane that continues from it in the next row.
        const length = Math.sqrt(dx * dx + dy * dy) + 1;
        const angle = Math.atan2(dy, dx);
        return (
          <View
            key={`d${index}`}
            style={{
              position: "absolute",
              left: x1 + dx / 2 - length / 2,
              top: y1 + dy / 2 - 1,
              width: length,
              height: 2,
              backgroundColor: laneColor(segment.fromLane),
              transform: [{ rotate: `${angle}rad` }],
            }}
          />
        );
      })}
      {isHead ? (
        <View
          style={{
            position: "absolute",
            left: laneX(row.nodeLane, geometry) - 6,
            top: mid - 6,
            width: 12,
            height: 12,
            borderRadius: 6,
            borderWidth: 1.5,
            borderColor: color,
            opacity: 0.5,
          }}
        />
      ) : null}
      {isMerge ? (
        // Merge commit: IDEA-style ring with a core dot.
        <View
          style={{
            position: "absolute",
            left: laneX(row.nodeLane, geometry) - 4,
            top: mid - 4,
            width: 8,
            height: 8,
            borderRadius: 4,
            borderWidth: 1.5,
            borderColor: color,
            backgroundColor: c.bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: 3, height: 3, borderRadius: 1.5, backgroundColor: color }} />
        </View>
      ) : (
        <View
          style={{
            position: "absolute",
            left: laneX(row.nodeLane, geometry) - 3.5,
            top: mid - 3.5,
            width: 7,
            height: 7,
            borderRadius: 3.5,
            backgroundColor: color,
            borderWidth: 1.5,
            borderColor: c.bg,
          }}
        />
      )}
    </View>
  );
}

/** Dangling lanes on the last row: history continues below the loaded page. */
function StubCell({ row, knownHashes, geometry }: { row: GraphRow; knownHashes: Set<string>; geometry: GraphGeometry }) {
  const stubs = row.bottomLanes
    .map((hash, lane) => ({ hash, lane }))
    .filter((stub) => !knownHashes.has(stub.hash));
  if (stubs.length === 0) return null;
  return (
    <>
      {stubs.map((stub) => (
        <View
          key={stub.hash}
          style={{
            position: "absolute",
            left: laneX(stub.lane, geometry) - 3,
            top: geometry.rowHeight - 7,
            width: 6,
            height: 6,
            backgroundColor: laneColor(stub.lane),
            transform: [{ rotate: "0.785rad" }],
          }}
        />
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// ref badges: merge local "main" with remote "origin/main" into one chip
// ---------------------------------------------------------------------------

interface RefBadge {
  label: string;
  kind: "local" | "remote" | "both";
}

export function buildRefBadges(refs: readonly string[]): { isHead: boolean; branches: RefBadge[]; tags: string[] } {
  const locals = new Set<string>();
  const remotes = new Set<string>();
  const tags: string[] = [];
  let isHead = false;
  for (const ref of refs) {
    if (ref === "HEAD") {
      isHead = true;
      continue;
    }
    if (ref.startsWith("HEAD -> ")) {
      isHead = true;
      locals.add(ref.slice("HEAD -> ".length));
      continue;
    }
    if (ref.startsWith("tag: ")) {
      tags.push(ref.slice("tag: ".length));
      continue;
    }
    if (ref.includes("/")) {
      remotes.add(ref);
    } else {
      locals.add(ref);
    }
  }
  const badges: RefBadge[] = [];
  for (const name of locals) {
    const remote = [...remotes].find((candidate) => candidate.endsWith(`/${name}`));
    if (remote) {
      badges.push({ label: name, kind: "both" });
      remotes.delete(remote);
    } else {
      badges.push({ label: name, kind: "local" });
    }
  }
  for (const name of remotes) {
    badges.push({ label: name, kind: "remote" });
  }
  return { isHead, branches: badges, tags };
}

// Inline chip budget: extra branches/tags collapse into a "+N" chip and the
// full list moves to the hover popover, so multi-ref commits stop crowding
// the commit message.
const MAX_BRANCH_CHIPS = 2;
const MAX_TAG_CHIPS = 1;

/** The one or two dots marking a branch chip as local, remote or both. */
function refDots(kind: RefBadge["kind"], size: number) {
  return (
    <>
      {kind !== "remote" ? <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: REF_COLORS.local }} /> : null}
      {kind !== "local" ? <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: REF_COLORS.remote }} /> : null}
    </>
  );
}

function RefChip({ color, label, strong = false, mono: isMono = true, shrink = false, onLayout, children }: {
  color: string;
  label: string;
  strong?: boolean;
  mono?: boolean;
  /** Whether the chip may get narrower than its name: only one left alone, wider than its share of the line. */
  shrink?: boolean;
  /** Reports how wide the chip laid out at its full width, for the folding of the row's chips. */
  onLayout?: (event: LayoutChangeEvent) => void;
  children?: React.ReactNode;
}) {
  const c = useKit();
  const m = useMetrics();
  return (
    <View
      onLayout={onLayout}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        height: m.density === "compact" ? 18 : 20,
        paddingHorizontal: 5,
        borderRadius: radius.tag,
        backgroundColor: alpha(color, c.light ? 0.16 : 0.22),
        maxWidth: CHIP_MAX,
        // A chip that gives way ends in an ellipsis of its own; one that does not is never squeezed.
        flexShrink: shrink ? 1 : 0,
      }}
    >
      {children}
      <Text
        numberOfLines={1}
        style={{
          ...type.label,
          ...(isMono ? { fontFamily: mono.fontFamily } : null),
          fontWeight: strong ? "700" : "500",
          color: strong ? statusText(color, c.text, c.light) : c.text,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

/** How wide the chips of a row have laid out, by key, for the sizes in use. A chip is measured only where it is drawn at its full width. */
function useChipWidths(m: Metrics) {
  const [laid, setLaid] = useState<{ m: Metrics; widths: Map<string, number> }>(() => ({ m, widths: new Map() }));
  const widths = laid.m === m ? laid.widths : undefined;
  const note = (key: string) => (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    setLaid((prev) => {
      const kept = prev.m === m ? prev.widths : undefined;
      if (kept !== undefined && Math.abs((kept.get(key) ?? -1) - width) < 0.5) return prev;
      return { m, widths: new Map(kept).set(key, width) };
    });
  };
  return { widths, note };
}

interface RefChipSpec {
  key: string;
  color: string;
  label: string;
  strong?: boolean;
  /** What stands before the name: the dots of a branch's kind, or a tag's icon. */
  mark?: React.ReactNode;
}

function RefBadges({
  refs,
  onPopoverChange,
  maxBranches = MAX_BRANCH_CHIPS,
  onShowAll,
  room,
  after = 0,
  onCrowded,
  nothingLeft = false,
}: {
  refs: string[];
  /** Notifies the owning row so it can raise its zIndex while the popover is open. */
  onPopoverChange?: (open: boolean) => void;
  /** Branch chips shown before the rest fold into "+N"; phones share their line with more. */
  maxBranches?: number;
  /** Lists every ref in a sheet. Set where there is no hover to open the popover with. */
  onShowAll?: () => void;
  /** Width of the line the chips share with the commit's subject; past a share of it they fold. */
  room: number;
  /** Width of what follows the chips on that line, where more than the subject does (a phone's second line). */
  after?: number;
  /** Says so when a chip that is whole would be cut for what follows: that gives way instead (see chipFit). */
  onCrowded?: () => void;
  /** Whether nothing more can give way: then a whole chip is shortened rather than cut. */
  nothingLeft?: boolean;
}) {
  const c = useKit();
  const m = useMetrics();
  const { isHead, branches, tags } = useMemo(() => buildRefBadges(refs), [refs]);
  const [hovered, setHovered] = useState(false);
  // The same list for the keyboard: the badges are a stop of the Tab order, so focusing them opens it too.
  const [focused, setFocused] = useState(false);
  // How wide each chip laid out at its full width: a chip folded away is not laid out again, and keeps its width.
  const { widths: laidOut, note } = useChipWidths(m);
  const popoverOpen = hovered || (focused && !m.phone);
  const counted = branches.slice(0, maxBranches);
  const countedTags = tags.slice(0, MAX_TAG_CHIPS);
  const beyondCount = branches.length - counted.length + (tags.length - countedTags.length);
  // The chips in the order they are drawn. A branch and a tag may share a name and differ in width.
  const chips: RefChipSpec[] = [
    ...(isHead ? [{ key: "HEAD", color: REF_COLORS.head, label: "HEAD", strong: true }] : []),
    ...counted.map((chip) => ({
      key: `branch:${chip.label}`,
      color: chip.kind === "remote" ? REF_COLORS.remote : REF_COLORS.local,
      label: chip.label,
      mark: refDots(chip.kind, 6),
    })),
    ...countedTags.map((tag) => ({
      key: `tag:${tag}`,
      color: REF_COLORS.tag,
      label: tag,
      mark: <Icon name="Tag" size={11} color={statusText(REF_COLORS.tag, c.text, c.light)} />,
    })),
  ];
  // Chips fold from the end until they fit whole into the room chipRoom gives them. Until the line is
  // measured and every chip has laid out once, they are all drawn; a chip is never 0 wide.
  const widths = chips.map((chip) => laidOut?.get(chip.key) ?? 0);
  const budget = chipRoom(room, after);
  // The group is capped by the same width the folding goes by, as a share of the line.
  const cap = room > 0 ? Math.min(1, budget / room) : CHIP_SHARE;
  const foldWidth = laidOut?.get("+N") ?? FOLD_CHIP_WIDTH;
  const measured = room > 0 && widths.every((width) => width > 0);
  const fitting = measured ? chipsThatFit(widths, budget, foldWidth) : chips.length;
  const shown = chips.slice(0, fitting);
  const folded = chips.length - shown.length + beyondCount;
  const fit = chipFit(widths.slice(0, fitting), budget, folded > 0 ? CHIP_GAP + foldWidth : 0);
  // The one case folding cannot solve: a single chip left that is wider than its share, and cut short already.
  // It gives way further, ending in an ellipsis rather than a cut; it is not measured then, and keeps the
  // width it is folded by. A chip that would be cut for the first time asks for room instead —
  // and shortens after all when nothing has any to give.
  const yielding = measured && (fit === "shorten" || (fit === "crowded" && nothingLeft));
  const crowded = measured && fit === "crowded" && !nothingLeft;
  useEffect(() => {
    if (crowded) onCrowded?.();
  }, [crowded, onCrowded]);
  // A commit without refs draws nothing; the hook above must run all the same (a row can gain a ref later).
  if (!isHead && branches.length === 0 && tags.length === 0) return null;
  return (
    <HoverPressable
      accessibilityRole={m.phone ? "button" : undefined}
      accessibilityLabel={`此提交的引用：${[...(isHead ? ["HEAD"] : []), ...branches.map((badge) => badge.label), ...tags].join("、")}`}
      onHoverIn={() => {
        setHovered(true);
        onPopoverChange?.(true);
      }}
      onHoverOut={() => {
        setHovered(false);
        onPopoverChange?.(false);
      }}
      onFocus={() => {
        setFocused(true);
        onPopoverChange?.(true);
      }}
      onBlur={() => {
        setFocused(false);
        onPopoverChange?.(false);
      }}
      onPress={m.phone ? onShowAll : undefined}
      style={() => ({
        position: "relative",
        flexDirection: "row",
        gap: 4,
        // No give in either direction: the chips stay within their share of the line, and a long
        // subject beside them never squeezes a folded "+N" out of sight.
        flexShrink: 0,
        maxWidth: `${Math.round(cap * 1000) / 10}%`,
        minWidth: 0,
        alignItems: "center",
      })}
    >
      <View style={{ flexDirection: "row", gap: CHIP_GAP, flexShrink: 1, minWidth: 0, alignItems: "center", overflow: "hidden" }}>
        {shown.map((chip, index) => {
          const last = yielding && index === shown.length - 1;
          return (
            <RefChip key={chip.key} color={chip.color} label={chip.label} strong={chip.strong} shrink={last} onLayout={last ? undefined : note(chip.key)}>
              {chip.mark}
            </RefChip>
          );
        })}
        {folded > 0 ? (
          <View
            onLayout={note("+N")}
            style={{
              height: m.density === "compact" ? 18 : 20,
              flexShrink: 0,
              paddingHorizontal: 5,
              borderRadius: radius.tag,
              backgroundColor: c.raised,
              justifyContent: "center",
            }}
          >
            <Text style={{ ...type.label, ...mono, color: c.mutedOnTint }}>+{folded}</Text>
          </View>
        ) : null}
      </View>
      {popoverOpen ? (
        <View
          style={{
            position: "absolute",
            left: -2,
            top: "100%",
            marginTop: 6,
            zIndex: 50,
            minWidth: 150,
            maxWidth: 340,
            borderRadius: radius.card,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.surface,
            paddingHorizontal: 12,
            paddingVertical: 8,
            gap: 6,
            elevation: 8,
            shadowColor: c.text,
            shadowOpacity: 0.18,
            shadowRadius: 10,
            shadowOffset: { width: 0, height: 4 },
          }}
        >
          {isHead ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: REF_COLORS.head }} />
              <Text style={{ ...mono, fontSize: m.meta, fontWeight: "700", color: c.text }}>HEAD</Text>
            </View>
          ) : null}
          {branches.map((badge) => (
            <View key={badge.label} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>{refDots(badge.kind, 7)}</View>
              <Text numberOfLines={1} style={{ ...mono, fontSize: m.meta, color: c.text }}>
                {badge.label}
              </Text>
            </View>
          ))}
          {tags.map((tag) => (
            <View key={tag} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="Tag" size={12} color={statusText(REF_COLORS.tag, c.text, c.light)} />
              <Text style={{ ...mono, fontSize: m.meta, color: c.text }}>{tag}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </HoverPressable>
  );
}

/**
 * Every reference of one commit for touch layouts: a phone has no hover, so
 * the refs a row folds into "+N" could not be seen at all without it.
 */
function RefSheet({ refs, open, onOpenChange }: { refs: string[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const c = useKit();
  const m = useMetrics();
  const { isHead, branches, tags } = useMemo(() => buildRefBadges(refs), [refs]);
  const rows: { key: string; label: string; mark: React.ReactNode }[] = [
    ...(isHead ? [{ key: "HEAD", label: "HEAD", mark: <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: REF_COLORS.head }} /> }] : []),
    ...branches.map((badge) => ({ key: badge.label, label: badge.label, mark: refDots(badge.kind, 8) })),
    ...tags.map((tag) => ({
      key: `tag:${tag}`,
      label: tag,
      mark: <Icon name="Tag" size={14} color={statusText(REF_COLORS.tag, c.text, c.light)} />,
    })),
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="此提交的引用" icon="GitBranch" footer={() => null}>
      <View style={{ gap: 2 }}>
        {rows.map((row) => (
          <View key={row.key} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, paddingVertical: m.phone ? 11 : 7 }}>
            <View style={{ width: 16, flexDirection: "row", justifyContent: "center" }}>{row.mark}</View>
            <Text numberOfLines={1} style={{ ...mono, fontSize: m.phone ? type.body.fontSize : m.text, color: c.text, flex: 1 }}>
              {row.label}
            </Text>
          </View>
        ))}
      </View>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// column resize handle (mouse drag via PanResponder)
// ---------------------------------------------------------------------------

function ColumnResizeHandle({ width, onChange }: { width: number; onChange: (next: number) => void }) {
  const c = useKit();
  const [active, setActive] = useState(false);
  // Snapshot the width at drag start: the responder closure is created once,
  // so it must read the live value through a ref rather than the stale prop.
  const widthRef = useRef(width);
  widthRef.current = width;
  const startRef = useRef(width);
  const [pan] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        startRef.current = widthRef.current;
        setActive(true);
      },
      onPanResponderMove: (_event, gesture) => {
        onChange(startRef.current + gesture.dx);
      },
      onPanResponderRelease: () => setActive(false),
      onPanResponderTerminate: () => setActive(false),
    }),
  );
  return (
    <View {...pan.panHandlers} style={{ width: 12, marginLeft: -6, height: 24, justifyContent: "center", alignItems: "center" }}>
      <View
        style={{
          width: 2,
          height: active ? 16 : 10,
          borderRadius: 1,
          ...transition,
          backgroundColor: active ? c.accent : c.lineStrong,
        }}
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

interface ColumnWidths {
  time: number;
  hash: number;
  author: number;
}

/**
 * One commit row. Rows are siblings of each other and zIndex only orders
 * siblings, so while the ref popover is open this row raises its zIndex to
 * make the popover paint over the rows below it instead of under them.
 */
function CommitRow({
  commit,
  row,
  isLast,
  knownHashes,
  selected,
  width,
  showColumns,
  colWidths,
  authorLabels,
  actions,
  onSelect,
  geometry,
}: {
  commit: CommitSummary;
  row: GraphRow;
  isLast: boolean;
  knownHashes: Set<string>;
  selected: boolean;
  width: number;
  showColumns: { time: boolean; hash: boolean; author: boolean };
  colWidths: ColumnWidths;
  /** Identity key → label over the whole loaded log (see collectAuthors). */
  authorLabels: ReadonlyMap<string, string>;
  actions: CommitActions;
  onSelect: (hash: string) => void;
  geometry: GraphGeometry;
}) {
  const c = useKit();
  const m = useMetrics();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [refsOpen, setRefsOpen] = useState(false);
  // The width of the line the reference chips share with the subject (on a phone: with the rest of the row).
  const [room, setRoom] = useState(0);
  const measure = (event: LayoutChangeEvent) => setRoom(event.nativeEvent.layout.width);
  // On a phone's second line the hash, the author and the time come first, each at its full width, and the
  // chips get what is left. The time is shown whole or not at all: 「Dana Kim · 3…」 tells neither how
  // long nor when.
  const [after, setAfter] = useState({ hash: 0, author: 0, time: 0 });
  const noteAfter = (part: "hash" | "author" | "time") => (event: LayoutChangeEvent): void => {
    const width = event.nativeEvent.layout.width;
    setAfter((prev) => (prev[part] === width ? prev : { ...prev, [part]: width }));
  };
  const measured = room > 0 && after.hash > 0 && after.author > 0 && after.time > 0;
  // What follows the chips: the two gaps of the line among the three are theirs.
  const rest = after.hash + after.author + 2 * LINE_GAP;
  // The time stays off once the chips have asked for its room, until the line or the refs change
  // (another line asks anew: the answer is read off the key during the render, not in an effect
  // after it, which would undo what the chips asked for in the same commit).
  const lineKey = `${room}|${commit.refs.join(" ")}`;
  const [asked, setAsked] = useState({ lineKey: "", gone: false });
  const timeGone = asked.lineKey === lineKey && asked.gone;
  const crowd = useCallback(() => setAsked({ lineKey, gone: true }), [lineKey]);
  const timeShown = !measured || (!timeGone && room - rest - after.time - CHIP_GAP_AFTER >= CHIP_FLOOR);
  const afterChips = m.phone && measured ? rest + (timeShown ? after.time : 0) : 0;
  const copy = useCopy();
  const isMerge = commit.parents.length >= 2;
  const { isHead, branches, tags } = buildRefBadges(commit.refs);
  // On the wash of the selected row the muted color is a shade short of 4.5:1.
  const meta = { fontSize: m.meta, lineHeight: type.small.lineHeight, color: selected ? c.mutedOnTint : c.muted } as const;
  const menuItems: MenuItem[] = [
    { key: "copy", label: `复制哈希 ${commit.shortHash}`, icon: "Copy", onPress: () => void copy(commit.hash, `哈希 ${commit.shortHash}`) },
    { key: "-", label: "", onPress: () => {} },
    { key: "cherry", label: "Cherry-pick 到当前分支", icon: "GitCommitHorizontal", onPress: () => actions.onCherryPick(commit.hash) },
    { key: "checkout", label: "检出此提交（分离头指针）", icon: "LogIn", onPress: () => actions.onCheckoutCommit(commit.hash) },
    { key: "-", label: "", onPress: () => {} },
    { key: "reset-soft", label: "重置到此处 · 保留改动（soft）", icon: "Undo2", onPress: () => actions.onReset(commit.hash, "soft") },
    { key: "reset-mixed", label: "重置到此处 · 保留工作区（mixed）", icon: "Undo2", onPress: () => actions.onReset(commit.hash, "mixed") },
    { key: "reset-hard", label: "重置到此处 · 丢弃改动（hard）", icon: "Trash2", danger: true, onPress: () => actions.onReset(commit.hash, "hard") },
    { key: "revert", label: "还原此提交（revert）", icon: "History", onPress: () => actions.onRevert(commit.hash) },
    { key: "-", label: "", onPress: () => {} },
    { key: "branch", label: "在此提交新建分支…", icon: "GitBranch", onPress: () => actions.onCreateBranchHere(commit.hash) },
    { key: "tag", label: "在此提交新建标签…", icon: "Tag", onPress: () => actions.onCreateTagHere(commit.hash) },
  ];
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`提交 ${commit.subject}`}
      onPress={() => onSelect(commit.hash)}
      style={({ hovered, pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        height: geometry.rowHeight,
        gap: 8,
        paddingHorizontal: m.phone ? 6 : 4,
        backgroundColor: selected ? c.selectedWash : pressed || hovered ? c.hover : "transparent",
        borderLeftWidth: 2,
        borderLeftColor: selected ? c.accent : "transparent",
        zIndex: popoverOpen ? 30 : 0,
      })}
    >
      <View style={{ width }}>
        <GraphCell row={row} isHead={isHead} isMerge={isMerge} geometry={geometry} />
        {isLast ? <StubCell row={row} knownHashes={knownHashes} geometry={geometry} /> : null}
      </View>
      {m.phone ? (
        // Two lines give the message the whole remaining width; refs, hash,
        // author and time share the second.
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ fontSize: m.text, lineHeight: type.body.lineHeight, color: c.text }}>
            {commit.subject}
          </Text>
          <View onLayout={measure} style={{ flexDirection: "row", alignItems: "center", gap: LINE_GAP, minWidth: 0, overflow: "hidden" }}>
            <RefBadges
              refs={commit.refs}
              onPopoverChange={setPopoverOpen}
              maxBranches={1}
              onShowAll={() => setRefsOpen(true)}
              room={room}
              after={afterChips}
              onCrowded={crowd}
              nothingLeft={!timeShown}
            />
            <Text numberOfLines={1} onLayout={noteAfter("hash")} style={{ ...mono, ...meta, flexShrink: 0 }}>
              {commit.shortHash}
            </Text>
            <Text numberOfLines={1} onLayout={noteAfter("author")} style={{ ...meta, flexShrink: 0, maxWidth: "40%" }}>
              {commit.authorName}
            </Text>
            {/* Drawn at its full width before the line is measured too: whether it stays is decided once it has laid out. */}
            {timeShown ? (
              <Text numberOfLines={1} onLayout={noteAfter("time")} style={{ ...meta, flexShrink: 0 }}>
                {" · "}
                {formatRelativeTime(commit.authorDate)}
              </Text>
            ) : null}
          </View>
        </View>
      ) : (
        <>
          {showColumns.time ? (
            <Text numberOfLines={1} style={{ ...mono, ...meta, width: colWidths.time }}>
              {formatShortTime(commit.authorDate)}
            </Text>
          ) : null}
          {showColumns.hash ? (
            <Text numberOfLines={1} style={{ ...mono, ...meta, width: colWidths.hash }}>
              {commit.shortHash}
            </Text>
          ) : null}
          <View onLayout={measure} style={{ flexDirection: "row", alignItems: "center", gap: LINE_GAP, flex: 1, minWidth: 0 }}>
            {/* Beside the subject alone a chip shortens rather than overflows its share: the subject gives it no room. */}
            <RefBadges refs={commit.refs} onPopoverChange={setPopoverOpen} room={room} nothingLeft />
            <Text numberOfLines={1} style={{ fontSize: m.text, lineHeight: type.body.lineHeight, fontWeight: "500", color: c.text, flexShrink: 1 }}>
              {commit.subject}
            </Text>
          </View>
          {showColumns.author && committerDiffers(commit) ? (
            <View accessible accessibilityLabel={`提交者 ${identityKey(commit.committerName, commit.committerEmail)}`} style={{ width: 16, alignItems: "center" }}>
              <Icon name="RefreshCw" size={12} color={c.muted} />
            </View>
          ) : null}
          {showColumns.author ? (
            <Text numberOfLines={1} style={{ ...meta, width: colWidths.author, textAlign: "right" }}>
              {authorLabels.get(identityKey(commit.authorName, commit.authorEmail)) ?? commit.authorName}
            </Text>
          ) : null}
        </>
      )}
      <MenuButton label={`提交 ${commit.shortHash} 的操作`} icon="GitCommitHorizontal" items={menuItems} />
      {m.phone && (isHead || branches.length > 0 || tags.length > 0) ? (
        <RefSheet refs={commit.refs} open={refsOpen} onOpenChange={setRefsOpen} />
      ) : null}
    </HoverPressable>
  );
}

/** The widths the three columns start at for a density; a column the person dragged keeps its width. */
function columnDefaults(metrics: Metrics, commits: readonly CommitSummary[]): ColumnWidths {
  return {
    time: fitColumn("12-11 20:40", metrics.mono),
    hash: hashColumnWidth(commits.map((commit) => commit.shortHash), metrics),
    author: metrics.density === "compact" ? 96 : 104,
  };
}

export function CommitList({
  commits,
  selectedHash,
  onSelect,
  loading,
  loadingMore,
  hasMore,
  onLoadMore,
  totalCount,
  actions,
  authorLabels,
  density,
  onDensityChange,
  widthMode = "full",
}: {
  commits: CommitSummary[];
  selectedHash: string | null;
  onSelect: (hash: string) => void;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  onLoadMore: () => void;
  totalCount: number;
  actions: CommitActions;
  /** Identity key → author label; computed over the whole loaded log, not the filtered view. */
  authorLabels: ReadonlyMap<string, string>;
  /** Row height and type size of the rows, chosen in the header's menu. */
  density: Density;
  onDensityChange: (density: Density) => void;
  /** Narrow panels drop the author (medium) and time (narrow) columns to keep
   *  the message readable; explicit column toggles only apply when full. */
  widthMode?: "full" | "medium" | "narrow";
}) {
  const c = useKit();
  const m = useMetrics();
  const graph = useMemo(() => computeGraph(commits), [commits]);
  const geometry = m.phone ? PHONE_GRAPH : density === "compact" ? DESKTOP_GRAPH : ROOMY_GRAPH;
  const width = graphWidth(graph.laneCount, geometry);
  // Only what a person dragged is kept: the rest follows the density and the longest hash loaded.
  const [resized, setResized] = useState<Partial<ColumnWidths>>({});
  const colWidths: ColumnWidths = { ...columnDefaults(m, commits), ...resized };
  const [columnToggles, setColumnToggles] = useState({ time: true, hash: true, author: true });
  const [columnsMenu, setColumnsMenu] = useState(false);
  const showColumns = {
    time: widthMode === "full" ? columnToggles.time : widthMode === "medium",
    hash: !m.phone && columnToggles.hash,
    author: widthMode === "full" ? columnToggles.author : false,
  };

  if (loading && commits.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
        <ActivityIndicator color={c.muted} />
        <Text style={{ ...type.small, color: c.muted }}>加载提交历史…</Text>
      </View>
    );
  }

  if (commits.length === 0) {
    return (
      <View style={{ flex: 1, justifyContent: "center" }}>
        <EmptyState icon="History" title="没有符合条件的提交" detail="换个分支或日期，或者清除搜索和筛选" />
      </View>
    );
  }

  const knownHashes = new Set(commits.map((commit) => commit.hash));
  const columnItems: MenuItem[] = [
    { key: "time", label: "时间", checked: showColumns.time, disabled: widthMode !== "full", onPress: () => setColumnToggles((s) => ({ ...s, time: !s.time })) },
    { key: "hash", label: "哈希", checked: showColumns.hash, disabled: m.phone, onPress: () => setColumnToggles((s) => ({ ...s, hash: !s.hash })) },
    { key: "author", label: "作者", checked: showColumns.author, disabled: widthMode !== "full", onPress: () => setColumnToggles((s) => ({ ...s, author: !s.author })) },
    { key: "-", label: "", onPress: () => {} },
    ...DENSITIES.map((option) => ({
      key: `density-${option}`,
      label: `${DENSITY_LABELS[option]}密度`,
      checked: density === option,
      onPress: () => onDensityChange(option),
    })),
  ];

  return (
    <View style={{ flex: 1 }}>
      {/* Column headers with drag-to-resize handles + visibility menu; a phone has no columns to head. */}
      {m.phone ? null : (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 8,
            height: m.head,
            borderBottomWidth: 1,
            borderBottomColor: c.line,
            gap: 8,
          }}
        >
          <View style={{ width }} />
          {showColumns.time ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ ...type.label, color: c.muted, width: colWidths.time }}>时间</Text>
              <ColumnResizeHandle width={colWidths.time} onChange={(next) => setResized((s) => ({ ...s, time: Math.max(60, Math.min(160, next)) }))} />
            </View>
          ) : null}
          {showColumns.hash ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ ...type.label, color: c.muted, width: colWidths.hash }}>哈希</Text>
              <ColumnResizeHandle
                width={colWidths.hash}
                onChange={(next) => setResized((s) => ({ ...s, hash: Math.max(MIN_COL_W, Math.min(HASH_COL_MAX, next)) }))}
              />
            </View>
          ) : null}
          <Text style={{ ...type.label, color: c.muted, flex: 1 }} numberOfLines={1}>
            提交信息 / 分支
          </Text>
          {showColumns.author ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ ...type.label, color: c.muted, width: colWidths.author, textAlign: "right" }}>
                作者
              </Text>
              <ColumnResizeHandle width={colWidths.author} onChange={(next) => setResized((s) => ({ ...s, author: Math.max(MIN_COL_W, Math.min(200, next)) }))} />
            </View>
          ) : null}
          <View style={{ width: 24 }} />
          <HoverPressable
            accessibilityRole="button"
            accessibilityLabel="显示选项"
            aria-haspopup="dialog"
            onPress={() => setColumnsMenu(true)}
            style={({ hovered }) => ({
              width: 24,
              height: 24,
              borderRadius: radius.control,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: rowWash(c, hovered),
            })}
          >
            <Icon name="Settings2" size={14} color={c.muted} />
          </HoverPressable>
        </View>
      )}

      {commits.map((commit, index) => {
        const row = graph.rows[index];
        if (!row) return null;
        return (
          <CommitRow
            key={commit.hash}
            commit={commit}
            row={row}
            isLast={index === commits.length - 1}
            knownHashes={knownHashes}
            selected={commit.hash === selectedHash}
            width={width}
            showColumns={showColumns}
            colWidths={colWidths}
            authorLabels={authorLabels}
            actions={actions}
            onSelect={onSelect}
            geometry={geometry}
          />
        );
      })}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: m.phone ? 14 : 8, gap: 10 }}>
        <Text style={{ ...type.small, ...nums, color: c.muted }}>
          已加载 {commits.length} / {totalCount > 0 ? `约 ${totalCount}` : "?"} 条
        </Text>
        {hasMore ? (
          loadingMore ? (
            <ActivityIndicator size="small" color={c.muted} />
          ) : (
            <Button size="sm" tone="secondary" label="加载更多" onPress={onLoadMore} />
          )
        ) : null}
      </View>

      <ContextMenuModal open={columnsMenu} onOpenChange={setColumnsMenu} title="显示选项" icon="SlidersHorizontal" items={columnItems} />
    </View>
  );
}
