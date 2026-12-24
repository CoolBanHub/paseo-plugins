// Shared UI kit for the plugins in this repository, after ui-kit/README.md.
// Pages take buttons, tags, inputs and notices from here instead of drawing
// their own, so the same thing looks the same in every plugin.
//
// The canonical copy lives in ui-kit/ at the repository root and is copied
// into each plugin's client/kit/ by scripts/sync-ui-kit.mjs. Edit it there.
//
// Two things about the host's react-native-web are easy to get wrong. A
// Pressable sets its own tabIndex, 0 unless the prop says otherwise, so
// `focusable={false}` does not take: a wrapper that has to stay out of the Tab
// order says `tabIndex={-1}`. And it passes state on to assistive technology
// from the `aria-*` props only; `accessibilityState` never reaches the DOM.
import {
  Children,
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Switch as NativeSwitch,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { Icon, Modal, ScrollView as HostScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  FALLBACK_COLORS,
  alpha,
  makePalette,
  mix,
  paletteKey,
  type Palette,
  type ThemeColors,
} from "./palette";
import { height, nums, radius, space, transition, type } from "./tokens";

export { alpha, mix } from "./palette";
export { height, nums, radius, space, transition, type } from "./tokens";
export type { Palette } from "./palette";
/** The host's Lucide icon, for the one a page draws itself; the kit's parts draw their own. */
export { Icon } from "@getpaseo/plugin/client/ui";

// A single family string only matches one platform's lookup, so pick explicitly.
export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});
/** Hashes, ids and endpoints, with digits that line up. */
export const mono = { fontFamily: MONO_FONT, ...nums } as const;

const FALLBACK_PALETTE: Palette = makePalette(FALLBACK_COLORS);
const KitContext = createContext<Palette>(FALLBACK_PALETTE);

// The palette of the KitProvider rendered last in this bundle. On a phone the host draws a dialog
// as a sheet, in a React tree of its own: what the sheet holds hangs below no provider, and without
// this it would be drawn in the fallback's light colors on a dark host.
let lastPalette: Palette | null = null;

/**
 * Makes the palette available below it. Wrap a screen once with the theme the
 * host passed in; every kit component then reads it with useKit().
 */
export function KitProvider({ theme, children }: { theme: { colors: ThemeColors }; children: ReactNode }) {
  // The host hands each render a fresh theme object. Key on its colors so the
  // palette keeps its identity, and memoized children stay memoized, until a
  // color really changes.
  const key = paletteKey(theme.colors);
  const palette = useMemo(() => makePalette(theme.colors), [key]);
  lastPalette = palette;
  return <KitContext.Provider value={palette}>{children}</KitContext.Provider>;
}

/**
 * The palette of the nearest KitProvider. Where there is none — in a sheet the
 * host draws on a phone — that of the provider rendered last in this bundle,
 * so what the sheet holds keeps the theme.
 */
export function useKit(): Palette {
  const palette = useContext(KitContext);
  return palette === FALLBACK_PALETTE && lastPalette ? lastPalette : palette;
}

/** Colors that go with a tone, for anything that shows a status. */
export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

function toneColors(c: Palette, tone: Tone): { fill: string; text: string } | null {
  switch (tone) {
    case "accent":
      // The accent is tuned for fills. On its own tint it passes as text, except in a dark
      // theme, where it is lightened once more to clear 4.5:1 there.
      return { fill: c.brand, text: c.light ? c.accent : mix(c.accent, "#ffffff", 0.1) };
    case "success":
      return { fill: c.success, text: c.successText };
    case "warning":
      return { fill: c.warning, text: c.warningText };
    case "danger":
      return { fill: c.danger, text: c.dangerText };
    default:
      return null;
  }
}

/**
 * Hover and press state for anything pressable: React Native's style callback
 * only reports `pressed`, so hover is tracked here.
 */
function usePressState() {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const pressIn = () => setPressed(true);
  const pressOut = () => setPressed(false);
  return {
    hovered,
    pressed,
    pressIn,
    pressOut,
    handlers: {
      onHoverIn: () => setHovered(true),
      onHoverOut: () => {
        setHovered(false);
        setPressed(false);
      },
      onPressIn: pressIn,
      onPressOut: pressOut,
    },
  };
}

/** The part of a key event this file reads. */
type Key = { key: string; preventDefault(): void };

