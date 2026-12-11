import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View, type ScrollView as RNScrollView } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { gitDiffRpc } from "../shared/contracts";
import { basename } from "./format";
import { STATUS_COLORS, statusText } from "./colors";
import { IconButton, Notice, alpha, mono, nums, radius, type, useKit } from "./kit";
import { Dialog, useMetrics } from "./parts";
import type { DiffResult } from "../shared/types";

/**
 * Inline unified-diff viewer shown in a dialog — Paseo has no diff editor API,
 * so the panel renders the patch itself (IDEA's diff minus the side-by-side).
 * The dialog hugs the patch: a two-line change gets two lines, not a window.
 */

type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "add"; text: string; newLine: number }
  | { kind: "del"; text: string; oldLine: number }
  | { kind: "context"; text: string; oldLine: number; newLine: number };

export function parseUnifiedDiff(text: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("@@")) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldLine = Number.parseInt(match[1] ?? "0", 10);
        newLine = Number.parseInt(match[2] ?? "0", 10);
      }
      lines.push({ kind: "hunk", text: raw });
      continue;
    }
    if (raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("\\ No newline")) {
      continue;
    }
    if (raw.startsWith("+")) {
      lines.push({ kind: "add", text: raw.slice(1), newLine: newLine++ });
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "del", text: raw.slice(1), oldLine: oldLine++ });
    } else {
      const body = raw.startsWith(" ") ? raw.slice(1) : raw;
      lines.push({ kind: "context", text: body, oldLine: oldLine++, newLine: newLine++ });
    }
  }
  return lines;
}

export interface DiffRequest {
  mode: "worktree" | "staged" | "head" | "commit" | "stash";
  ref: string;
  path: string;
}

export function DiffView({
  open,
  onOpenChange,
  repoPath,
  request,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repoPath: string | null;
  request: DiffRequest | null;
}) {
  const c = useKit();
  const m = useMetrics();
  const diffRpc = useRpc(gitDiffRpc);
  const [result, setResult] = useState<DiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const hScrollRef = useRef<RNScrollView>(null);
  const [scrollX, setScrollX] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const maxScrollX = Math.max(0, contentWidth - viewportWidth);
  const canScrollX = maxScrollX > 1;
  const scrollStep = Math.max(160, Math.round(viewportWidth * 0.7));

  const scrollDiffBy = (delta: number) => {
    const next = Math.max(0, Math.min(maxScrollX, scrollX + delta));
    hScrollRef.current?.scrollTo({ x: next, animated: true });
    setScrollX(next);
  };

  useEffect(() => {
    if (!open || !repoPath || !request) return;
    let cancelled = false;
    setLoading(true);
    setResult(null);
    setScrollX(0);
    setContentWidth(0);
    hScrollRef.current?.scrollTo({ x: 0, animated: false });
    diffRpc({ repoPath, mode: request.mode, ref: request.ref, path: request.path, maxLines: 2000 })
      .then((next) => {
        if (!cancelled) setResult(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setResult({ ok: false, error: err instanceof Error ? err.message : String(err), text: "", truncated: false, binary: false });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, request?.mode, request?.path, request?.ref, repoPath]);

  const lines = useMemo(() => (result?.ok ? parseUnifiedDiff(result.text) : []), [result]);
  const title = request ? basename(request.path) : "差异";

  const idle = !loading && result?.ok && !result.binary;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={`差异 · ${title}`} icon="FileDiff" footer={() => null}>
      {request ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }}>
          <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...type.small, ...mono, flex: 1, minWidth: 0, color: c.muted }}>
            {request.path}
          </Text>
          {canScrollX ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <Text style={{ ...type.small, color: c.muted }}>左右滑动</Text>
              <IconButton
                icon="ChevronLeft"
                label="向左滚动差异"
                size={20}
                iconSize={14}
                disabled={scrollX <= 1}
                onPress={() => scrollDiffBy(-scrollStep)}
              />
              <IconButton
                icon="ChevronRight"
                label="向右滚动差异"
                size={20}
                iconSize={14}
                disabled={scrollX >= maxScrollX - 1}
                onPress={() => scrollDiffBy(scrollStep)}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {loading ? (
        <View style={{ paddingVertical: 32, alignItems: "center", gap: 8 }}>
          <ActivityIndicator color={c.muted} />
          <Text style={{ ...type.small, color: c.muted }}>加载差异…</Text>
        </View>
      ) : null}
      {!loading && result && !result.ok ? <Notice tone="danger">{result.error ?? "无法读取差异"}</Notice> : null}
      {!loading && result?.ok && result.binary ? (
        <Text style={{ ...type.body, color: c.muted, paddingVertical: 16, textAlign: "center" }}>二进制文件，无法展示文本差异</Text>
      ) : null}
      {idle && lines.length === 0 ? (
        <Text style={{ ...type.body, color: c.muted, paddingVertical: 16, textAlign: "center" }}>没有文本差异（未跟踪文件需先暂存）</Text>
      ) : null}
      {idle && lines.length > 0 ? (
        <View
          style={{
            alignSelf: "stretch",
            borderRadius: radius.control,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.sunken,
            paddingVertical: 4,
            overflow: "hidden",
          }}
        >
          {/* The host's dialog is at most ~520px wide, so the diff fits the dialog instead of
              taking a window-derived width. Code lines keep their natural width and scroll
              horizontally; the arrows next to the path make that gesture discoverable. */}
          <ScrollView
            ref={hScrollRef}
            horizontal
            nestedScrollEnabled
            scrollEventThrottle={16}
            onScroll={(event) => setScrollX(event.nativeEvent.contentOffset.x)}
            onContentSizeChange={(width) => setContentWidth(width)}
            onLayout={(event) => setViewportWidth(event.nativeEvent.layout.width)}
            contentContainerStyle={{ minWidth: "100%", alignItems: "flex-start" }}
          >
            <View style={{ minWidth: "100%" }}>
              {lines.map((line, index) => (
                <DiffRow key={index} line={line} />
              ))}
            </View>
          </ScrollView>
          {result.truncated ? (
            <Text style={{ ...type.small, color: c.muted, paddingVertical: 8, textAlign: "center" }}>差异过长，已截断显示</Text>
          ) : null}
        </View>
      ) : null}
    </Dialog>
  );
}

