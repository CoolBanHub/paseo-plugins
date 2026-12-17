import { useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, PanResponder, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { inkOn, statusColorOf } from "./colors";
import { DiffView, type DiffRequest } from "./DiffView";
import { basename, dirname, formatFullTime, formatRelativeTime } from "./format";
import { buildDirTree, type TreeDir } from "./filetree";
import { committerDiffers } from "./identity";
import { Button, DialogFooter, Icon, IconButton, Tag, mono, nums, radius, transition, type, useKit } from "./kit";
import { Dialog, HoverPressable, StatText, rowFrame, rowWash, useCopy, useMetrics } from "./parts";
import type { CommitDetail, CommitFile } from "../shared/types";

function ScrollViewFlex({ children }: { children: ReactNode }) {
  return <ScrollView style={{ flex: 1 }}>{children}</ScrollView>;
}

interface CommitDetailsProps {
  /** The commit picked in the log, if any: what is shown, and whether anything is. */
  hash: string | null;
  detail: CommitDetail | null;
  loading: boolean;
  onClose: () => void;
  repoPath: string | null;
  /** Share of the panel height, for the pane; drag its top edge to change it. */
  heightPct?: number;
  panelHeight?: number;
  onHeightPct?: (pct: number) => void;
}

/**
 * One commit in full: its message, who wrote it when, and the files it
 * changed, each opening its diff. A wider panel keeps it as the pane under the
 * log, as tall as its handle was dragged. Under a list a phone has no room for
 * a pane: there it is a sheet the host draws up from the bottom of the window,
 * which has the window's height for a message that runs long.
 */
export function CommitDetails({ hash, detail, loading, onClose, repoPath, heightPct = 42, panelHeight = 0, onHeightPct }: CommitDetailsProps) {
  const m = useMetrics();
  // What is shown is the commit picked. The details of the one before stay in the store while
  // this one loads, and are not passed off as these.
  const shown = detail && detail.hash === hash ? detail : null;
  // Nothing to show and nothing on its way (the read failed, which the log's toast says): then nothing opens.
  const open = hash !== null && (shown !== null || loading);
  // The diff of one of the commit's files, over the details. Kept here: it stays with the details
  // when the panel is resized from one layout into the other.
  const [diffRequest, setDiffRequest] = useState<DiffRequest | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const openDiff = (path: string) => {
    if (!shown) return;
    setDiffRequest({ mode: "commit", ref: shown.hash, path });
    setDiffOpen(true);
  };
  const diff = <DiffView open={diffOpen} onOpenChange={setDiffOpen} request={diffRequest} repoPath={repoPath} />;
  if (m.phone) {
    return (
      <>
        <CommitSheet open={open} detail={shown} onClose={onClose} onOpenDiff={openDiff} />
        {/* Over the details when open: rendered after it. */}
        {diff}
      </>
    );
  }
  return open ? (
    <CommitPane
      detail={shown}
      loading={loading}
      onClose={onClose}
      onOpenDiff={openDiff}
      heightPct={heightPct}
      panelHeight={panelHeight}
      onHeightPct={onHeightPct}
    >
      {diff}
    </CommitPane>
  ) : null;
}

/**
 * The details as a sheet. It takes the height the host gives a sheet (about three fifths of
 * the window, and all of it once dragged up), with the body scrolling: otherwise the row of
 * actions is the end of what scrolls, out of sight under a message or a file list that runs long.
 */
function CommitSheet({
  open,
  detail,
  onClose,
  onOpenDiff,
}: {
  open: boolean;
  /** The commit's details; null while they are on their way. */
  detail: CommitDetail | null;
  onClose: () => void;
  onOpenDiff: (path: string) => void;
}) {
  const c = useKit();
  const copy = useCopy();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="提交详情"
      icon="FileText"
      fill
      footer={(close) => (
        <DialogFooter
          // A finger's way to the hash: the icon beside it in the body is a mouse's, and is not drawn here.
          leading={detail ? <Button tone="ghost" label="复制哈希" icon="Copy" onPress={() => void copy(detail.hash, "完整哈希")} /> : null}
        >
          <Button tone="ghost" label="关闭" onPress={close} />
        </DialogFooter>
      )}
    >
      {detail ? (
        <DetailBody detail={detail} onOpenDiff={onOpenDiff} />
      ) : (
        <View style={{ paddingVertical: 16, alignItems: "center" }}>
          <ActivityIndicator color={c.muted} />
        </View>
      )}
    </Dialog>
  );
}