/**
 * Space, for a pressable the host draws as a plain view: every role but
 * "button". The host's pressable answers Enter for every role and leaves
 * Space to the browser, and the browser presses only a real `<button>` —
 * which is what `accessibilityRole="button"` comes out as. A checkbox row
 * drawn as a view would otherwise miss the one key a checkbox is used with.
 * The handlers given here do not replace the host's own: it calls both, so
 * Enter still reaches it (measured on Paseo 0.21.1).
 */
function useSpaceKey(
  role: string | undefined,
  disabled: boolean,
  pressIn: () => void,
  pressOut: () => void,
  onPress: () => void,
) {
  const held = useRef(false);
  if (role === "button") return {};
  return {
    onKeyDown: (event: Key) => {
      // Held down, the key repeats: that is still the one press.
      if (event.key !== " " || held.current || disabled) return;
      event.preventDefault();
      held.current = true;
      pressIn();
    },
    onKeyUp: (event: Key) => {
      if (event.key !== " " || !held.current) return;
      held.current = false;
      pressOut();
      onPress();
    },
    onBlur: () => {
      held.current = false;
      pressOut();
    },
  };
}

/**
 * A pressable that reports its hover and press state to `style`, for rows and
 * cards that draw their own feedback from the palette's washes. Both read
 * false while disabled, so a control that turns off under the pointer does
 * not stay lit.
 */
export function Hoverable({
  accessibilityRole = "button",
  accessibilityLabel,
  disabled = false,
  onPress,
  style,
  children,
  ...aria
}: {
  accessibilityRole?: ComponentProps<typeof Pressable>["accessibilityRole"];
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress: () => void;
  style: (state: { hovered: boolean; pressed: boolean }) => StyleProp<ViewStyle>;
  children: ReactNode;
  /** State for assistive technology, e.g. `'aria-checked'` on a checkbox row. */
  "aria-checked"?: boolean;
  "aria-pressed"?: boolean;
  "aria-busy"?: boolean;
  /** For a row that folds a section, whether the section is open. */
  "aria-expanded"?: boolean;
}) {
  const { hovered, pressed, pressIn, pressOut, handlers } = usePressState();
  const space = useSpaceKey(accessibilityRole, disabled, pressIn, pressOut, onPress);
  return (
    <Pressable
      {...aria}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      {...handlers}
      {...space}
      style={style({ hovered: hovered && !disabled, pressed: pressed && !disabled })}
    >
      {children}
    </Pressable>
  );
}

/** The tinted square that leads a title or stands for a thing without a picture. */
export function IconTile({ name, color, size = 36 }: { name: string; color: string; size?: number }) {
  const c = useKit();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        backgroundColor: alpha(color, c.light ? 0.12 : 0.16),
      }}
    >
      <Icon name={name} size={Math.round(size * 0.5)} color={color} />
    </View>
  );
}

/**
 * react-native-web draws the browser's focus outline around an input unless
 * told otherwise. It reads "none", React Native's types do not list it.
 */
const noOutline = { outlineStyle: "none" } as object;

const inputBase = (c: Palette, focused: boolean, roomy: boolean): TextStyle => ({
  height: roomy ? undefined : height.md,
  borderWidth: 1,
  borderColor: focused ? c.accent : c.line,
  borderRadius: radius.control,
  paddingHorizontal: 10,
  paddingVertical: roomy ? 8 : 5,
  backgroundColor: c.bg,
  color: c.text,
  ...type.body,
  ...noOutline,
  ...transition,
});

/**
 * The layout slot of a control that hugs its content. In a column the host
 * stretches children to full width, so the control itself keeps
 * `alignSelf: "flex-start"`; in a row that same value would pin it to the
 * top. This outer view is what the parent lays out instead, so a row can line
 * the control up with taller neighbours and a column still gets no stretching.
 */
function Hug({ children }: { children: ReactNode }) {
  return <View>{children}</View>;
}

export type ButtonTone = "primary" | "secondary" | "ghost" | "danger";

/**
 * One look per tone for every button in every plugin. A group of buttons has
 * at most one `primary`; actions that undo or destroy take `danger`.
 */
