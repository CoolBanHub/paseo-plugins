// Form parts of the bot center, on top of the kit. Everything here saves as
// it is used: a switch or a pill on the press, a text box when it loses
// focus. Nothing on a page waits for a save button.
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, Text, View, type TextInput } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import {
  Button,
  ChoicePill,
  Field,
  Hoverable,
  Icon,
  SettingRow,
  Switch,
  Tag,
  TextField,
  alpha,
  height,
  mono,
  nums,
  radius,
  transition,
  type,
  useKit,
} from "./kit";
import { readOpenIds } from "./store.ts";

/** What typing into a box adds up to: a value, or the reason it is not one. */
export type Parsed<T> = { value: T } | { problem: string };

type SaveFieldProps<T> = Omit<ComponentProps<typeof TextField>, "value" | "onChangeText" | "onBlur"> & {
  value: T;
  onCommit(value: T): void;
  /** The value as the box shows it. */
  format(value: T): string;
  parse(text: string): Parsed<T>;
};

/**
 * The text of a box that saves when it loses focus. What is typed stays in
 * the box until then; text that does not read as a value stays too, with the
 * reason under it, and nothing is saved. A value changed from elsewhere — a
 * reload, another action — replaces what was typed.
 */
function useSaveBox<T>({
  value,
  onCommit,
  format,
  parse,
}: Pick<SaveFieldProps<T>, "value" | "onCommit" | "format" | "parse">) {
  const shown = format(value);
  const [typed, setTyped] = useState<{ text: string; problem?: string } | null>(null);
  // Keyed on the text, not the value: a save's answer hands back every field
  // as a new object, and must not wipe out a box someone is still typing in.
  useEffect(() => setTyped(null), [shown]);
  const save = () => {
    if (!typed) return;
    const parsed = parse(typed.text);
    if ("problem" in parsed) {
      setTyped({ text: typed.text, problem: parsed.problem });
      return;
    }
    setTyped(null);
    const text = format(parsed.value);
    if (text !== shown) onCommit(parsed.value);
  };
  return {
    text: typed?.text ?? shown,
    problem: typed?.problem,
    edit: (next: string) => setTyped({ text: next }),
    save,
  };
}

/** A labelled box that saves when it loses focus; Enter saves a one-line box too. */
export function SaveField<T>({ value, onCommit, format, parse, ...field }: SaveFieldProps<T>) {
  const box = useSaveBox({ value, onCommit, format, parse });
  const input = useRef<TextInput>(null);
  return (
    <TextField
      {...field}
      ref={input}
      value={box.text}
      onChangeText={box.edit}
      onBlur={box.save}
      onSubmitEditing={field.multiline ? undefined : () => input.current?.blur()}
      hint={box.problem ? undefined : field.hint}
      error={box.problem}
    />
  );
}

const trimmed = (text: string): Parsed<string> => ({ value: text.trim() });

/** A line of text, saved without the spaces at either end of it. */
export function SaveText(props: Omit<SaveFieldProps<string>, "format" | "parse">) {
  return <SaveField format={(value) => value} parse={trimmed} {...props} />;
}

const listed = (text: string): Parsed<string[]> => ({
  value: text.split(/[,，\s]+/u).map((item) => item.trim()).filter(Boolean),
});

/** Several words in one box, separated by commas. */
export function SaveList(props: Omit<SaveFieldProps<string[]>, "format" | "parse">) {
  return <SaveField format={(value) => value.join(", ")} parse={listed} {...props} />;
}

/** Text read as a whole number; anything else is the reason shown under the box. */
function wholeNumber(min: number, max: number) {
  return (text: string): Parsed<number> => {
    const value = Number.parseInt(text.trim(), 10);
    return Number.isInteger(value) && value >= min && value <= max
      ? { value }
      : { problem: `填 ${min} 到 ${max} 之间的整数` };
  };
}

/** A whole number in a row: its name and help on the left, the box on the right. */
export function SaveNumber({
  value,
  onCommit,
  min,
  max,
  label,
  hint,
  suffix,
}: {
  value: number;
  onCommit(value: number): void;
  min: number;
  max: number;
  label: string;
  hint?: string;
  suffix?: string;
}) {
  const c = useKit();
  const box = useSaveBox({ value, onCommit, format: String, parse: wholeNumber(min, max) });
  const input = useRef<TextInput>(null);
  // The reason sits under the whole row, so the box is pointed at it by hand.
  const reasonId = `${useId()}-reason`;
  return (
    <View style={{ gap: 6 }}>
      <SettingRow label={label} hint={box.problem ? undefined : hint}>
        <TextField
          ref={input}
          accessibilityLabel={label}
          aria-describedby={box.problem ? reasonId : undefined}
          aria-invalid={box.problem ? true : undefined}
          value={box.text}
          onChangeText={box.edit}
          onBlur={box.save}
          onSubmitEditing={() => input.current?.blur()}
          keyboardType="number-pad"
          wrapStyle={{ width: 88 }}
          style={{ textAlign: "right", ...nums }}
        />
        {suffix ? <Text style={{ ...type.small, color: c.muted }}>{suffix}</Text> : null}
      </SettingRow>
      {box.problem ? (
        <Text nativeID={reasonId} accessibilityLiveRegion="polite" style={{ ...type.small, color: c.dangerText }}>
          {box.problem}
        </Text>
      ) : null}
    </View>
  );
}