/** The details as the pane under the log. */
function CommitPane({
  detail,
  loading,
  onClose,
  onOpenDiff,
  heightPct,
  panelHeight,
  onHeightPct,
  children,
}: {
  /** The commit's details; null while they are on their way. */
  detail: CommitDetail | null;
  loading: boolean;
  onClose: () => void;
  onOpenDiff: (path: string) => void;
  heightPct: number;
  panelHeight: number;
  onHeightPct?: (pct: number) => void;
  /** What stands over the pane: the diff of one of the commit's files. */
  children: ReactNode;
}) {
  const c = useKit();
  const m = useMetrics();
  const copy = useCopy();

  // Drag handle on the top edge: dragging up grows the details pane.
  const pctRef = useRef(heightPct);
  pctRef.current = heightPct;
  const dragStartRef = useRef({ pct: heightPct, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [pan] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (_event, gesture) => {
        dragStartRef.current = { pct: pctRef.current, y: gesture.y0 };
        setDragging(true);
      },
      onPanResponderMove: (_event, gesture) => {
        if (!onHeightPct || panelHeight <= 0) return;
        // Moving up (negative dy) increases the pane share.
        const startPx = (dragStartRef.current.pct / 100) * panelHeight;
        const pct = ((startPx - (dragStartRef.current.y + gesture.dy)) / panelHeight) * 100;
        onHeightPct(Math.max(22, Math.min(72, pct)));
      },
      onPanResponderRelease: () => setDragging(false),
      onPanResponderTerminate: () => setDragging(false),
    }),
  );

  return (
    <>
      <View
        style={{
          height: `${heightPct}%`,
          minHeight: 130,
          borderTopWidth: 1,
          borderTopColor: c.line,
          backgroundColor: c.bg,
        }}
      >
        {onHeightPct ? (
          <View {...pan.panHandlers} style={{ height: 9, justifyContent: "center", alignItems: "center" }}>
            <View
              style={{
                width: 36,
                height: 3,
                borderRadius: 2,
                ...transition,
                backgroundColor: dragging ? c.accent : c.lineStrong,
              }}
            />
          </View>
        ) : null}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 6,
            paddingVertical: 6,
            borderBottomWidth: 1,
            borderBottomColor: c.line,
          }}
        >
          <Icon name="FileText" size={m.icon} color={c.muted} />
          {/* The whole subject, on as many lines as it takes up to three: a row of the log cuts it at one. */}
          <Text numberOfLines={3} style={{ ...type.body, fontWeight: "600", color: c.text, flex: 1 }}>
            {detail?.subject ?? (loading ? "加载提交详情…" : "提交详情")}
          </Text>
          {detail ? (
            <Button size="sm" tone="ghost" label={detail.shortHash} icon="Copy" accessibilityLabel="复制完整哈希" onPress={() => void copy(detail.hash, "完整哈希")} />
          ) : null}
          <IconButton icon="X" label="关闭详情" onPress={onClose} />
        </View>

        {detail ? (
          <ScrollViewFlex>
            <View style={{ padding: 10 }}>
              <DetailBody detail={detail} onOpenDiff={onOpenDiff} />
            </View>
          </ScrollViewFlex>
        ) : (
          <View style={{ padding: 16, alignItems: "center" }}>
            <ActivityIndicator color={c.muted} />
          </View>
        )}
      </View>
      {children}
    </>
  );
}