export function Button({
  label,
  icon,
  onPress,
  disabled = false,
  busy = false,
  tone = "secondary",
  size = "md",
  accessibilityLabel,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  disabled?: boolean;
  /** Shows a spinner in place of the icon and blocks presses. */
  busy?: boolean;
  tone?: ButtonTone;
  size?: "sm" | "md";
  accessibilityLabel?: string;
}) {
  const c = useKit();
  const { hovered, pressed, handlers } = usePressState();
  const off = disabled || busy;
  const active = hovered && !off;
  const pressedNow = pressed && !off;
  const wash = (color: string, amount: number) => (pressedNow ? alpha(color, amount + 0.06) : alpha(color, amount));
  const looks: Record<ButtonTone, { backgroundColor: string; borderColor: string; color: string }> = {
    primary: {
      backgroundColor: active || pressedNow ? mix(c.brand, c.light ? "#000000" : "#ffffff", pressedNow ? 0.18 : 0.1) : c.brand,
      borderColor: "transparent",
      color: c.brandText,
    },
    secondary: {
      backgroundColor: pressedNow ? c.press : active ? c.hover : c.surface,
      borderColor: active || pressedNow ? c.lineStrong : c.line,
      color: c.text,
    },
    ghost: {
      backgroundColor: pressedNow || active ? c.hover : "transparent",
      borderColor: "transparent",
      color: active || pressedNow ? c.text : c.muted,
    },
    danger: {
      backgroundColor: pressedNow || active ? wash(c.danger, 0.08) : "transparent",
      borderColor: pressedNow || active ? c.danger : alpha(c.danger, 0.45),
      color: c.dangerText,
    },
  };
  const look = looks[tone];
  return (
    <Hug>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        aria-busy={busy || undefined}
        disabled={off}
        onPress={onPress}
        {...handlers}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          height: size === "sm" ? height.sm : height.md,
          minWidth: size === "sm" ? height.sm : height.md,
          alignSelf: "flex-start",
          paddingHorizontal: size === "sm" ? 8 : 12,
          borderRadius: radius.control,
          borderWidth: 1,
          opacity: off ? 0.55 : 1,
          ...transition,
          ...look,
        }}
      >
        {busy ? (
          <ActivityIndicator size="small" color={look.color} />
        ) : icon ? (
          <Icon name={icon} size={14} color={look.color} />
        ) : null}
        <Text numberOfLines={1} style={{ ...type.small, fontWeight: "600", color: look.color }}>
          {label}
        </Text>
      </Pressable>
    </Hug>
  );
}

/** A button that only holds an icon. `label` is what screen readers announce. */
export function IconButton({
  icon,
  label,
  onPress,
  disabled = false,
  size = height.sm,
  iconSize = 15,
  active = false,
  danger = false,
}: {
  icon: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  size?: number;
  iconSize?: number;
  /** Keeps the hover look while set, for a control that opens something shown. */
  active?: boolean;
  /** Red on hover, for a control that removes something. */
  danger?: boolean;
}) {
  const c = useKit();
  const { hovered, handlers } = usePressState();
  const lit = (hovered || active) && !disabled;
  return (
    <Hug>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={disabled}
        onPress={onPress}
        {...handlers}
        style={{
          width: size,
          height: size,
          borderRadius: radius.control,
          alignItems: "center",
          justifyContent: "center",
          alignSelf: "flex-start",
          flexShrink: 0,
          opacity: disabled ? 0.55 : 1,
          ...transition,
          backgroundColor: lit ? c.hover : "transparent",
        }}
      >
        <Icon
          name={icon}
          size={iconSize}
          color={danger && lit ? c.dangerText : lit ? c.text : c.muted}
        />
      </Pressable>
    </Hug>
  );
}

const ARM_MS = 4_000;

/**
 * The one way to confirm a destructive or hard-to-undo action. The first
 * press turns the button red and swaps in its consequence; a second press
 * within four seconds runs it, and after that it stands down on its own.
 */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  icon,
  disabled = false,
  busy = false,
  size = "md",
}: {
  label: string;
  /** What the button says once armed: the consequence, e.g. 「确认删除」. */
  confirmLabel: string;
  onConfirm: () => void;
  icon?: string;
  disabled?: boolean;
  busy?: boolean;
  size?: "sm" | "md";
}) {
  const c = useKit();
  const [armed, setArmed] = useState(false);
  const { hovered, handlers } = usePressState();
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  const off = disabled || busy;
  const lit = (armed || hovered) && !off;
  return (
    <Hug>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={armed ? confirmLabel : label}
        aria-busy={busy || undefined}
        disabled={off}
        onPress={() => {
          if (armed) {
            setArmed(false);
            onConfirm();
          } else {
            setArmed(true);
          }
        }}
        {...handlers}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          height: size === "sm" ? height.sm : height.md,
          paddingHorizontal: size === "sm" ? 8 : 12,
          borderRadius: radius.control,
          borderWidth: 1,
          alignSelf: "flex-start",
          opacity: off ? 0.55 : 1,
          ...transition,
          backgroundColor: lit ? alpha(c.danger, 0.1) : "transparent",
          borderColor: lit ? c.danger : alpha(c.danger, 0.45),
        }}
      >
        {busy ? (
          <ActivityIndicator size="small" color={c.dangerText} />
        ) : (
          <Icon name={armed ? "TriangleAlert" : icon ?? "Trash2"} size={14} color={c.dangerText} />
        )}
        <Text numberOfLines={1} style={{ ...type.small, fontWeight: "600", color: c.dangerText }}>
          {armed ? confirmLabel : label}
        </Text>
      </Pressable>
    </Hug>
  );
}

