import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, PanResponder, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import { REF_COLORS, laneColor, mixWithBackground } from "./colors";
import { formatRelativeTime, formatShortTime } from "./format";
import { committerDiffers, identityKey } from "./identity";
import { HoverPressable, MONO_FONT, type PanelTheme, useCopy, useTouchLayout } from "./parts";
import { dialogWidth } from "./filters";
import { ContextMenuModal, MenuButton, type MenuItem } from "./ContextMenu";
import {
  DESKTOP_GRAPH,
  PHONE_GRAPH,
  computeGraph,
  graphWidth,
  laneX,
  rowSegments,
  type GraphGeometry,
  type GraphRow,
} from "./graph";
import type { CommitSummary } from "../shared/types";

const MIN_COL_W = 40;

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
  theme,
  isHead,
  isMerge,
  geometry,
}: {
  row: GraphRow;
  theme: PanelTheme;
  isHead: boolean;
  isMerge: boolean;
  geometry: GraphGeometry;
}) {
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
            backgroundColor: theme.colors.surface0,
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
            borderColor: theme.colors.surface0,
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

function RefBadges({
  refs,
  theme,
  onPopoverChange,
  maxBranches = MAX_BRANCH_CHIPS,
  onShowAll,
}: {
  refs: string[];
  theme: PanelTheme;
  /** Notifies the owning row so it can raise its zIndex while the popover is open. */
  onPopoverChange?: (open: boolean) => void;
  /** Branch chips shown before the rest fold into "+N"; phones share their line with more. */
  maxBranches?: number;
  /** Lists every ref in a sheet. Set where there is no hover to open the popover with. */
  onShowAll?: () => void;
}) {
  const { isHead, branches, tags } = useMemo(() => buildRefBadges(refs), [refs]);
  const [hovered, setHovered] = useState(false);
  const touch = useTouchLayout();
  if (!isHead && branches.length === 0 && tags.length === 0) return null;
  const visibleBranches = branches.slice(0, maxBranches);
  const visibleTags = tags.slice(0, MAX_TAG_CHIPS);
  const overflowCount = branches.length - visibleBranches.length + (tags.length - visibleTags.length);
  return (
    <HoverPressable
      accessibilityRole={touch ? "button" : undefined}
      accessibilityLabel={`此提交的引用：${[...(isHead ? ["HEAD"] : []), ...branches.map((badge) => badge.label), ...tags].join("、")}`}
      onHoverIn={() => {
        setHovered(true);
        onPopoverChange?.(true);
      }}
      onHoverOut={() => {
        setHovered(false);
        onPopoverChange?.(false);
      }}
      onPress={touch ? onShowAll : undefined}
      style={() => ({
        position: "relative",
        flexDirection: "row",
        gap: 3,
        flexShrink: 1,
        minWidth: 0,
        alignItems: "center",
      })}
    >
      <View style={{ flexDirection: "row", gap: 3, flexShrink: 1, minWidth: 0, alignItems: "center", overflow: "hidden" }}>
        {isHead ? (
          <View
            style={{
              borderRadius: 4,
              backgroundColor: mixWithBackground(REF_COLORS.head, theme.colors.surface0, 0.78),
              paddingHorizontal: 4,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: REF_COLORS.head, fontSize: 9, fontFamily: MONO_FONT, fontWeight: "700" }}>HEAD</Text>
          </View>
        ) : null}
        {visibleBranches.map((chip) => (
          <View
            key={chip.label}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              borderRadius: 4,
              backgroundColor: mixWithBackground(
                chip.kind === "remote" ? REF_COLORS.remote : REF_COLORS.local,
                theme.colors.surface0,
                0.82,
              ),
              paddingHorizontal: 4,
              paddingVertical: 0.5,
              justifyContent: "center",
              maxWidth: 110,
            }}
          >
            {refDots(chip.kind, 5)}
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 9, fontFamily: MONO_FONT }}>
              {chip.label}
            </Text>
          </View>
        ))}
        {visibleTags.map((tag) => (
          <View
            key={tag}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              borderRadius: 4,
              backgroundColor: mixWithBackground(REF_COLORS.tag, theme.colors.surface0, 0.82),
              paddingHorizontal: 4,
              paddingVertical: 0.5,
              maxWidth: 110,
            }}
          >
            <Icon name="Tag" size={8} color={REF_COLORS.tag} />
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 9, fontFamily: MONO_FONT }}>
              {tag}
            </Text>
          </View>
        ))}
        {overflowCount > 0 ? (
          <View
            style={{
              borderRadius: 4,
              backgroundColor: theme.colors.surface2,
              paddingHorizontal: 4,
              paddingVertical: 0.5,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 9, fontFamily: MONO_FONT, fontWeight: "700" }}>
              +{overflowCount}
            </Text>
          </View>
        ) : null}
      </View>
      {hovered ? (
        <View
          style={{
            position: "absolute",
            left: -2,
            top: "100%",
            marginTop: 6,
            zIndex: 50,
            minWidth: 150,
            maxWidth: 340,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            paddingHorizontal: 9,
            paddingVertical: 6,
            gap: 5,
            elevation: 8,
            shadowColor: "#000000",
            shadowOpacity: 0.28,
            shadowRadius: 10,
            shadowOffset: { width: 0, height: 4 },
          }}
        >
          {isHead ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: REF_COLORS.head }} />
              <Text style={{ color: theme.colors.foreground, fontSize: 10.5, fontFamily: MONO_FONT, fontWeight: "700" }}>
                HEAD
              </Text>
            </View>
          ) : null}
          {branches.map((badge) => (
            <View key={badge.label} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>{refDots(badge.kind, 7)}</View>
              <Text style={{ color: theme.colors.foreground, fontSize: 10.5, fontFamily: MONO_FONT }}>{badge.label}</Text>
            </View>
          ))}
          {tags.map((tag) => (
            <View key={tag} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Tag" size={9} color={REF_COLORS.tag} />
              <Text style={{ color: theme.colors.foreground, fontSize: 10.5, fontFamily: MONO_FONT }}>{tag}</Text>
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
function RefSheet({
  theme,
  refs,
  open,
  onOpenChange,
}: {
  theme: PanelTheme;
  refs: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { isHead, branches, tags } = useMemo(() => buildRefBadges(refs), [refs]);
  const rows: { key: string; label: string; mark: React.ReactNode }[] = [
    ...(isHead ? [{ key: "HEAD", label: "HEAD", mark: <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: REF_COLORS.head }} /> }] : []),
    ...branches.map((badge) => ({ key: badge.label, label: badge.label, mark: refDots(badge.kind, 7) })),
    ...tags.map((tag) => ({ key: `tag:${tag}`, label: tag, mark: <Icon name="Tag" size={13} color={REF_COLORS.tag} /> })),
  ];
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="此提交的引用"
      icon={<Icon name="GitBranch" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 4, gap: 2, width: dialogWidth(320) }}>
          {rows.map((row) => (
            <View key={row.key} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, paddingVertical: 11 }}>
              <View style={{ width: 15, flexDirection: "row", justifyContent: "center" }}>{row.mark}</View>
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12.5, fontFamily: MONO_FONT, flex: 1 }}>
                {row.label}
              </Text>
            </View>
          ))}
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// column resize handle (mouse drag via PanResponder)
// ---------------------------------------------------------------------------