/** A switch that saves as it is turned. */
export function Toggle({
  label,
  hint,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onChange(value: boolean): void;
  disabled?: boolean;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Switch accessibilityLabel={label} value={value} disabled={disabled} onValueChange={onChange} />
    </SettingRow>
  );
}

export interface Choice {
  value: string;
  label: string;
}

function Pills({ options, value, onSelect }: { options: readonly Choice[]; value: string; onSelect(value: string): void }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {options.map((option) => (
        <ChoicePill
          key={option.value}
          label={option.label}
          active={option.value === value}
          onPress={() => onSelect(option.value)}
        />
      ))}
    </View>
  );
}

/**
 * One choice out of a set, saved as it is picked. Up to four options stand in
 * a row of pills; more fold behind a row that names the current one, so a
 * long form stays a list of names.
 */
export function Pick({
  label,
  value,
  options,
  onSelect,
  hint,
  summary,
  problem,
  open = false,
}: {
  label: string;
  /** The option picked; an empty string is one of them where 「默认」 is offered. */
  value: string;
  options: readonly Choice[];
  onSelect(value: string): void;
  /** One line of help under the options. */
  hint?: string;
  /** How the current choice reads on the folded row; the option's label by default. */
  summary?(value: string): string;
  /** The current value in short, when it is none of the options any more. */
  problem?: string | null;
  /** Whether a folded row starts open. */
  open?: boolean;
}) {
  const c = useKit();
  const [unfolded, setUnfolded] = useState(open);
  if (options.length <= 4) {
    return (
      <Field label={label} hint={hint}>
        <Pills options={options} value={value} onSelect={onSelect} />
        {problem ? <Tag label={problem} tone="warning" /> : null}
      </Field>
    );
  }
  const current = summary?.(value) ?? options.find((option) => option.value === value)?.label ?? value;
  return (
    <View style={{ gap: 8 }}>
      <Hoverable
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-expanded={unfolded}
        onPress={() => setUnfolded((now) => !now)}
        style={({ hovered, pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: height.md,
          paddingHorizontal: 8,
          paddingVertical: 4,
          marginHorizontal: -8,
          borderRadius: radius.control,
          ...transition,
          backgroundColor: pressed ? c.press : hovered ? c.hover : "transparent",
        })}
      >
        <Text numberOfLines={1} style={{ ...type.body, color: c.text, flexShrink: 1 }}>
          {label}
        </Text>
        <View style={{ flex: 1 }} />
        <Text
          numberOfLines={1}
          style={{ ...type.small, color: problem ? c.warningText : c.muted, flexShrink: 1, textAlign: "right" }}
        >
          {current}
        </Text>
        <Icon name={unfolded ? "ChevronDown" : "ChevronRight"} size={14} color={c.muted} />
      </Hoverable>
      {unfolded ? (
        <View style={{ gap: 8 }}>
          <Pills options={options} value={value} onSelect={onSelect} />
          {problem ? <Text style={{ ...type.small, color: c.warningText }}>{problem}</Text> : null}
          {hint ? <Text style={{ ...type.small, color: c.muted }}>{hint}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

/** A name on the left and what it stands for on the right. */
export function Fact({ label, value, problem = false }: { label: string; value: string; problem?: boolean }) {
  const c = useKit();
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <Text style={{ ...type.body, color: c.muted, width: 110, flexShrink: 0 }}>{label}</Text>
      <Text selectable style={{ ...type.body, color: problem ? c.dangerText : c.text, flex: 1, minWidth: 0 }}>
        {value}
      </Text>
    </View>
  );
}

/** An id, a path or an address as it is written. */
export function CodeFact({ label, value, problem = false }: { label: string; value: string; problem?: boolean }) {
  const c = useKit();
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <Text style={{ ...type.body, color: c.muted, width: 110, flexShrink: 0 }}>{label}</Text>
      <Text selectable style={{ ...type.small, ...mono, color: problem ? c.dangerText : c.text, flex: 1, minWidth: 0 }}>
        {value}
      </Text>
    </View>
  );
}

/** The parts of a long page, as a row of pills: one part is shown at a time. */
export function SectionTabs<Id extends string>({
  parts,
  selected,
  onSelect,
}: {
  parts: readonly { id: Id; label: string }[];
  selected: Id;
  onSelect: (id: Id) => void;
}) {
  const c = useKit();
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 6,
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: c.line,
        backgroundColor: c.surface,
      }}
    >
      {parts.map((part) => (
        <ChoicePill key={part.id} label={part.label} active={part.id === selected} onPress={() => onSelect(part.id)} />
      ))}
    </View>
  );
}

