import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { mixWithBackground } from "./colors";
import { dialogWidth } from "./filters";
import { HoverPressable, MONO_FONT, type PanelTheme, useInputMetrics, useTouchLayout } from "./parts";
import { describeDrift, integrateAction, type Integration } from "./integrate";
import type { BranchGap } from "../shared/types";

/** Modal-based create/confirm dialogs shared by the branch pane sections. */

/** Refs a confirm dialog lists before it only counts the rest. */
const LISTED_ITEMS = 200;

/**
 * How much of the surface a tinted background keeps. The rest is the colour,
 * which stays readable as the text or tick drawn on it.
 */
const TINT_BACKGROUND = 0.86;

const inputStyle = (theme: PanelTheme, input: { fontSize: number; paddingVertical: number }) => ({
  color: theme.colors.foreground,
  fontSize: input.fontSize,
  fontFamily: MONO_FONT,
  backgroundColor: theme.colors.surface1,
  borderRadius: 6,
  borderWidth: 1,
  borderColor: theme.colors.border,
  paddingHorizontal: 8,
  paddingVertical: input.paddingVertical,
});

function Field({
  theme,
  label,
  hint,
  children,
}: {
  theme: PanelTheme;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  const touch = useTouchLayout();
  return (
    <View style={{ gap: 3 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 11.5 : 10 }}>{label}</Text>
      {children}
      {hint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 11 : 9.5 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

function DialogButton({
  theme,
  label,
  onPress,
  kind = "primary",
  disabled = false,
}: {
  theme: PanelTheme;
  label: string;
  onPress: () => void;
  kind?: "primary" | "ghost" | "danger";
  disabled?: boolean;
}) {
  const tint =
    kind === "danger"
      ? theme.colors.statusDanger
      : kind === "primary"
        ? theme.colors.accent
        : theme.colors.foreground;
  const touch = useTouchLayout();
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ hovered }) => ({
        paddingHorizontal: 14,
        paddingVertical: touch ? 10 : 6,
        borderRadius: 6,
        alignItems: "center",
        opacity: disabled ? 0.45 : hovered ? 0.85 : 1,
        backgroundColor:
          kind === "ghost"
            ? "transparent"
            : kind === "danger"
              ? mixWithBackground(tint, theme.colors.surface0, TINT_BACKGROUND)
              : theme.colors.accent,
        borderWidth: kind === "ghost" ? 1 : 0,
        borderColor: theme.colors.border,
      })}
    >
      <Text
        style={{
          color: kind === "primary" ? theme.colors.accentForeground : tint,
          fontSize: touch ? 13 : 11,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </HoverPressable>
  );
}

function DialogFooter({ theme, children }: { theme: PanelTheme; children: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
      {children}
    </View>
  );
}

/** A tick box with its label — the "force" and "also the remote" toggles of a confirm. */
function CheckRow({
  theme,
  label,
  hint,
  checked,
  onChange,
}: {
  theme: PanelTheme;
  label: string;
  /** A muted line under the label, saying what the toggle means. */
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const touch = useTouchLayout();
  const tint = theme.colors.statusDanger;
  return (
    <HoverPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onChange(!checked)}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: touch ? 9 : 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: hovered ? theme.colors.surface1 : "transparent",
      })}
    >
      <View
        style={{
          width: touch ? 18 : 13,
          height: touch ? 18 : 13,
          borderRadius: 3,
          borderWidth: 1,
          borderColor: checked ? tint : theme.colors.border,
          backgroundColor: checked ? mixWithBackground(tint, theme.colors.surface0, TINT_BACKGROUND) : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <Icon name="Check" size={touch ? 12 : 9} color={tint} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: touch ? 12 : 10.5 }}>{label}</Text>
        {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 11 : 9.5 }}>{hint}</Text> : null}
      </View>
    </HoverPressable>
  );
}

// ---------------------------------------------------------------------------
// confirm
// ---------------------------------------------------------------------------