/** A small soft-tinted tag. Color says the state; nothing else on the row is colored. */
export function Tag({
  label,
  tone = "neutral",
  color,
  icon,
  mono: isMono,
}: {
  label: string;
  tone?: Tone;
  /** A palette hue (c.blue, c.purple…) instead of a status tone. */
  color?: string;
  icon?: string;
  /** For ids and other text that belongs in the monospace font. */
  mono?: boolean;
}) {
  const c = useKit();
  const picked = color ? { fill: color, text: color } : toneColors(c, tone);
  return (
    <Hug>
      <View
        accessibilityLabel={label}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          height: 20,
          paddingHorizontal: 6,
          borderRadius: radius.tag,
          alignSelf: "flex-start",
          flexShrink: 0,
          backgroundColor: picked ? alpha(picked.fill, c.light ? 0.12 : 0.16) : alpha(c.text, 0.06),
        }}
      >
        {icon ? <Icon name={icon} size={11} color={picked?.text ?? c.mutedOnTint} /> : null}
        <Text
          numberOfLines={1}
          style={{ ...type.label, ...nums, ...(isMono ? { fontFamily: MONO_FONT } : null), color: picked?.text ?? c.mutedOnTint }}
        >
          {label}
        </Text>
      </View>
    </Hug>
  );
}

/** One choice of a small set, drawn as a pill: picked ones get a check. */
export function ChoicePill({
  label,
  active,
  onPress,
  disabled = false,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  disabled?: boolean;
}) {
  const c = useKit();
  const { hovered, pressed, handlers } = usePressState();
  const lit = hovered && !disabled;
  return (
    <Hug>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-pressed={active}
        disabled={disabled}
        onPress={onPress}
        {...handlers}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          height: 26,
          paddingHorizontal: 10,
          borderRadius: radius.pill,
          borderWidth: 1,
          alignSelf: "flex-start",
          opacity: disabled ? 0.55 : 1,
          ...transition,
          borderColor: active ? c.accent : c.line,
          backgroundColor: active ? c.selectedWash : pressed ? c.press : lit ? c.hover : c.surface,
        }}
      >
        {active ? <Icon name="Check" size={12} color={c.accent} /> : null}
        <Text numberOfLines={1} style={{ ...type.small, fontWeight: "600", color: active ? c.text : c.muted }}>
          {label}
        </Text>
      </Pressable>
    </Hug>
  );
}

/** A choice among two to four options, as one segmented control. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  accessibilityLabel,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const c = useKit();
  return (
    <Hug>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={accessibilityLabel}
        style={{
          flexDirection: "row",
          padding: 3,
          gap: 2,
          borderRadius: radius.control + 2,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.raised,
          alignSelf: "flex-start",
          // Shrink rather than overflow when the labels are wider than the pane.
          flexShrink: 1,
          opacity: disabled ? 0.55 : 1,
        }}
      >
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <Segment
              key={option.value}
              label={option.label}
              selected={selected}
              disabled={disabled}
              onPress={() => onChange(option.value)}
            />
          );
        })}
      </View>
    </Hug>
  );
}

function Segment({
  label,
  selected,
  disabled,
  onPress,
}: {
  label: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const c = useKit();
  const { hovered, pressed, pressIn, pressOut, handlers } = usePressState();
  const space = useSpaceKey("radio", disabled, pressIn, pressOut, onPress);
  const lit = (hovered || pressed) && !disabled && !selected;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      aria-checked={selected}
      disabled={disabled}
      onPress={onPress}
      {...handlers}
      {...space}
      style={{
        justifyContent: "center",
        height: 22,
        paddingHorizontal: 10,
        borderRadius: radius.control,
        borderWidth: 1,
        flexShrink: 1,
        ...transition,
        borderColor: selected ? c.line : "transparent",
        backgroundColor: selected ? c.surface : pressed ? c.press : lit ? c.hover : "transparent",
      }}
    >
      <Text
        numberOfLines={1}
        style={{ ...type.small, fontWeight: "600", color: selected ? c.text : c.mutedOnTint }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** A search input with its icon, a clear button while it holds text, and a focus ring. */
