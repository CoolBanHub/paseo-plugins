// The panel's own small parts, drawn from the kit: the theme the host hands
// down, the sizes every view takes from one Metrics, and the few controls the
// kit has no exact counterpart for (a toolbar trigger, a tri-state box, a
// checkbox row). Buttons, tags, inputs, notices and dialogs come from the kit.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type View as ViewType, type ViewStyle } from "react-native";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Dialog as KitDialog, Hoverable, Icon, type Palette, useKit } from "./kit";
import { height, mono, nums, radius, space, transition, type } from "./kit";
import { metricsFor, type Metrics } from "./metrics";

export type PanelTheme = PluginHostProps["theme"];

/**
 * Whether the panel is laid out for touch on a narrow screen, where controls
 * grow to finger size. GitPanel sets it from the measured panel width.
 */
export const TouchContext = createContext(false);

export function useTouchLayout(): boolean {
  return useContext(TouchContext);
}

/** The sizes of the panel, as GitPanel computed them from its width and the density picked. */
export const MetricsContext = createContext<Metrics>(metricsFor({ phone: false, density: "standard" }));

export function useMetrics(): Metrics {
  return useContext(MetricsContext);
}

/**
 * What the panel's frame last provided. On a phone the host draws a dialog
 * as a sheet, in a tree of its own, which does not hang below the frame: the
 * panel's sizes in it would fall back to the desktop's. (The kit's colors
 * hold there by themselves: `useKit()` falls back to the palette of the
 * provider rendered last.) So a dialog provides the two contexts again
 * around what it holds; the frame says here on every render what they were.
 */
let frame: { metrics: Metrics; touch: boolean } | null = null;

/** Said by the panel's frame on every render; see `InPanel`. */
export function noteFrame(metrics: Metrics, touch: boolean): void {
  frame = { metrics, touch };
}

/** The panel's contexts again, around content the host draws outside the panel's tree. */
export function InPanel({ children }: { children: ReactNode }) {
  if (!frame) return <>{children}</>;
  return (
    <MetricsContext.Provider value={frame.metrics}>
      <TouchContext.Provider value={frame.touch}>{children}</TouchContext.Provider>
    </MetricsContext.Provider>
  );
}

/**
 * The kit's dialog, with what it holds — its row of actions too — kept in
 * the panel's contexts, wherever the host draws it.
 */
export function Dialog({ footer, children, ...rest }: ComponentProps<typeof KitDialog>) {
  return (
    <KitDialog {...rest} footer={(close) => <InPanel>{footer(close)}</InPanel>}>
      <InPanel>{children}</InPanel>
    </KitDialog>
  );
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
  onHoverIn?: ComponentProps<typeof Pressable>["onHoverIn"];
  onHoverOut?: ComponentProps<typeof Pressable>["onHoverOut"];
  style?: (state: HoverState) => StyleProp<ViewStyle>;
  /** State for assistive technology; the host reads these and not `accessibilityState`. */
  "aria-checked"?: boolean | "mixed";
  "aria-pressed"?: boolean;
  "aria-busy"?: boolean;
  "aria-expanded"?: boolean;
} & Omit<
  ComponentProps<typeof Pressable>,
  "onPress" | "onHoverIn" | "onHoverOut" | "style" | "aria-checked" | "aria-pressed" | "aria-busy" | "aria-expanded"
>) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      {...rest}
      onPress={onPress}
      onHoverIn={(event) => {
        setHovered(true);
        onHoverIn?.(event);
      }}
      onHoverOut={(event) => {
        setHovered(false);
        onHoverOut?.(event);
      }}
      style={style === undefined ? undefined : ({ pressed }) => style({ hovered, pressed })}
    />
  );
}

/** The look of a row that can be pressed: lit while hovered, with the panel's rounded corners. */
export function rowWash(c: Palette, hovered: boolean, pressed = false): string {
  return pressed ? c.press : hovered ? c.hover : "transparent";
}

/** Room around a row, and the corners a hover lights up. */
export function rowFrame(m: Metrics): ViewStyle {
  return { paddingVertical: m.padY, paddingHorizontal: space.sm, borderRadius: radius.control };
}

/**
 * A control of the panel's toolbars: a label between two icons, the height of
 * a kit control, that opens something — a filter, a branch, a repository.
 * Lit while its filter is in effect.
 */