function DiffRow({ line }: { line: DiffLine }) {
  const c = useKit();
  const m = useMetrics();
  const code = { ...mono, fontSize: m.mono, lineHeight: Math.round(m.mono * 1.45) } as const;
  if (line.kind === "hunk") {
    return (
      <Text
        numberOfLines={1}
        style={{
          ...code,
          alignSelf: "stretch",
          color: c.muted,
          backgroundColor: c.raised,
          paddingVertical: 2,
          paddingHorizontal: 8,
        }}
      >
        {line.text}
      </Text>
    );
  }
  const oldNo = line.kind === "add" ? "" : String(line.oldLine);
  const newNo = line.kind === "del" ? "" : String(line.newLine);
  // IDEA's colors for added and removed lines; heavier on a light theme where they are text.
  const added = statusText(STATUS_COLORS.added, c.text, c.light);
  const removed = statusText(STATUS_COLORS.conflict, c.text, c.light);
  const background =
    line.kind === "add" ? alpha(STATUS_COLORS.added, c.light ? 0.18 : 0.24) : line.kind === "del" ? alpha(STATUS_COLORS.conflict, c.light ? 0.14 : 0.22) : "transparent";
  const tint = line.kind === "add" ? added : line.kind === "del" ? removed : c.text;
  const number = { ...code, ...nums, width: Math.round(m.mono * 3.6) + 14, textAlign: "right" as const, color: c.muted };
  return (
    <View style={{ flexDirection: "row", alignSelf: "stretch", backgroundColor: background }}>
      <Text style={{ ...number, paddingRight: 6 }}>{oldNo}</Text>
      <Text style={{ ...number, paddingRight: 8 }}>{newNo}</Text>
      <Text style={{ ...code, width: 14, textAlign: "center", color: tint }}>
        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
      </Text>
      <Text numberOfLines={1} style={{ ...code, flexShrink: 0, color: tint, paddingRight: 8 }}>
        {line.text}
      </Text>
    </View>
  );
}