function ColumnResizeHandle({
  theme,
  width,
  onChange,
}: {
  theme: PanelTheme;
  width: number;
  min: number;
  onChange: (next: number) => void;
}) {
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
    <View
      {...pan.panHandlers}
      style={{
        width: 9,
        marginLeft: -5,
        height: 22,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        style={{
          width: 2,
          height: active ? 16 : 10,
          borderRadius: 1,
          backgroundColor: active ? theme.colors.accent : theme.colors.border,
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
  theme,
  width,
  showColumns,
  colWidths,
  authorLabels,
  actions,
  onSelect,
  phone,
  geometry,
}: {
  commit: CommitSummary;
  row: GraphRow;
  isLast: boolean;
  knownHashes: Set<string>;
  selected: boolean;
  theme: PanelTheme;
  width: number;
  showColumns: { time: boolean; hash: boolean; author: boolean };
  colWidths: ColumnWidths;
  /** Identity key → label over the whole loaded log (see collectAuthors). */
  authorLabels: ReadonlyMap<string, string>;
  actions: CommitActions;
  onSelect: (hash: string) => void;
  /** Two text lines per row instead of one row of columns. */
  phone: boolean;
  geometry: GraphGeometry;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [refsOpen, setRefsOpen] = useState(false);
  const copy = useCopy();
  const isMerge = commit.parents.length >= 2;
  const { isHead, branches, tags } = buildRefBadges(commit.refs);
  const menuItems: MenuItem[] = [
    { key: "copy", label: `复制哈希 ${commit.shortHash}`, icon: "Copy", onPress: () => void copy(commit.hash, `哈希 ${commit.shortHash}`) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "cherry", label: "Cherry-pick 到当前分支", icon: "GitCommitHorizontal", onPress: () => actions.onCherryPick(commit.hash) },
    { key: "checkout", label: "检出此提交（分离头指针）", icon: "LogIn", onPress: () => actions.onCheckoutCommit(commit.hash) },
    { key: "-", label: "", onPress: () => undefined },
    { key: "reset-soft", label: "重置到此处 · 保留改动（soft）", icon: "Undo2", onPress: () => actions.onReset(commit.hash, "soft") },
    { key: "reset-mixed", label: "重置到此处 · 保留工作区（mixed）", icon: "Undo2", onPress: () => actions.onReset(commit.hash, "mixed") },
    { key: "reset-hard", label: "重置到此处 · 丢弃改动（hard）", icon: "Trash2", danger: true, onPress: () => actions.onReset(commit.hash, "hard") },
    { key: "revert", label: "还原此提交（revert）", icon: "History", onPress: () => actions.onRevert(commit.hash) },
    { key: "-", label: "", onPress: () => undefined },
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
        gap: 6,
        paddingHorizontal: phone ? 6 : 4,
        backgroundColor: selected
          ? mixWithBackground(theme.colors.accent, theme.colors.surface0, 0.86)
          : pressed || hovered
            ? theme.colors.surface1
            : "transparent",
        borderLeftWidth: 2,
        borderLeftColor: selected ? theme.colors.accent : "transparent",
        zIndex: popoverOpen ? 30 : 0,
      })}
    >
      <View style={{ width }}>
        <GraphCell row={row} theme={theme} isHead={isHead} isMerge={isMerge} geometry={geometry} />
        {isLast ? <StubCell row={row} knownHashes={knownHashes} geometry={geometry} /> : null}
      </View>
      {phone ? (
        // Two lines give the message the whole remaining width; refs, hash,
        // author and time share the second.
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {commit.subject}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
            <RefBadges refs={commit.refs} theme={theme} onPopoverChange={setPopoverOpen} maxBranches={1} onShowAll={() => setRefsOpen(true)} />
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: MONO_FONT }}>
              {commit.shortHash}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10, flexShrink: 1, minWidth: 0 }}>
              {commit.authorName} · {formatRelativeTime(commit.authorDate)}
            </Text>
          </View>
        </View>
      ) : (
        <>
          {showColumns.time ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, width: colWidths.time, fontFamily: MONO_FONT }}>
              {formatShortTime(commit.authorDate)}
            </Text>
          ) : null}
          {showColumns.hash ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, width: colWidths.hash, fontFamily: MONO_FONT }}>
              {commit.shortHash}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flex: 1, minWidth: 0 }}>
            <RefBadges refs={commit.refs} theme={theme} onPopoverChange={setPopoverOpen} />
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11, flexShrink: 1 }}>
              {commit.subject}
            </Text>
          </View>
          {showColumns.author && committerDiffers(commit) ? (
            <View
              accessible
              accessibilityLabel={`提交者 ${identityKey(commit.committerName, commit.committerEmail)}`}
              style={{ width: 12, alignItems: "center" }}
            >
              <Icon name="RefreshCw" size={10} color={theme.colors.foregroundMuted} />
            </View>
          ) : null}
          {showColumns.author ? (
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 10, width: colWidths.author, textAlign: "right" }}
            >
              {authorLabels.get(identityKey(commit.authorName, commit.authorEmail)) ?? commit.authorName}
            </Text>
          ) : null}
        </>
      )}
      <MenuButton theme={theme} label={`提交 ${commit.shortHash} 的操作`} items={menuItems} size={phone ? 15 : 13} />
      {phone && (isHead || branches.length > 0 || tags.length > 0) ? (
        <RefSheet theme={theme} refs={commit.refs} open={refsOpen} onOpenChange={setRefsOpen} />
      ) : null}
    </HoverPressable>
  );
}