export function ToolButton({
  label,
  icon,
  leading,
  after,
  trailing = "ChevronDown",
  active = false,
  mono: isMono = false,
  maxWidth,
  onPress,
  accessibilityLabel,
  ...rest
}: {
  label: string;
  icon?: string;
  /** Something drawn in place of the icon, e.g. an author's colored dot. */
  leading?: ReactNode;
  /** Something drawn after the label, e.g. how far a branch is ahead of its upstream. */
  after?: ReactNode;
  /** A Lucide icon after the label; none for a control that is its own end. */
  trailing?: string | null;
  active?: boolean;
  mono?: boolean;
  maxWidth?: number;
  onPress: () => void;
  accessibilityLabel?: string;
} & Omit<ComponentProps<typeof Pressable>, "onPress" | "style" | "children">) {
  const c = useKit();
  const ink = active ? c.accent : c.muted;
  return (
    <HoverPressable
      {...rest}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      onPress={onPress}
      style={({ hovered, pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: height.sm,
        paddingHorizontal: 8,
        minWidth: 0,
        maxWidth,
        borderRadius: radius.control,
        borderWidth: 1,
        ...transition,
        borderColor: active ? c.accent : hovered || pressed ? c.lineStrong : c.line,
        backgroundColor: active ? c.selectedWash : pressed ? c.press : hovered ? c.hover : c.surface,
      })}
    >
      {leading ?? (icon ? <Icon name={icon} size={14} color={ink} /> : null)}
      <Text
        numberOfLines={1}
        style={{ ...(isMono ? { ...type.small, fontFamily: mono.fontFamily } : type.small), color: active ? c.text : c.muted, flexShrink: 1 }}
      >
        {label}
      </Text>
      {after}
      {trailing ? <Icon name={trailing} size={14} color={c.muted} /> : null}
    </HoverPressable>
  );
}

/**
 * How far a branch is ahead of or behind its upstream: an arrow and the
 * count, in the color of the direction — green for commits to push, the
 * accent for commits to pull.
 */
export function Drift({ icon, count, color }: { icon: string; count: number; color: string }) {
  return (
    <View accessible accessibilityLabel={`${icon === "ArrowUp" ? "领先" : "落后"} ${count}`} style={{ flexDirection: "row", alignItems: "center", gap: 1, flexShrink: 0 }}>
      <Icon name={icon} size={12} color={color} />
      <Text style={{ ...type.label, fontWeight: "500", ...nums, color }}>{count}</Text>
    </View>
  );
}

const TIP_DELAY_MS = 350;

/**
 * What `keyboardFocusWithin` reads of the wrapper and of what holds the focus.
 * The host draws both as DOM elements; the plugin is typed without the DOM
 * library.
 */
interface DomElement {
  contains(other: DomElement | null): boolean;
  matches(selector: string): boolean;
}
declare const document: { activeElement: DomElement | null };

/**
 * Whether the keyboard, and not a mouse press, brought the focus to the
 * control inside `node`; false when nothing there has it. A press gives a
 * control the focus too, and that focus outstays the pointer: a tip held up by
 * it would never come down. The host draws a control with
 * `accessibilityRole="button"` as a real `<button>`, which the browser marks
 * `:focus-visible` for the keyboard alone (measured on Paseo 0.22.1).
 */
function keyboardFocusWithin(node: DomElement | null): boolean {
  const active = document.activeElement;
  return node !== null && active !== null && node.contains(active) && active.matches(":focus-visible");
}

/**
 * The name of an icon-only control, shown under it after a moment of hover
 * and while the keyboard focus is on it: what a screen reader reads is what
 * the eye gets too. A phone has no hover and no focus ring, so there it shows
 * nothing.
 *
 * The focus a mouse press gives does not count (see `keyboardFocusWithin`):
 * the tip goes when the pointer does, whether or not the control still holds
 * the focus.
 */
