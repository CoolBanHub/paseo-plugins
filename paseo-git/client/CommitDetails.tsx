import { useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, PanResponder, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { inkOn, statusColorOf } from "./colors";
import { DiffView, type DiffRequest } from "./DiffView";
import { formatFullTime, formatRelativeTime } from "./format";
import { buildDirTree, type TreeDir } from "./filetree";
import { committerDiffers } from "./identity";
import { Button, EmptyState, Icon, IconButton, Tag, mono, nums, radius, transition, type, useKit } from "./kit";
import { HoverPressable, StatText, rowFrame, rowWash, useCopy, useMetrics } from "./parts";
import type { CommitDetail, CommitFile } from "../shared/types";

function ScrollViewFlex({ children }: { children: ReactNode }) {
  return <ScrollView style={{ flex: 1 }}>{children}</ScrollView>;
}

export function CommitDetails({
  detail,
  loading,
  onClose,
  repoPath,
  heightPct = 42,
  panelHeight = 0,
  onHeightPct,
}: {
  detail: CommitDetail | null;
  loading: boolean;
  onClose: () => void;
  repoPath: string | null;
  /** Share of the panel height; drag the top edge to change it. */
  heightPct?: number;
  panelHeight?: number;
  onHeightPct?: (pct: number) => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const [diffRequest, setDiffRequest] = useState<DiffRequest | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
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
        <View {...pan.panHandlers} style={{ height: m.phone ? 14 : 9, justifyContent: "center", alignItems: "center" }}>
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
        <Text numberOfLines={1} style={{ ...type.body, fontWeight: "600", color: c.text, flex: 1 }}>
          {detail?.subject ?? (loading ? "加载提交详情…" : "提交详情")}
        </Text>
        {detail ? (
          <Button size="sm" tone="ghost" label={detail.shortHash} icon="Copy" accessibilityLabel="复制完整哈希" onPress={() => void copy(detail.hash, "完整哈希")} />
        ) : null}
        <IconButton icon="X" label="关闭详情" onPress={onClose} />
      </View>

      {loading && !detail ? (
        <View style={{ padding: 16, alignItems: "center" }}>
          <ActivityIndicator color={c.muted} />
        </View>
      ) : null}

      {detail ? (
        <DetailBody
          detail={detail}
          onOpenDiff={(path) => {
            setDiffRequest({ mode: "commit", ref: detail.hash, path });
            setDiffOpen(true);
          }}
        />
      ) : !loading ? (
        <EmptyState icon="FileText" title="提交详情" detail="点一个提交，看它的作者、时间和改了哪些文件" />
      ) : null}

      <DiffView open={diffOpen} onOpenChange={setDiffOpen} request={diffRequest} repoPath={repoPath} />
    </View>
  );
}

function DetailBody({
  detail,
  onOpenDiff,
}: {
  detail: CommitDetail;
  onOpenDiff: (path: string) => void;
}) {
  const c = useKit();
  const m = useMetrics();
  const copy = useCopy();
  const files = detail.files;
  const tree = useMemo(
    () => buildDirTree(files.map((file) => ({ path: file.path, value: file }))),
    [files],
  );
  const meta = { ...type.small, color: c.muted } as const;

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
      <Text numberOfLines={1} ellipsizeMode="middle" selectable style={{ ...mono, fontSize: m.mono, lineHeight: type.small.lineHeight, color: c.text, flexShrink: 1 }}>
        {file.path}
      </Text>
      {file.oldPath ? (
        // A rename: what the file was called, after its name.
        <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...meta, ...mono, flexShrink: 2 }}>
          原 {file.oldPath}
        </Text>
      ) : null}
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

  return (
    <ScrollViewFlex>
      <View style={{ padding: 10, gap: 10 }}>
        {/* Compact identity block: hash + parents on one line, author and
            dates on the next; saves three rows versus the label/value list. */}
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Tag label={detail.shortHash} mono />
            <Text selectable numberOfLines={1} style={{ ...meta, ...mono, flexShrink: 1 }}>
              {detail.hash}
            </Text>
            <IconButton
              icon="Copy"
              label="复制完整哈希"
              size={20}
              iconSize={13}
              onPress={() => void copy(detail.hash, "完整哈希")}
            />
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

        {detail.body.length > 0 ? (
          // The message's body, set into the card the way code is.
          <View style={{ backgroundColor: c.sunken, borderRadius: radius.card, padding: 10 }}>
            <Text style={{ ...type.body, color: c.text }}>{detail.body}</Text>
          </View>
        ) : null}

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
    </ScrollViewFlex>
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
