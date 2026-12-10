// Shared UI kit for the plugins in this repository, after ui-kit/README.md.
// Pages take buttons, tags, inputs and notices from here instead of drawing
// their own, so the same thing looks the same in every plugin.
//
// The canonical copy lives in ui-kit/ at the repository root and is copied
// into each plugin's client/kit/ by scripts/sync-ui-kit.mjs. Edit it there.
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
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
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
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

// A single family string only matches one platform's lookup, so pick explicitly.
export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});
/** Hashes, ids and endpoints, with digits that line up. */
export const mono = { fontFamily: MONO_FONT, ...nums } as const;

const KitContext = createContext<Palette>(makePalette(FALLBACK_COLORS));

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
  return <KitContext.Provider value={palette}>{children}</KitContext.Provider>;
}

/** The palette of the nearest KitProvider. */
export function useKit(): Palette {
  return useContext(KitContext);
}

/** Colors that go with a tone, for anything that shows a status. */
export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

function toneColors(c: Palette, tone: Tone): { fill: string; text: string } | null {
  switch (tone) {
    case "accent":
      return { fill: c.brand, text: c.accent };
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
  return {
    hovered,
    pressed,
    handlers: {
      onHoverIn: () => setHovered(true),
      onHoverOut: () => {
        setHovered(false);
        setPressed(false);
      },
      onPressIn: () => setPressed(true),
      onPressOut: () => setPressed(false),
    },
  };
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
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled, busy }}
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
        // In a column a pressable stretches to full width by default; a button hugs its label.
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
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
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
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={armed ? confirmLabel : label}
      accessibilityState={{ disabled }}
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
  );
}

/** A small soft-tinted tag. Color says the state; nothing else on the row is colored. */
export function Tag({
  label,
  tone = "neutral",
  color,
  icon,
}: {
  label: string;
  tone?: Tone;
  /** A palette hue (c.blue, c.purple…) instead of a status tone. */
  color?: string;
  icon?: string;
}) {
  const c = useKit();
  const picked = color ? { fill: color, text: color } : toneColors(c, tone);
  return (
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
      {icon ? <Icon name={icon} size={11} color={picked?.text ?? c.muted} /> : null}
      <Text numberOfLines={1} style={{ ...type.label, ...nums, color: picked?.text ?? c.muted }}>
        {label}
      </Text>
    </View>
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
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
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
  const { hovered, pressed, handlers } = usePressState();
  const lit = (hovered || pressed) && !disabled && !selected;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      {...handlers}
      style={{
        justifyContent: "center",
        height: 22,
        paddingHorizontal: 10,
        borderRadius: radius.control,
        borderWidth: 1,
        ...transition,
        borderColor: selected ? c.line : "transparent",
        backgroundColor: selected ? c.surface : pressed ? c.press : lit ? c.hover : "transparent",
      }}
    >
      <Text
        numberOfLines={1}
        style={{ ...type.small, fontWeight: "600", color: selected ? c.text : c.muted }}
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

/** A labelled input: the field's name above, one line of help or the problem below. */
export function TextField({
  label,
  hint,
  error,
  mono: isMono,
  style,
  ...input
}: Omit<ComponentProps<typeof TextInput>, "style"> & {
  label?: string;
  hint?: string;
  /** Shown in place of the hint and in red. */
  error?: string;
  mono?: boolean;
  style?: StyleProp<TextStyle>;
}) {
  const c = useKit();
  const [focused, setFocused] = useState(false);
  const { onFocus, onBlur } = input;
  const multiline = input.multiline === true;
  return (
    <View style={{ gap: 6 }}>
      {label ? <Text style={labelStyle(c)}>{label}</Text> : null}
      <TextInput
        {...input}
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
        <Text style={{ ...type.small, color: c.dangerText }}>{error}</Text>
      ) : hint ? (
        <Text style={{ ...type.small, color: c.muted }}>{hint}</Text>
      ) : null}
    </View>
  );
}

/** A checkbox with an optional label. */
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
  const { hovered, handlers } = usePressState();
  const lit = hovered && !disabled;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      {...handlers}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        alignSelf: "flex-start",
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: radius.tag,
          borderWidth: 1,
          alignItems: "center",
          justifyContent: "center",
          ...transition,
          borderColor: value ? c.brand : lit ? c.lineStrong : c.line,
          backgroundColor: value ? c.brand : "transparent",
        }}
      >
        {value ? <Icon name="Check" size={12} color={c.brandText} /> : null}
      </View>
      {label ? <Text style={{ ...type.body, color: c.text }}>{label}</Text> : null}
    </Pressable>
  );
}

/** A switch in the host's colors: the accent while on, a hairline gray while off. */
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
    <NativeSwitch
      accessibilityLabel={accessibilityLabel}
      value={value}
      disabled={disabled}
      onValueChange={onValueChange}
      trackColor={{ true: c.brand, false: c.lineStrong }}
      thumbColor="#ffffff"
    />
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
 */
export function Notice({
  tone = "info",
  icon,
  children,
  action,
}: {
  tone: "info" | "success" | "warning" | "danger";
  icon?: string;
  children: ReactNode;
  /** At most one, on the right. */
  action?: ReactNode;
}) {
  const c = useKit();
  const bar = tone === "success" ? c.success : tone === "warning" ? c.warning : tone === "danger" ? c.danger : c.accent;
  return (
    <View style={{ flexDirection: "row", alignItems: "stretch", alignSelf: "stretch" }}>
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
          {typeof children === "string" ? (
            <Text style={{ ...type.small, color: c.text }}>{children}</Text>
          ) : (
            children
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
 * line under it, status tags, and the pane's actions on the right.
 */
export function PaneHeader({
  leading,
  title,
  subtitle,
  tags,
  actions,
  children,
}: {
  leading?: ReactNode;
  title: string;
  subtitle?: string;
  /** Status tags after the title, e.g. 「未保存」. */
  tags?: ReactNode;
  /** The pane's actions, right-aligned. At most one is primary. */
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const c = useKit();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 52,
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: c.line,
        backgroundColor: c.surface,
      }}
    >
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
      <View style={{ flex: 1 }} />
      {children}
      {actions ? (
        <View style={{ flexDirection: "row", flexShrink: 0, alignItems: "center", gap: 8 }}>{actions}</View>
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