export function CommitList({
  theme,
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
  widthMode = "full",
  phone = false,
}: {
  theme: PanelTheme;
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
  /** Narrow panels drop the author (medium) and time (narrow) columns to keep
   *  the message readable; explicit column toggles only apply when full. */
  widthMode?: "full" | "medium" | "narrow";
  /** Phone width: rows of two lines and no column header, so the message keeps its width. */
  phone?: boolean;
}) {
  const graph = useMemo(() => computeGraph(commits), [commits]);
  const geometry = phone ? PHONE_GRAPH : DESKTOP_GRAPH;
  const width = graphWidth(graph.laneCount, geometry);
  const [colWidths, setColWidths] = useState<ColumnWidths>({ time: 82, hash: 54, author: 96 });
  const [columnToggles, setColumnToggles] = useState({ time: true, hash: true, author: true });
  const [columnsMenu, setColumnsMenu] = useState(false);
  const showColumns = {
    time: widthMode === "full" ? columnToggles.time : widthMode === "medium",
    hash: !phone && columnToggles.hash,
    author: widthMode === "full" ? columnToggles.author : false,
  };

  if (loading && commits.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
        <ActivityIndicator color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>加载提交历史…</Text>
      </View>
    );
  }

  if (commits.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <Icon name="History" size={20} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6 }}>
          没有符合条件的提交
        </Text>
      </View>
    );
  }

  const knownHashes = new Set(commits.map((commit) => commit.hash));
  const columnItems: MenuItem[] = [
    { key: "time", label: "时间", icon: "Clock", disabled: widthMode !== "full", onPress: () => setColumnToggles((s) => ({ ...s, time: !s.time })) },
    { key: "hash", label: "哈希", icon: "Hash", onPress: () => setColumnToggles((s) => ({ ...s, hash: !s.hash })) },
    { key: "author", label: "作者", icon: "User", disabled: widthMode !== "full", onPress: () => setColumnToggles((s) => ({ ...s, author: !s.author })) },
  ];

  return (
    <View style={{ flex: 1 }}>
      {/* Column headers with drag-to-resize handles + visibility menu; a phone has no columns to head. */}
      {phone ? null : (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 4,
            height: 24,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            gap: 6,
          }}
        >
          <View style={{ width }} />
          {showColumns.time ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 9, width: colWidths.time }}>时间</Text>
              <ColumnResizeHandle
                theme={theme}
                width={colWidths.time}
                min={60}
                onChange={(next) => setColWidths((s) => ({ ...s, time: Math.max(60, Math.min(160, next)) }))}
              />
            </View>
          ) : null}
          {showColumns.hash ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 9, width: colWidths.hash }}>哈希</Text>
              <ColumnResizeHandle
                theme={theme}
                width={colWidths.hash}
                min={MIN_COL_W}
                onChange={(next) => setColWidths((s) => ({ ...s, hash: Math.max(MIN_COL_W, Math.min(120, next)) }))}
              />
            </View>
          ) : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 9, flex: 1 }} numberOfLines={1}>
            提交信息 / 分支
          </Text>
          {showColumns.author ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 9, width: colWidths.author, textAlign: "right" }}>
                作者
              </Text>
              <ColumnResizeHandle
                theme={theme}
                width={colWidths.author}
                min={MIN_COL_W}
                onChange={(next) => setColWidths((s) => ({ ...s, author: Math.max(MIN_COL_W, Math.min(200, next)) }))}
              />
            </View>
          ) : null}
          <View style={{ width: 22 }} />
          <HoverPressable
            accessibilityRole="button"
            accessibilityLabel="列显示选项"
            onPress={() => setColumnsMenu(true)}
            style={({ hovered }) => ({
              width: 20,
              height: 20,
              borderRadius: 4,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: hovered ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Settings2" size={12} color={theme.colors.foregroundMuted} />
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
            theme={theme}
            width={width}
            showColumns={showColumns}
            colWidths={colWidths}
            authorLabels={authorLabels}
            actions={actions}
            onSelect={onSelect}
            phone={phone}
            geometry={geometry}
          />
        );
      })}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: phone ? 14 : 8, gap: 10 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
          已加载 {commits.length} / {totalCount > 0 ? `约 ${totalCount}` : "?"} 条
        </Text>
        {hasMore ? (
          loadingMore ? (
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          ) : (
            <HoverPressable
              accessibilityRole="button"
              onPress={onLoadMore}
              style={({ hovered }) => ({
                paddingHorizontal: 10,
                paddingVertical: phone ? 9 : 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: hovered ? theme.colors.surface1 : "transparent",
              })}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: phone ? 12 : 11 }}>加载更多</Text>
            </HoverPressable>
          )
        ) : null}
      </View>

      <ContextMenuModal
        theme={theme}
        open={columnsMenu}
        onOpenChange={setColumnsMenu}
        title="显示列"
        items={columnItems.map((item) => ({
          ...item,
          label: `${showColumns[item.key as keyof typeof showColumns] ? "✓ " : "　"}${item.label}`,
        }))}
      />
    </View>
  );
}