export function ConfirmDialog({
  theme,
  open,
  onOpenChange,
  title,
  message,
  detail,
  items,
  mono,
  confirmLabel = "确认",
  forceLabel,
  also,
  danger = false,
  onConfirm,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  message: string;
  /** Second muted line, e.g. the branch/path the action targets. */
  detail?: string;
  /** Ref names the action removes, listed under the message so a batch says exactly what goes; long lists scroll. */
  items?: string[];
  /** Render the detail in the mono font (paths, refs). */
  mono?: boolean;
  confirmLabel?: string;
  /** When provided, show a "force" toggle and pass its state to onConfirm. */
  forceLabel?: string;
  /** A second toggle under it, for a deletion that can also reach further; its state is onConfirm's second argument. */
  also?: { label: string; hint?: string; checked?: boolean };
  danger?: boolean;
  onConfirm: (force: boolean, also: boolean) => void;
}) {
  const [force, setForce] = useState(false);
  const [alsoOn, setAlsoOn] = useState(false);
  const touch = useTouchLayout();
  useEffect(() => {
    if (open) {
      setForce(false);
      setAlsoOn(also?.checked ?? false);
    }
  }, [open, also?.checked]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      icon={<Icon name={danger ? "TriangleAlert" : "Check"} size={16} color={danger ? theme.colors.statusDanger : theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(360) }}>
          <Text style={{ color: theme.colors.foreground, fontSize: touch ? 13 : 11.5, lineHeight: touch ? 20 : 17 }}>{message}</Text>
          {detail ? (
            <Text
              numberOfLines={2}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: touch ? 12 : 10.5,
                fontFamily: mono ? MONO_FONT : undefined,
              }}
            >
              {detail}
            </Text>
          ) : null}

          {items && items.length > 0 ? (
            <>
              <ScrollView style={{ maxHeight: touch ? 280 : 190 }} nestedScrollEnabled>
                <View
                  style={{
                    gap: touch ? 6 : 3,
                    padding: touch ? 8 : 6,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  {items.slice(0, LISTED_ITEMS).map((item) => (
                    <Text
                      key={item}
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: touch ? 13 : 11, fontFamily: MONO_FONT }}
                    >
                      {item}
                    </Text>
                  ))}
                </View>
              </ScrollView>
              {items.length > LISTED_ITEMS ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 12 : 10.5 }}>
                  只列出前 {LISTED_ITEMS} 个，共 {items.length} 个
                </Text>
              ) : null}
            </>
          ) : null}

          {forceLabel ? <CheckRow theme={theme} label={forceLabel} checked={force} onChange={setForce} /> : null}
          {also ? (
            <CheckRow theme={theme} label={also.label} hint={also.hint} checked={alsoOn} onChange={setAlsoOn} />
          ) : null}

          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label={confirmLabel}
              kind={danger ? "danger" : "primary"}
              onPress={() => {
                onOpenChange(false);
                onConfirm(force, alsoOn);
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// integrate the remote commits: a refused push, or a pull that cannot fast-forward
// ---------------------------------------------------------------------------

/** One selectable way to integrate the remote commits; the whole row is the tap target. */
function ChoiceRow({
  theme,
  selected,
  onSelect,
  label,
  hint,
}: {
  theme: PanelTheme;
  selected: boolean;
  onSelect: () => void;
  label: string;
  hint: string;
}) {
  const touch = useTouchLayout();
  const size = touch ? 18 : 13;
  return (
    <HoverPressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      onPress={onSelect}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: touch ? 9 : 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected
          ? mixWithBackground(theme.colors.accent, theme.colors.surface0, 0.88)
          : hovered
            ? theme.colors.surface1
            : "transparent",
      })}
    >
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {selected ? (
          <View style={{ width: size / 2.5, height: size / 2.5, borderRadius: size / 2, backgroundColor: theme.colors.accent }} />
        ) : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: touch ? 12.5 : 11, fontWeight: selected ? "600" : "400" }}>
          {label}
        </Text>
        <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 11 : 9.5 }}>
          {hint}
        </Text>
      </View>
    </HoverPressable>
  );
}

/**
 * Asks how to integrate the commits each side of the upstream holds — rebase
 * (linear history) or merge (a merge commit) — after a push the remote refused,
 * or for a pull that cannot fast-forward. Both run `git pull`, which
 * autostashes uncommitted changes around it; a refused push follows once the
 * integration went through without conflicts.
 */