export function SearchField({
  value,
  onChange,
  placeholder,
  label,
  autoFocus = false,
  size = "md",
}: {
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  /** What screen readers call it; defaults to the placeholder. */
  label?: string;
  autoFocus?: boolean;
  size?: "sm" | "md";
}) {
  const c = useKit();
  const [focused, setFocused] = useState(false);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: size === "sm" ? height.sm : height.md,
        paddingHorizontal: 8,
        borderWidth: 1,
        borderRadius: radius.control,
        alignSelf: "stretch",
        ...transition,
        borderColor: focused ? c.accent : c.line,
        backgroundColor: c.bg,
      }}
    >
      <Icon name="Search" size={14} color={c.muted} />
      <TextInput
        accessibilityLabel={label ?? placeholder}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={c.faint}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={[{ flex: 1, minWidth: 0, color: c.text, paddingVertical: 0, ...type.body }, noOutline]}
      />
      {value ? (
        <IconButton icon="X" label="清除搜索" size={20} iconSize={12} onPress={() => onChange("")} />
      ) : null}
    </View>
  );
}

const labelStyle = (c: Palette): TextStyle => ({ ...type.label, color: c.text });

/** The label above a control, as TextField draws it, so every form row lines up. */
export function FieldLabel({ children }: { children: ReactNode }) {
  const c = useKit();
  return <Text style={labelStyle(c)}>{children}</Text>;
}

/**
 * A labelled control that is not a text input: a Segmented, a row of
 * ChoicePills, a switch. The field's name goes above, one line of help below.
 */