export function Tip({ label, children }: { label: string; children: ReactNode }) {
  const c = useKit();
  const m = useMetrics();
  const [shown, setShown] = useState(false);
  const [focused, setFocused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrap = useRef<ViewType | null>(null);
  // The document is asked, not the event trusted: by the time a focus event is handed on, the focus is already where it went.
  const readFocus = () => setFocused(keyboardFocusWithin(wrap.current as unknown as DomElement | null));
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  // A blur can go missing: a control that disables itself when pressed — each action button of the branch pane does —
  // loses the focus while React writes `disabled`, in the middle of its own commit, and React does not hand that
  // `focusout` on (measured on Paseo 0.22.1). So the document is asked again after every commit; the one that takes
  // the focus has re-rendered this wrapper, since the control's `disabled` came through it.
  useEffect(() => {
    if (focused) readFocus();
  });
  if (m.phone) return <>{children}</>;
  return (
    <View
      ref={wrap}
      style={{ position: "relative" }}
      onPointerEnter={() => {
        timer.current = setTimeout(() => setShown(true), TIP_DELAY_MS);
      }}
      onPointerLeave={() => {
        if (timer.current) clearTimeout(timer.current);
        setShown(false);
      }}
      // The focus events bubble from the control inside.
      onFocus={readFocus}
      onBlur={readFocus}
    >
      {children}
      {shown || focused ? (
        <View
          pointerEvents="none"
          accessible
          accessibilityLabel={label}
          style={{
            position: "absolute",
            top: "100%",
            left: 0,
            marginTop: 4,
            zIndex: 60,
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: radius.control,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.surface,
            // The one place the panel draws a shadow: a layer above the panel.
            shadowColor: c.text,
            shadowOpacity: 0.18,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 3 },
            elevation: 8,
          }}
        >
          <Text numberOfLines={1} style={{ ...type.label, fontWeight: "500", color: c.text }}>{label}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** The part of a key event this file reads. */
type Key = { key: string; preventDefault(): void };

/**
 * Space for a pressable of a role other than "button": the host's pressable
 * answers Enter for every role and leaves Space to the browser, which presses
 * no plain view. The kit's pressable carries this for its checkbox row; the
 * tri-state box is drawn here because it also says "mixed".
 */
function useSpaceKey(onPress: () => void) {
  const held = useRef(false);
  return {
    onKeyDown: (event: Key) => {
      // Held down, the key repeats: that is still the one press.
      if (event.key !== " " || held.current) return;
      event.preventDefault();
      held.current = true;
    },
    onKeyUp: (event: Key) => {
      if (event.key !== " " || !held.current) return;
      held.current = false;
      onPress();
    },
    onBlur: () => {
      held.current = false;
    },
  };
}

/** A selection box: empty, ticked, or half-filled when only some of a group is ticked. */
export function TriCheckbox({
  state,
  onPress,
  label,
}: {
  state: "none" | "some" | "all";
  onPress: () => void;
  /** What the control says about itself; a group's select-all box needs no label. */
  label?: string;
}) {
  const c = useKit();
  const m = useMetrics();
  const side = m.box;
  const space = useSpaceKey(onPress);
  return (
    <HoverPressable
      {...space}
      accessibilityRole="checkbox"
      accessibilityLabel={label ?? (state === "all" ? "取消全选" : "全选")}
      aria-checked={state === "some" ? "mixed" : state === "all"}
      onPress={onPress}
      hitSlop={m.phone ? 8 : 6}
      style={() => ({
        width: side,
        height: side,
        borderRadius: radius.tag,
        borderWidth: 1,
        ...transition,
        borderColor: state === "none" ? c.lineStrong : c.brand,
        backgroundColor: state === "all" ? c.brand : "transparent",
        alignItems: "center",
        justifyContent: "center",
      })}
    >
      {state === "all" ? <Icon name="Check" size={12} color={c.brandText} /> : null}
      {state === "some" ? (
        <View style={{ width: Math.round(side / 2), height: Math.round(side / 2), borderRadius: 2, backgroundColor: c.brand }} />
      ) : null}
    </HoverPressable>
  );
}

/**
 * A checkbox with a label and a line of help under it; the whole row is the
 * target. `danger` draws the box in red, for a tick that makes an operation
 * reach further than it otherwise would.
 */
export function CheckRow({
  label,
  hint,
  checked,
  onChange,
  danger = false,
}: {
  label: string;
  /** A muted line under the label, saying what the toggle means. */
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  danger?: boolean;
}) {
  const c = useKit();
  const fill = danger ? c.danger : c.brand;
  return (
    // The kit's pressable: for a role other than "button" the host leaves Space to the browser, which presses no plain view.
    <Hoverable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      aria-checked={checked}
      onPress={() => onChange(!checked)}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        alignSelf: "stretch",
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: radius.control,
        ...transition,
        backgroundColor: hovered ? c.hover : "transparent",
      })}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: radius.tag,
          borderWidth: 1,
          ...transition,
          borderColor: checked ? fill : c.lineStrong,
          backgroundColor: checked ? fill : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <Icon name="Check" size={12} color={c.brandText} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ ...type.body, color: c.text }}>{label}</Text>
        {hint ? <Text style={{ ...type.small, color: c.muted }}>{hint}</Text> : null}
      </View>
    </Hoverable>
  );
}

/** The title of a group of rows, folded and unfolded by it, with a count and room for a control before the title. */
export function SectionHeader({
  title,
  count,
  expanded,
  onToggle,
  leading,
}: {
  title: string;
  count?: number;
  expanded: boolean;
  onToggle: () => void;
  /** Control between the chevron and the title, e.g. the select-all box of a section. */
  leading?: ReactNode;
}) {
  const c = useKit();
  const m = useMetrics();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={`${title}（${count ?? 0}）`}
      aria-expanded={expanded}
      onPress={onToggle}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: height.sm,
        paddingHorizontal: 8,
        backgroundColor: rowWash(c, hovered),
        borderRadius: radius.control,
      })}
    >
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={m.icon} color={c.muted} />
      {leading}
      <Text style={{ ...type.label, color: c.text, flexShrink: 1 }}>{title}</Text>
      {typeof count === "number" ? <Text style={{ ...type.label, ...nums, fontWeight: "400", color: c.muted }}>{count}</Text> : null}
    </HoverPressable>
  );
}

/** Lines added or removed, in the colors IDEA gives them. */
export function StatText({ value, kind }: { value: number; kind: "add" | "del" }) {
  const c = useKit();
  const m = useMetrics();
  if (value <= 0) return null;
  return (
    <Text
      style={{
        ...mono,
        fontSize: m.meta,
        lineHeight: type.small.lineHeight,
        color: kind === "add" ? c.successText : c.dangerText,
      }}
    >
      {kind === "add" ? `+${value}` : `−${value}`}
    </Text>
  );
}