function DetailBody({ detail, onOpenDiff }: { detail: CommitDetail; onOpenDiff: (path: string) => void }) {
  const c = useKit();
  const m = useMetrics();
  const copy = useCopy();
  const files = detail.files;
  const tree = useMemo(
    () => buildDirTree(files.map((file) => ({ path: file.path, value: file }))),
    [files],
  );
  const meta = { ...type.small, color: c.muted } as const;
  const fileName = { ...mono, fontSize: m.phone ? m.text : m.mono, lineHeight: type.small.lineHeight, color: c.text } as const;
  /** Where the file sits, and for a rename what it was called; empty for a file at the repository root. */
  const where = (file: CommitFile) => {
    const dir = dirname(file.path);
    return [dir !== "." ? dir : "", file.oldPath ? `原 ${file.oldPath}` : ""].filter(Boolean).join(" · ");
  };

  const renderFile = (file: CommitFile, depth: number) => (
    <HoverPressable
      key={`${file.status}-${file.path}`}
      accessibilityRole="button"
      accessibilityLabel={`查看 ${file.path} 的差异`}
      onPress={() => onOpenDiff(file.path)}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginLeft: depth * (m.phone ? 14 : 12),
        ...rowFrame(m),
        backgroundColor: rowWash(c, hovered),
      })}
    >
      <StatusBadge status={file.status} />
      {m.phone ? (
        /* Two lines, as on the changes tab of a phone: the name keeps its width, the folder goes below. */
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={fileName}>
            {basename(file.path)}
          </Text>
          {where(file).length > 0 ? (
            <Text numberOfLines={1} style={{ ...type.label, fontWeight: "400", ...mono, color: c.muted }}>
              {where(file)}
            </Text>
          ) : null}
        </View>
      ) : (
        <>
          <Text numberOfLines={1} ellipsizeMode="middle" selectable style={{ ...fileName, flexShrink: 1 }}>
            {file.path}
          </Text>
          {file.oldPath ? (
            // A rename: what the file was called, after its name.
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...meta, ...mono, flexShrink: 2 }}>
              原 {file.oldPath}
            </Text>
          ) : null}
        </>
      )}
      {file.binary ? (
        <Text style={meta}>二进制</Text>
      ) : (
        <View style={{ flexDirection: "row", gap: 6 }}>
          <StatText value={file.additions ?? 0} kind="add" />
          <StatText value={file.deletions ?? 0} kind="del" />
        </View>
      )}
    </HoverPressable>
  );

  const renderDir = (dir: TreeDir<CommitFile>, depth: number): ReactNode => (
    <View key={dir.path}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 2,
          marginLeft: 8 + depth * (m.phone ? 14 : 12),
        }}
      >
        <Icon name="Folder" size={m.icon} color={c.muted} />
        <Text numberOfLines={1} style={{ ...mono, fontSize: m.meta, color: c.muted, flexShrink: 1 }}>
          {dir.name}
        </Text>
        <Text style={{ ...meta, ...nums }}>{dir.files.length + dir.dirs.length}</Text>
      </View>
      {dir.files.map((file) => renderFile(file.value, depth + 1))}
      {dir.dirs.map((child) => renderDir(child, depth + 1))}
    </View>
  );

  const message =
    m.phone || detail.body.length > 0 ? (
      // The message, set into the card the way code is. On a phone the subject leads it: the sheet's
      // title has the one line the list's row had.
      <View style={{ backgroundColor: c.sunken, borderRadius: radius.card, padding: 10, gap: m.phone && detail.body.length > 0 ? 8 : 0 }}>
        {m.phone ? (
          <Text selectable style={{ ...type.body, fontWeight: "600", color: c.text }}>
            {detail.subject}
          </Text>
        ) : null}
        {detail.body.length > 0 ? <Text style={{ ...type.body, color: c.text }}>{detail.body}</Text> : null}
      </View>
    ) : null;

  // Compact identity block: hash + parents on one line, author and dates on the next; saves three rows versus the label/value list.
  const identity = (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {/* On a phone the full hash has the line to itself: beside the short one it would be the one cut. */}
        {m.phone ? null : <Tag label={detail.shortHash} mono />}
        <Text selectable numberOfLines={m.phone ? undefined : 1} style={{ ...meta, ...mono, flexShrink: 1 }}>
          {detail.hash}
        </Text>
        {m.phone ? null : (
          <IconButton icon="Copy" label="复制完整哈希" size={20} iconSize={13} onPress={() => void copy(detail.hash, "完整哈希")} />
        )}
        <Text style={{ ...meta, ...mono }}>父 {detail.parents.length > 0 ? detail.parents.map((parent) => parent.slice(0, 8)).join(" ") : "（根提交）"}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text selectable numberOfLines={1} style={{ ...type.body, color: c.text, flexShrink: 1 }}>
          {detail.authorName}
          <Text style={meta}> &lt;{detail.authorEmail}&gt;</Text>
        </Text>
        <Text style={{ ...meta, ...mono }}>
          {formatFullTime(detail.authorDate)}（{formatRelativeTime(detail.authorDate)}）
        </Text>
        {detail.committerDate !== detail.authorDate ? (
          <Text style={{ ...meta, ...mono }}>提交于 {formatFullTime(detail.committerDate)}</Text>
        ) : null}
      </View>
      {committerDiffers(detail) ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Text selectable numberOfLines={1} style={{ ...type.body, color: c.text, flexShrink: 1 }}>
            提交者 {detail.committerName}
            <Text style={meta}> &lt;{detail.committerEmail}&gt;</Text>
          </Text>
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={{ gap: 10 }}>
      {/* A phone reads what was said first, then who said it; the pane's title is the subject already. */}
      {m.phone ? message : identity}
      {m.phone ? identity : message}

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ ...type.body, fontWeight: "600", color: c.text }}>改动文件 {files.length}</Text>
        <StatText value={detail.totalAdditions} kind="add" />
        <StatText value={detail.totalDeletions} kind="del" />
        <Text style={{ ...meta, marginLeft: "auto" }}>点击文件查看差异</Text>
      </View>

      <View style={{ gap: 2 }}>
        {tree.rootFiles.map((file) => renderFile(file.value, 0))}
        {tree.dirs.map((dir) => renderDir(dir, 0))}
      </View>
    </View>
  );
}

/**
 * The letter of a file's status on IDEA's color for it. The color follows the
 * status code (`statusColorOf`); the letter is the code's own unless the
 * caller knows a better one, e.g. `U` for a file git lists as untracked.
 */
export function StatusBadge({ status, letter }: { status: string; letter?: string }) {
  const c = useKit();
  const m = useMetrics();
  const color = statusColorOf(status);
  return (
    <View
      style={{
        width: m.box,
        height: m.box,
        borderRadius: radius.tag,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: color,
      }}
    >
      <Text style={{ ...type.label, lineHeight: m.box, color: inkOn(color) }}>{letter ?? status[0] ?? "M"}</Text>
    </View>
  );
}
