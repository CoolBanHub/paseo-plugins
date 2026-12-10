import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";

export type PanelTheme = PluginHostProps["theme"];

/**
 * Whether the panel is laid out for touch on a narrow screen, where controls
 * grow to finger size. GitPanel sets it from the measured panel width.
 */
export const TouchContext = createContext(false);

export function useTouchLayout(): boolean {
  return useContext(TouchContext);
}

/** Font size and vertical padding of a text input: roomier where fingers do the typing. */
export function useInputMetrics(): { fontSize: number; paddingVertical: number } {
  const touch = useTouchLayout();
  return touch ? { fontSize: 13, paddingVertical: 8 } : { fontSize: 11, paddingVertical: 5 };
}

/**
 * Copies text and reports the outcome. Every write action toasts, so a copy
 * that says nothing reads as a click that did nothing, and copyText rejects
 * whenever the clipboard is unavailable or denied.
 */
export function useCopy() {
  const toast = useToast();
  return useCallback(
    async (text: string, what: string) => {
      try {
        await copyText(text);
        toast.show(`已复制${what}`, { variant: "success" });
      } catch (err) {
        toast.error(`复制${what}失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [toast],
  );
}

export interface HoverState {
  hovered: boolean;
  pressed: boolean;
}

/**
 * Pressable plus a typed hover state. RN 0.81's style callback only declares
 * `pressed`; react-native-web also reports hover, so we track it explicitly
 * through onHoverIn/onHoverOut.
 */
export function HoverPressable({
  onPress,
  onHoverIn,
  onHoverOut,
  style,
  ...rest
}: {
  onPress?: () => void;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
  style?: (state: HoverState) => StyleProp<ViewStyle>;
} & Omit<React.ComponentProps<typeof Pressable>, "onPress" | "onHoverIn" | "onHoverOut" | "style">) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      {...rest}
      onPress={onPress}
      onHoverIn={(event) => {
        setHovered(true);
        onHoverIn?.();
      }}
      onHoverOut={(event) => {
        setHovered(false);
        onHoverOut?.();
      }}
      style={style === undefined ? undefined : ({ pressed }) => style({ hovered, pressed })}
    />
  );
}

export function IconButton({
  icon,
  label,
  theme,
  size = 15,
  disabled = false,
  active = false,
  onPress,
}: {
  icon: string;
  label: string;
  theme: PanelTheme;
  size?: number;
  disabled?: boolean;
  active?: boolean;
  onPress: () => void;
}) {
  const color = disabled ? theme.colors.foregroundMuted : theme.colors.foreground;
  const box = useTouchLayout() ? 34 : 26;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ hovered, pressed }) => ({
        width: box,
        height: box,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.45 : 1,
        backgroundColor: pressed
          ? theme.colors.surface2
          : hovered || active
            ? theme.colors.surface2
            : "transparent",
      })}
    >
      <Icon name={icon} size={size} color={color} />
    </HoverPressable>
  );
}

/** A selection box: empty, ticked, or half-filled when only some of a group is ticked. */
export function TriCheckbox({
  theme,
  state,
  onPress,
  label,
}: {
  theme: PanelTheme;
  state: "none" | "some" | "all";
  onPress: () => void;
  /** What the control says about itself; a group's select-all box needs no label. */
  label?: string;
}) {
  const touch = useTouchLayout();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label ?? (state === "all" ? "取消全选" : "全选")}
      onPress={onPress}
      hitSlop={touch ? 6 : 4}
      style={() => ({
        width: touch ? 18 : 13,
        height: touch ? 18 : 13,
        borderRadius: 3,
        borderWidth: 1,
        borderColor: state === "none" ? theme.colors.border : theme.colors.accent,
        backgroundColor: state === "all" ? theme.colors.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
      })}
    >
      {state === "all" ? <Icon name="Check" size={touch ? 12 : 9} color={theme.colors.accentForeground} /> : null}
      {state === "some" ? (
        <View style={{ width: touch ? 10 : 7, height: touch ? 10 : 7, borderRadius: 2, backgroundColor: theme.colors.accent }} />
      ) : null}
    </HoverPressable>
  );
}

export function Chip({
  label,
  color,
  background,
  theme,
  fontSize = 9,
  maxWidth,
  onPress,
}: {
  label: string;
  color: string;
  background?: string;
  theme: PanelTheme;
  fontSize?: number;
  maxWidth?: number;
  onPress?: () => void;
}) {
  // A chip that reacts to a tap gets a finger-sized box; plain badges stay compact.
  const roomy = useTouchLayout() && onPress !== undefined;
  const body = (
    <Text
      numberOfLines={1}
      style={{
        color,
        fontSize: roomy ? fontSize + 1 : fontSize,
        fontFamily: MONO_FONT,
        paddingHorizontal: roomy ? 7 : 4,
        paddingVertical: roomy ? 5 : 1,
      }}
    >
      {label}
    </Text>
  );
  const container = {
    borderRadius: 4,
    backgroundColor: background ?? "transparent",
    borderWidth: background ? 0 : 1,
    borderColor: color,
    maxWidth,
    flexShrink: 0,
  } as const;
  if (onPress) {
    return (
      <HoverPressable accessibilityRole="button" onPress={onPress} style={() => container}>
        {body}
      </HoverPressable>
    );
  }
  return <View style={container}>{body}</View>;
}

export function SectionHeader({
  title,
  count,
  theme,
  expanded,
  onToggle,
  leading,
}: {
  title: string;
  count?: number;
  theme: PanelTheme;
  expanded: boolean;
  onToggle: () => void;
  /** Control between the chevron and the title, e.g. the select-all box of a section. */
  leading?: ReactNode;
}) {
  const touch = useTouchLayout();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`${title}（${count ?? 0}）`}
      onPress={onToggle}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 2,
        paddingVertical: touch ? 8 : 4,
        paddingHorizontal: 6,
        backgroundColor: hovered ? theme.colors.surface1 : "transparent",
        borderRadius: 4,
      })}
    >
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={theme.colors.foregroundMuted} />
      {leading}
      <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>{title}</Text>
      {typeof count === "number" ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>{count}</Text>
      ) : null}
    </HoverPressable>
  );
}

export function MetaRow({
  label,
  theme,
  children,
}: {
  label: string;
  theme: PanelTheme;
  children: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 58, flexShrink: 0 }}>
        {label}
      </Text>
      <View style={{ flex: 1 }}>{children}</View>
    </View>
  );
}

// A single family string only matches one platform's lookup, so pick explicitly.
export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});

export function StatText({
  value,
  kind,
  theme,
}: {
  value: number;
  kind: "add" | "del";
  theme: PanelTheme;
}) {
  const touch = useTouchLayout();
  if (value <= 0) return null;
  return (
    <Text
      style={{
        fontSize: touch ? 11.5 : 10,
        fontFamily: MONO_FONT,
        color: kind === "add" ? theme.colors.statusSuccess : theme.colors.statusDanger,
      }}
    >
      {kind === "add" ? `+${value}` : `−${value}`}
    </Text>
  );
}