export function Field({
  label,
  hint,
  children,
  style,
}: {
  label?: string;
  hint?: string;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useKit();
  return (
    <View style={[{ gap: 6 }, style]}>
      {label ? <FieldLabel>{label}</FieldLabel> : null}
      {children}
      {hint ? <Text style={{ ...type.small, color: c.muted }}>{hint}</Text> : null}
    </View>
  );
}

/**
 * A labelled input: the field's name above, one line of help or the problem
 * below. The input points at that line, so a screen reader reads the help
 * with the field and, once it is wrong, the reason; and the input says that
 * it is wrong.
 */
export function TextField({
  label,
  hint,
  error,
  mono: isMono,
  style,
  wrapStyle,
  ...input
}: Omit<ComponentProps<typeof TextInput>, "style"> & {
  label?: string;
  hint?: string;
  /** Shown in place of the hint and in red. */
  error?: string;
  mono?: boolean;
  style?: StyleProp<TextStyle>;
  /** For the box around the input, e.g. `{ flex: 1 }` when inputs sit side by side. */
  wrapStyle?: StyleProp<ViewStyle>;
  /**
   * For a field that shows its problem somewhere else than under the box:
   * what the input should point at as its reason, and whether it is wrong.
   * React Native's own types do not list these for a TextInput; the host
   * passes both on to the element.
   */
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  const c = useKit();
  const [focused, setFocused] = useState(false);
  const { onFocus, onBlur, accessibilityLabel } = input;
  const multiline = input.multiline === true;
  const noteId = `${useId()}-note`;
  return (
    <View style={[{ gap: 6 }, wrapStyle]}>
      {label ? <Text style={labelStyle(c)}>{label}</Text> : null}
      <TextInput
        {...input}
        // The label above is plain text, so the input itself has to carry the name.
        accessibilityLabel={accessibilityLabel ?? label}
        // A field that shows its problem somewhere else than under the box (a
        // row with the reason below the whole row) passes both of these in.
        aria-describedby={input["aria-describedby"] ?? (error || hint ? noteId : undefined)}
        aria-invalid={input["aria-invalid"] ?? (error ? true : undefined)}
        placeholderTextColor={c.faint}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
        style={[
          inputBase(c, focused, multiline),
          isMono ? mono : null,
          style,
        ]}
      />
      {error ? (
        // Read out when it appears: by then the person has usually left the field.
        <Text nativeID={noteId} accessibilityLiveRegion="polite" style={{ ...type.small, color: c.dangerText }}>
          {error}
        </Text>
      ) : hint ? (
        <Text nativeID={noteId} style={{ ...type.small, color: c.muted }}>{hint}</Text>
      ) : null}
    </View>
  );
}

/** A checkbox's box. Checkbox draws the control around it; a row that toggles whole draws its own. */
export function CheckMark({ value }: { value: boolean }) {
  const c = useKit();
  return (
    <View
      style={{
        width: 16,
        height: 16,
        borderRadius: radius.tag,
        borderWidth: 1,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        ...transition,
        borderColor: value ? c.brand : c.lineStrong,
        backgroundColor: value ? c.brand : "transparent",
      }}
    >
      {value ? <Icon name="Check" size={12} color={c.brandText} /> : null}
    </View>
  );
}

/** A checkbox with an optional label. Answers Space as well as Enter. */
export function Checkbox({
  value,
  onChange,
  label,
  disabled = false,
  accessibilityLabel,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  label?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const c = useKit();
  // A checkbox is a view to the host, not a button: Enter is answered there, Space is taken here (see useSpaceKey).
  const space = useSpaceKey("checkbox", disabled, () => {}, () => {}, () => onChange(!value));
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel ?? label}
      aria-checked={value}
      disabled={disabled}
      onPress={() => onChange(!value)}
      {...space}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        alignSelf: "flex-start",
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <CheckMark value={value} />
      {label ? <Text style={{ ...type.body, color: c.text }}>{label}</Text> : null}
    </Pressable>
  );
}

/**
 * A switch in the host's colors: the accent while on, a hairline gray while off.
 *
 * A click on the native control bubbles to whatever pressable row holds it, so
 * the row would take a toggle as a press on itself. A nested pressable does not
 * pass the click on, so an inert one stands between the two. It is no control
 * of its own: out of the Tab order, and nothing for a screen reader to stop on.
 */
export function Switch({
  value,
  onValueChange,
  disabled = false,
  accessibilityLabel,
}: {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel: string;
}) {
  const c = useKit();
  return (
    <Pressable onPress={() => {}} accessible={false} tabIndex={-1}>
      <NativeSwitch
        accessibilityLabel={accessibilityLabel}
        value={value}
        disabled={disabled}
        onValueChange={onValueChange}
        trackColor={{ true: c.brand, false: c.lineStrong }}
        thumbColor="#ffffff"
      />
    </Pressable>
  );
}

/** A label with a line of help under it, and its control on the right. */
export function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  const c = useKit();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ ...type.body, color: c.text }}>{label}</Text>
        {hint ? <Text style={{ ...type.small, color: c.muted }}>{hint}</Text> : null}
      </View>
      {children}
    </View>
  );
}

/** A titled card. Cards group a form or a set of facts; hairline in, no shadow. */
export function Card({
  title,
  hint,
  right,
  children,
  style,
  padded = true,
}: {
  title?: string;
  hint?: string;
  /** An action or a status that belongs to the title. */
  right?: ReactNode;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  padded?: boolean;
}) {
  const c = useKit();
  return (
    <View
      style={[
        {
          borderRadius: radius.card,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.surface,
        },
        style,
      ]}
    >
      {title || right ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingTop: 14 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            {title ? <Text style={{ ...type.heading, color: c.text }}>{title}</Text> : null}
            {hint ? <Text style={{ ...type.small, color: c.muted }}>{hint}</Text> : null}
          </View>
          {right}
        </View>
      ) : null}
      {children ? (
        <View style={[padded ? { padding: 16, gap: 12 } : null, title || right ? { paddingTop: 12 } : null]}>{children}</View>
      ) : null}
    </View>
  );
}

const noticeGlyph = { success: "CircleCheck", warning: "TriangleAlert", danger: "CircleX", info: "Info" } as const;

/**
 * A notice: one sentence with a 2px status bar on its left, over a neutral
 * background. It replaces the colored boxes plugins used to draw.
 *
 * The sentence may be put together from parts, `失败：{reason}`, which is
 * not one string by the time it arrives. Loose text in a view has no size or
 * color of its own, so it is wrapped here. Strings and `<Text>` parts are set
 * together as one sentence, which wraps where it is long instead of breaking
 * a line at every part; anything else among them (a view, a button) is a
 * block of its own, with each run of loose text beside it styled the same.
 */