/** The body of a page, as wide as a form reads well and no wider. */
export function PageBody({ children }: { children: ReactNode }) {
  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 16, maxWidth: 880, width: "100%", alignSelf: "center" }}>
      {children}
    </ScrollView>
  );
}

/**
 * A person on a list, with the way to take them off it. The whole chip is
 * that way, and it says so by turning red under the pointer.
 */
function RemovableChip({ name, onRemove }: { name: string; onRemove(): void }) {
  const c = useKit();
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const lit = hovered || pressed;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`移除 ${name}`}
      onPress={onRemove}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        height: 26,
        maxWidth: "100%",
        paddingHorizontal: 8,
        borderRadius: radius.pill,
        borderWidth: 1,
        alignSelf: "flex-start",
        ...transition,
        borderColor: lit ? c.danger : c.line,
        backgroundColor: pressed ? alpha(c.danger, 0.1) : hovered ? alpha(c.danger, 0.06) : c.raised,
      }}
    >
      <Text numberOfLines={1} style={{ ...type.small, fontWeight: "600", color: lit ? c.dangerText : c.text }}>
        {name}
      </Text>
      <Icon name="X" size={12} color={lit ? c.dangerText : c.muted} />
    </Pressable>
  );
}

/** A small heading for the fields of one card that belong together. */
export function GroupTitle({ children }: { children: ReactNode }) {
  const c = useKit();
  return <Text style={{ ...type.label, color: c.muted }}>{children}</Text>;
}

export interface MemberCatalog {
  loading: boolean;
  members: { openId: string; name: string }[];
  error: string | null;
}

/**
 * A list of people by open_id: who is on it, a box to type more into, and
 * the chat's members once they have been read.
 */
export function MemberPicker({
  users,
  onAdd,
  onRemove,
  catalog,
  onLoadMembers,
}: {
  users: readonly { openId: string; name: string }[];
  /** Adds each open_id once; a name already on the list is kept. */
  onAdd(users: { openId: string; name: string }[]): void;
  onRemove(openId: string): void;
  catalog: MemberCatalog | undefined;
  onLoadMembers(): void;
}) {
  const c = useKit();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const members = (catalog?.members ?? []).filter((member) => !users.some((user) => user.openId === member.openId));
  const add = () => {
    const read = readOpenIds(text);
    if ("problem" in read) {
      setProblem(read.problem);
      return;
    }
    if (!read.openIds.length) return;
    onAdd(read.openIds.map((openId) => ({ openId, name: "" })));
    setText("");
  };
  return (
    <View style={{ gap: 8 }}>
      {users.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {users.map((user) => (
            <RemovableChip key={user.openId} name={user.name || user.openId} onRemove={() => onRemove(user.openId)} />
          ))}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: 8 }}>
        <TextField
          label="添加成员"
          placeholder="ou_xxx，多个用逗号分隔"
          autoCapitalize="none"
          autoCorrect={false}
          value={text}
          onChangeText={(next) => {
            setText(next);
            setProblem(null);
          }}
          onSubmitEditing={add}
          // The list of a chat's members is said below the box, once it is read.
          hint={problem || catalog?.error ? undefined : "按 open_id 添加，或读取群成员后从中点选。"}
          wrapStyle={{ flex: 1, minWidth: 180 }}
        />
        {/* Beside the box, not beside its label: one line of label and the gap under it. */}
        <View style={{ flexDirection: "row", gap: 6, marginTop: type.label.lineHeight + 6 }}>
          <Button label="添加" onPress={add} disabled={!text.trim()} />
          <Button
            label={catalog?.loading ? "读取中…" : "读取群成员"}
            busy={catalog?.loading}
            onPress={onLoadMembers}
          />
        </View>
      </View>
      {problem ? <Text style={{ ...type.small, color: c.dangerText }}>{problem}</Text> : null}
      {catalog?.error ? (
        <Text style={{ ...type.small, color: c.dangerText }}>
          读取群成员失败：{catalog.error}。仍可以手动填写 open_id。
        </Text>
      ) : null}
      {members.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {members.slice(0, 50).map((member) => (
            <ChoicePill
              key={member.openId}
              label={member.name || member.openId}
              active={false}
              onPress={() => onAdd([member])}
            />
          ))}
        </View>
      ) : null}
      <Text style={{ ...type.small, color: c.muted }}>读取成员需要飞书权限 im:chat.members:read。</Text>
    </View>
  );
}