export function IntegrateDialog({
  theme,
  open,
  onOpenChange,
  gap,
  pushAfter,
  onIntegrate,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How far the branch and its upstream drifted; the way to close it is the user's call. */
  gap: BranchGap | null;
  /** A refused push is waiting: it follows the integration. */
  pushAfter: boolean;
  onIntegrate: (strategy: Integration) => void;
}) {
  const [choice, setChoice] = useState<Integration>("merge");
  const touch = useTouchLayout();
  useEffect(() => {
    // Preselect what a plain `git pull` would do on this branch.
    if (open && gap) setChoice(gap.pullRebase ? "rebase" : "merge");
  }, [open, gap]);

  const copy = gap ? describeDrift(gap, pushAfter) : null;
  const action = gap ? integrateAction(gap, pushAfter, choice) : null;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={copy?.title ?? ""}
      icon={<Icon name="TriangleAlert" size={16} color={theme.colors.statusWarning} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(400) }}>
          <Text style={{ color: theme.colors.foreground, fontSize: touch ? 13 : 11.5, lineHeight: touch ? 20 : 17 }}>
            {copy?.message}
          </Text>
          {(gap?.ahead ?? 0) > 0 ? (
            <View style={{ gap: 6 }}>
              <ChoiceRow
                theme={theme}
                selected={choice === "rebase"}
                onSelect={() => setChoice("rebase")}
                label="变基"
                hint="git pull --rebase：本地提交接到远端提交之后，历史保持线性"
              />
              <ChoiceRow
                theme={theme}
                selected={choice === "merge"}
                onSelect={() => setChoice("merge")}
                label="合并"
                hint="git pull --no-rebase：保留两边的提交，另生成一个合并提交"
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: touch ? 11 : 9.5 }}>
                有未提交的改动时会先自动贮藏，完成后恢复。
              </Text>
            </View>
          ) : null}

          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label={action?.label ?? ""}
              onPress={() => {
                onOpenChange(false);
                if (action) onIntegrate(action.strategy);
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// branch create
// ---------------------------------------------------------------------------

export function BranchCreateDialog({
  theme,
  open,
  onOpenChange,
  defaultStartPoint = "HEAD",
  onCreate,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pre-filled start point (e.g. a commit picked from the log menu). */
  defaultStartPoint?: string;
  onCreate: (name: string, startPoint: string, checkout: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [startPoint, setStartPoint] = useState(defaultStartPoint);
  const [checkout, setCheckout] = useState(true);
  useEffect(() => {
    if (open) {
      setName("");
      setStartPoint(defaultStartPoint);
      setCheckout(true);
    }
  }, [open, defaultStartPoint]);

  const touch = useTouchLayout();
  const input = useInputMetrics();
  const trimmed = name.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建分支"
      icon={<Icon name="GitBranch" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(380) }}>
          <Field theme={theme} label="分支名">
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="如 feature/login"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus
              style={inputStyle(theme, input)}
            />
          </Field>
          <Field theme={theme} label="起点" hint="分支或提交，默认当前 HEAD">
            <TextInput
              value={startPoint}
              onChangeText={setStartPoint}
              placeholder="HEAD"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme, input)}
            />
          </Field>
          <HoverPressable
            accessibilityRole="button"
            accessibilityLabel="创建后检出该分支"
            onPress={() => setCheckout((value) => !value)}
            style={({ hovered }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 8,
              paddingVertical: touch ? 9 : 5,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: hovered ? theme.colors.surface1 : "transparent",
            })}
          >
            <View
              style={{
                width: touch ? 18 : 13,
                height: touch ? 18 : 13,
                borderRadius: 3,
                borderWidth: 1,
                borderColor: checkout ? theme.colors.accent : theme.colors.border,
                backgroundColor: checkout ? theme.colors.accent : "transparent",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {checkout ? <Icon name="Check" size={touch ? 12 : 9} color={theme.colors.accentForeground} /> : null}
            </View>
            <Text style={{ color: theme.colors.foreground, fontSize: touch ? 12 : 10.5 }}>创建后检出该分支</Text>
          </HoverPressable>
          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label="创建"
              disabled={!ready}
              onPress={() => {
                onOpenChange(false);
                onCreate(trimmed, startPoint.trim() || "HEAD", checkout);
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// tag create
// ---------------------------------------------------------------------------

export function TagCreateDialog({
  theme,
  open,
  onOpenChange,
  defaultRef,
  onCreate,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultRef: string;
  onCreate: (name: string, ref: string, message: string) => void;
}) {
  const [name, setName] = useState("");
  const [ref, setRef] = useState(defaultRef);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (open) {
      setName("");
      setRef(defaultRef);
      setMessage("");
    }
  }, [open, defaultRef]);

  const input = useInputMetrics();
  const trimmed = name.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建标签"
      icon={<Icon name="Tag" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(380) }}>
          <Field theme={theme} label="标签名">
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="如 v1.2.0"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus
              style={inputStyle(theme, input)}
            />
          </Field>
          <Field theme={theme} label="目标" hint="分支、标签或提交，默认当前 HEAD">
            <TextInput
              value={ref}
              onChangeText={setRef}
              placeholder="HEAD"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme, input)}
            />
          </Field>
          <Field theme={theme} label="说明" hint="留空创建轻量标签；填写则创建附注标签">
            <TextInput
              value={message}
              onChangeText={setMessage}
              placeholder="发布说明…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme, input)}
            />
          </Field>
          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label="创建"
              disabled={!ready}
              onPress={() => {
                onOpenChange(false);
                onCreate(trimmed, ref.trim() || "HEAD", message.trim());
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// text input (rename etc.)
// ---------------------------------------------------------------------------

export function TextInputDialog({
  theme,
  open,
  onOpenChange,
  title,
  icon = "PenLine",
  label,
  initial,
  placeholder,
  hint,
  confirmLabel = "确定",
  onConfirm,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  icon?: string;
  label: string;
  initial: string;
  placeholder?: string;
  hint?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    if (open) setValue(initial);
  }, [open, initial]);

  const input = useInputMetrics();
  const trimmed = value.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      icon={<Icon name={icon} size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(380) }}>
          <Field theme={theme} label={label} hint={hint}>
            <TextInput
              value={value}
              onChangeText={setValue}
              placeholder={placeholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus
              style={inputStyle(theme, input)}
            />
          </Field>
          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label={confirmLabel}
              disabled={!ready}
              onPress={() => {
                onOpenChange(false);
                onConfirm(trimmed);
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// worktree add
// ---------------------------------------------------------------------------

export function WorktreeAddDialog({
  theme,
  open,
  onOpenChange,
  parentDir,
  onAdd,
}: {
  theme: PanelTheme;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Directory the folder name resolves into (repo's parent). */
  parentDir: string;
  onAdd: (path: string, newBranch: string, ref: string) => void;
}) {
  const [folder, setFolder] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [ref, setRef] = useState("HEAD");
  useEffect(() => {
    if (open) {
      setFolder("");
      setNewBranch("");
      setRef("HEAD");
    }
  }, [open]);

  const input = useInputMetrics();
  const trimmed = folder.trim();
  const ready = trimmed.length > 0 && !trimmed.includes("..");
  const preview = ready ? `${parentDir}/${trimmed.replace(/\/+$/, "")}` : `${parentDir}/…`;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="添加 Worktree"
      icon={<Icon name="Split" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <View style={{ paddingVertical: 6, gap: 10, width: dialogWidth(400) }}>
          <Field theme={theme} label="目录" hint={`相对路径以仓库同级目录为基准；也可粘贴绝对路径。将创建于 ${preview}`}>
            <TextInput
              value={folder}
              onChangeText={setFolder}
              placeholder="如 myapp-feature"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus
              style={inputStyle(theme, input)}
            />
          </Field>
          <Field
            theme={theme}
            label="新分支名"
            hint="留空则直接检出下方起点（检出已占用分支会被 git 拒绝）"
          >
            <TextInput
              value={newBranch}
              onChangeText={setNewBranch}
              placeholder="如 feature/login"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme, input)}
            />
          </Field>
          <Field theme={theme} label="起点">
            <TextInput
              value={ref}
              onChangeText={setRef}
              placeholder="HEAD"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme, input)}
            />
          </Field>
          <DialogFooter theme={theme}>
            <DialogButton theme={theme} label="取消" kind="ghost" onPress={() => onOpenChange(false)} />
            <DialogButton
              theme={theme}
              label="添加"
              disabled={!ready}
              onPress={() => {
                onOpenChange(false);
                onAdd(trimmed, newBranch.trim(), ref.trim());
              }}
            />
          </DialogFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}