export function Notice({
  tone = "info",
  icon,
  children,
  action,
  announce = true,
}: {
  tone: "info" | "success" | "warning" | "danger";
  icon?: string;
  children: ReactNode;
  /** At most one, on the right. */
  action?: ReactNode;
  /**
   * Whether a screen reader reads the notice as it appears. Off for a line
   * that turns up on its own again and again (an accounting row per model
   * request), which is read when the person comes to it, like any other row.
   */
  announce?: boolean;
}) {
  const c = useKit();
  const bar = tone === "success" ? c.success : tone === "warning" ? c.warning : tone === "danger" ? c.danger : c.accent;
  const parts = Children.toArray(children);
  // All text, so it can be set as one paragraph.
  const prose = parts.every(
    (child) => typeof child === "string" || typeof child === "number" || (isValidElement(child) && child.type === Text),
  );
  const body = { ...type.small, color: c.text };
  return (
    // Announced by screen readers as it appears: a problem at once, anything else when idle.
    <View
      accessibilityRole={announce && tone === "danger" ? "alert" : undefined}
      accessibilityLiveRegion={announce ? (tone === "danger" ? "assertive" : "polite") : undefined}
      style={{ flexDirection: "row", alignItems: "stretch", alignSelf: "stretch" }}
    >
      <View style={{ width: 2, borderTopLeftRadius: radius.tag, borderBottomLeftRadius: radius.tag, backgroundColor: bar }} />
      <View
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          paddingVertical: 9,
          paddingHorizontal: 12,
          borderTopRightRadius: radius.control,
          borderBottomRightRadius: radius.control,
          backgroundColor: c.raised,
        }}
      >
        <Icon name={icon ?? noticeGlyph[tone]} size={15} color={bar} />
        <View style={{ flex: 1, minWidth: 160 }}>
          {prose ? (
            <Text style={body}>{children}</Text>
          ) : (
            parts.map((child, index) =>
              typeof child === "string" || typeof child === "number" ? (
                <Text key={index} style={body}>
                  {child}
                </Text>
              ) : (
                child
              ),
            )
          )}
        </View>
        {action}
      </View>
    </View>
  );
}

/** Nothing here yet: one icon, what is missing, and the step that fixes it. */
export function EmptyState({
  icon,
  title,
  detail,
  action,
}: {
  icon: string;
  title: string;
  detail: string;
  /** At most one, and it is the way forward. */
  action?: ReactNode;
}) {
  const c = useKit();
  return (
    <View style={{ alignItems: "center", gap: 8, paddingVertical: 40, paddingHorizontal: 24 }}>
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: radius.card + 4,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: c.selectedWash,
        }}
      >
        <Icon name={icon} size={22} color={c.accent} />
      </View>
      <Text style={{ ...type.heading, color: c.text, textAlign: "center" }}>{title}</Text>
      <Text style={{ ...type.small, color: c.muted, textAlign: "center", maxWidth: 360 }}>{detail}</Text>
      {action ? <View style={{ marginTop: 4 }}>{action}</View> : null}
    </View>
  );
}

/**
 * The bar at the top of a pane: an optional leading control, a title with one
 * line under it, status tags, and the pane's actions on the right. `stacked`
 * drops the actions onto a second row for a pane too narrow to hold both.
 */
export function PaneHeader({
  leading,
  title,
  subtitle,
  tags,
  actions,
  children,
  stacked = false,
}: {
  leading?: ReactNode;
  title: string;
  subtitle?: string;
  /** Status tags after the title, e.g. 「未保存」. */
  tags?: ReactNode;
  /** The pane's actions, right-aligned. At most one is primary. */
  actions?: ReactNode;
  children?: ReactNode;
  /** Puts `children` and `actions` on a second row, right-aligned. */
  stacked?: boolean;
}) {
  const c = useKit();
  const bar = { borderBottomWidth: 1, borderBottomColor: c.line, backgroundColor: c.surface };
  const heading = (
    <>
      {leading}
      <View style={{ flexShrink: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ ...type.heading, color: c.text }}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={2} style={{ ...type.small, color: c.muted }}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {tags}
    </>
  );
  const trailing = children || actions ? (
    <>
      {children}
      {actions}
    </>
  ) : null;
  if (stacked) {
    return (
      <View style={{ gap: 10, paddingHorizontal: 16, paddingVertical: 10, ...bar }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>{heading}</View>
        {trailing ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
            }}
          >
            {trailing}
          </View>
        ) : null}
      </View>
    );
  }
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 52,
        paddingHorizontal: 16,
        paddingVertical: 10,
        ...bar,
      }}
    >
      {heading}
      <View style={{ flex: 1 }} />
      {trailing ? (
        <View style={{ flexDirection: "row", flexShrink: 0, alignItems: "center", gap: 8 }}>{trailing}</View>
      ) : null}
    </View>
  );
}

