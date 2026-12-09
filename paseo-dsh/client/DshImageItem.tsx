import { useEffect, useMemo, useState } from "react";
import { Image, Text, View, type ImageStyle, type ViewStyle } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import {
  loadDshImageRpc,
  type DshImageItemData,
  type DshImageLoadResult,
  type DshImageRef,
} from "../shared/dsh-images";

type Loaded = { status: "ready"; dataUrl: string } | { status: "failed"; error: string };
type Load = (ref: DshImageRef) => Promise<DshImageLoadResult>;

/** An image never spans past this, nor grows beyond the size it was returned at. */
const MAX_WIDTH = 720;
const MAX_HEIGHT = 540;
/** The proportions reserved for an image whose header gave no size. */
const GUESSED_RATIO = 4 / 3;

/**
 * Data URLs by attachment, so a row that left the timeline and came back
 * shows its image at once instead of asking the daemon for it again.
 */
const loadedImages = new Map<string, Promise<Loaded>>();
const LOADED_KEEP = 64;

function loadImage(load: Load, ref: DshImageRef): Promise<Loaded> {
  const cached = loadedImages.get(ref.attachmentId);
  if (cached) return cached;
  const request = load(ref)
    .then((result): Loaded => {
      if (result.ok && result.dataUrl) return { status: "ready", dataUrl: result.dataUrl };
      throw new Error(result.error || "未知错误");
    })
    .catch((error: unknown): Loaded => {
      // A row that failed to load asks again the next time it is shown.
      loadedImages.delete(ref.attachmentId);
      return { status: "failed", error: error instanceof Error ? error.message : String(error) };
    });
  loadedImages.set(ref.attachmentId, request);
  const oldest = loadedImages.keys().next().value;
  if (loadedImages.size > LOADED_KEEP && oldest !== undefined) loadedImages.delete(oldest);
  return request;
}

function sameLoaded(left: Loaded, right: Loaded): boolean {
  if (left.status !== right.status) return false;
  return left.status === "ready" && right.status === "ready"
    ? left.dataUrl === right.dataUrl
    : left.status === "failed" && right.status === "failed" && left.error === right.error;
}

/** The box an image of this size takes in the row: its proportions, and how wide it may get. */
function imageBox(width: number, height: number): { ratio: number; maxWidth: number } {
  // A tall image is held to the height limit, and its width follows from its proportions,
  // so no room is left beside it.
  return { ratio: width / height, maxWidth: Math.min(width, MAX_WIDTH, (MAX_HEIGHT * width) / height) };
}

/** One image a dsh tool returned: the row asks the daemon for its bytes and shows them. */
export function DshImageItem({ item, theme }: PluginTimelineItemProps<DshImageItemData>) {
  const load = useRpc(loadDshImageRpc);
  const { attachmentId, path, width, height } = item.data.image;
  // The size the server read off the image's header reserves the row's box
  // before the bytes arrive. What the image reports of itself once loaded is
  // not used: the client's own image load event does not carry a size.
  const box = useMemo(
    () => width !== undefined && height !== undefined ? imageBox(width, height) : null,
    [width, height],
  );
  const [loaded, setLoaded] = useState<{ attachmentId: string; result: Loaded } | null>(null);

  useEffect(() => {
    let shown = true;
    void loadImage(load, { attachmentId, ...(path ? { path } : {}) }).then((result) => {
      if (!shown) return;
      // The timeline refetches its rows; one that shows the same image keeps what it holds.
      setLoaded((current) => current?.attachmentId === attachmentId && sameLoaded(current.result, result)
        ? current
        : { attachmentId, result });
    });
    return () => {
      shown = false;
    };
  }, [load, attachmentId, path]);

  const styles = useMemo(() => ({
    // ImageStyle also fits a View, so the placeholder reserves exactly the image's box.
    frame: {
      width: "100%",
      maxWidth: box?.maxWidth ?? MAX_WIDTH,
      aspectRatio: box?.ratio ?? GUESSED_RATIO,
      maxHeight: MAX_HEIGHT,
      borderRadius: 8,
    } as ImageStyle,
    placeholder: { backgroundColor: theme.colors.surface1 } as ViewStyle,
    failed: { color: theme.colors.foregroundMuted },
  }), [box, theme]);

  const result = loaded?.attachmentId === attachmentId ? loaded.result : null;
  if (result?.status === "failed") {
    return <Text style={styles.failed}>图片无法显示：{result.error}</Text>;
  }
  if (result?.status !== "ready") {
    return <View style={[styles.frame, styles.placeholder]} />;
  }
  return (
    <Image
      source={{ uri: result.dataUrl }}
      style={styles.frame}
      resizeMode="contain"
      accessibilityRole="image"
      accessibilityLabel={path ? `工具读取的图片 ${path}` : "工具返回的图片"}
    />
  );
}