/** A colored dot that says a status at a glance; `label` is what it means. */
export function StatusDot({ color, label }: { color: string; label: string }) {
  return <View accessibilityLabel={label} style={{ width: 8, height: 8, borderRadius: 4, flexShrink: 0, backgroundColor: color }} />;
}

/** A hairline between sections of one card or list. */
export function Divider() {
  const c = useKit();
  return <View style={{ height: 1, backgroundColor: c.line }} />;
}

/**
 * A part of a form that is needed rarely, folded away behind its title until
 * the person opens it. What is folded still saves with the form.
 */
export function Disclosure({
  label,
  defaultOpen = false,
  children,
}: {
  label: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const c = useKit();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <View style={{ gap: 12 }}>
      <Hoverable
        accessibilityLabel={label}
        aria-expanded={open}
        onPress={() => setOpen((current) => !current)}
        style={({ hovered, pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          alignSelf: "flex-start",
          minHeight: height.sm,
          paddingHorizontal: 8,
          marginLeft: -8,
          borderRadius: radius.control,
          ...transition,
          backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
        })}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={c.muted} />
        <Text style={{ ...type.small, fontWeight: "600", color: c.text }}>{label}</Text>
      </Hoverable>
      {open ? children : null}
    </View>
  );
}

/** What a dialog that holds unsaved edits does when the person tries to close it. */
export type DiscardGuard = {
  /** Whether the form holds edits that are not saved yet. */
  dirty: boolean;
  /** Throws the edits away and closes; called only once the person agreed. */
  onDiscard(): void;
};

/**
 * A dialog on the host's modal. The host draws the title bar with its close
 * button and, on a phone, turns the whole thing into a sheet; the body and
 * the row of actions at the bottom come from here.
 *
 * A form hugs its content. A list takes `fill`: the dialog grows to its full
 * height, the body scrolls and the actions stay where they are.
 *
 * `onOpenChange(false)` means the person asked to close, by the close button,
 * Esc or the backdrop. The dialog stays open until its owner sets `open` to
 * false, so one that holds unsaved edits can ask first: with a `guard` the
 * first request only swaps the footer for the question.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  icon,
  footer,
  guard,
  fill = false,
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  /** A Lucide icon before the title. */
  icon?: string;
  children: ReactNode;
  /** The actions at the bottom. It receives the close action, which 「取消」 uses so it asks before discarding. */
  footer: (close: () => void) => ReactNode;
  guard?: DiscardGuard;
  /** Whether to fill the dialog's height with a scrolling body, for a list. */
  fill?: boolean;
}) {
  const c = useKit();
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!open) setAsking(false);
  }, [open]);
  const requestClose = () => {
    if (guard?.dirty) setAsking(true);
    else onOpenChange(false);
  };
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
      title={title}
      icon={icon ? <Icon name={icon} size={16} color={c.accent} /> : undefined}
    >
      <Modal.Content scrollable={!fill}>
        {fill ? (
          <HostScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ flexGrow: 1 }}>
            {children}
          </HostScrollView>
        ) : (
          children
        )}
        {asking ? (
          <DialogFooter
            leading={
              <Text style={{ ...type.small, color: c.dangerText }}>
                有未保存的修改
              </Text>
            }
          >
            <Button tone="ghost" label="继续编辑" onPress={() => setAsking(false)} />
            {guard ? <Button tone="danger" label="放弃修改" onPress={guard.onDiscard} /> : null}
          </DialogFooter>
        ) : (
          footer(requestClose)
        )}
      </Modal.Content>
    </Modal>
  );
}

/**
 * The row of actions at the bottom of a dialog: what takes something away on
 * the left, the way forward on the right, with 「取消」 just left of it.
 */
export function DialogFooter({ leading, children }: { leading?: ReactNode; children: ReactNode }) {
  const c = useKit();
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 8,
        marginTop: 4,
        paddingTop: 12,
        borderTopWidth: 1,
        borderTopColor: c.line,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
        {leading}
      </View>
      {children}
    </View>
  );
}
