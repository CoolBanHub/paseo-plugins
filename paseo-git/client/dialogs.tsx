// The panel's dialogs, on the kit's: each hugs what it holds, keeps its actions
// at the bottom — the way forward on the right, 「取消」 just left of it — and
// takes its colors from the host's theme.
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { Button, DialogFooter, Hoverable, TextField, mono, radius, transition, type, useKit } from "./kit";
import { CheckRow, Dialog } from "./parts";
import { describeDrift, integrateAction, type Integration } from "./integrate";
import type { BranchGap } from "../shared/types";

/** Refs a confirm dialog lists before it only counts the rest. */
const LISTED_ITEMS = 200;

// ---------------------------------------------------------------------------
// confirm
// ---------------------------------------------------------------------------

/**
 * Asks before an operation that takes something away, and holds the options
 * such an operation comes with: the refs it removes, a tick to force it, a
 * tick to reach the remote too. That is why it is a dialog and not a button
 * that asks twice.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  message,
  detail,
  items,
  mono: isMono,
  confirmLabel = "确认",
  forceLabel,
  also,
  danger = false,
  onConfirm,
}: {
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
  const c = useKit();
  const [force, setForce] = useState(false);
  const [alsoOn, setAlsoOn] = useState(false);
  useEffect(() => {
    if (open) {
      setForce(false);
      setAlsoOn(also?.checked ?? false);
    }
  }, [open, also?.checked]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      icon={danger ? "TriangleAlert" : "Check"}
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone={danger ? "danger" : "primary"}
            label={confirmLabel}
            onPress={() => {
              onOpenChange(false);
              onConfirm(force, alsoOn);
            }}
          />
        </DialogFooter>
      )}
    >
      <View style={{ gap: 12 }}>
        <Text style={{ ...type.body, color: c.text }}>{message}</Text>
        {detail ? (
          <Text numberOfLines={3} style={{ ...type.small, ...(isMono ? mono : null), color: c.muted }}>
            {detail}
          </Text>
        ) : null}

        {items && items.length > 0 ? (
          <>
            <ScrollView style={{ maxHeight: 190 }} nestedScrollEnabled>
              <View style={{ gap: 2, padding: 8, borderRadius: radius.control, borderWidth: 1, borderColor: c.line, backgroundColor: c.sunken }}>
                {items.slice(0, LISTED_ITEMS).map((item) => (
                  <Text key={item} numberOfLines={1} style={{ ...type.body, ...mono, color: c.text }}>
                    {item}
                  </Text>
                ))}
              </View>
            </ScrollView>
            {items.length > LISTED_ITEMS ? (
              <Text style={{ ...type.small, color: c.muted }}>
                只列出前 {LISTED_ITEMS} 个，共 {items.length} 个
              </Text>
            ) : null}
          </>
        ) : null}

        {forceLabel ? <CheckRow label={forceLabel} checked={force} onChange={setForce} danger /> : null}
        {also ? <CheckRow label={also.label} hint={also.hint} checked={alsoOn} onChange={setAlsoOn} /> : null}
      </View>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// integrate the remote commits: a refused push, or a pull that cannot fast-forward
// ---------------------------------------------------------------------------

/** One selectable way to integrate the remote commits; the whole row is the tap target. */
function ChoiceRow({
  selected,
  onSelect,
  label,
  hint,
}: {
  selected: boolean;
  onSelect: () => void;
  label: string;
  hint: string;
}) {
  const c = useKit();
  return (
    <Hoverable
      accessibilityRole="radio"
      accessibilityLabel={label}
      aria-checked={selected}
      onPress={onSelect}
      style={({ hovered }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: radius.control,
        borderWidth: 1,
        ...transition,
        borderColor: selected ? c.accent : hovered ? c.lineStrong : c.line,
        backgroundColor: selected ? c.selectedWash : "transparent",
      })}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 8,
          borderWidth: 1,
          alignItems: "center",
          justifyContent: "center",
          borderColor: selected ? c.accent : c.lineStrong,
        }}
      >
        {selected ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.brand }} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ ...type.body, fontWeight: selected ? "600" : "400", color: c.text }}>{label}</Text>
        <Text numberOfLines={2} style={{ ...type.small, color: c.muted }}>
          {hint}
        </Text>
      </View>
    </Hoverable>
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
  open,
  onOpenChange,
  gap,
  pushAfter,
  onIntegrate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How far the branch and its upstream drifted; the way to close it is the user's call. */
  gap: BranchGap | null;
  /** A refused push is waiting: it follows the integration. */
  pushAfter: boolean;
  onIntegrate: (strategy: Integration) => void;
}) {
  const c = useKit();
  const [choice, setChoice] = useState<Integration>("merge");
  useEffect(() => {
    // Preselect what a plain `git pull` would do on this branch.
    if (open && gap) setChoice(gap.pullRebase ? "rebase" : "merge");
  }, [open, gap]);

  const copy = gap ? describeDrift(gap, pushAfter) : null;
  const action = gap ? integrateAction(gap, pushAfter, choice) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={copy?.title ?? ""}
      icon="TriangleAlert"
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            label={action?.label ?? ""}
            onPress={() => {
              onOpenChange(false);
              if (action) onIntegrate(action.strategy);
            }}
          />
        </DialogFooter>
      )}
    >
      <View style={{ gap: 12 }}>
        <Text style={{ ...type.body, color: c.text }}>{copy?.message}</Text>
        {(gap?.ahead ?? 0) > 0 ? (
          <View style={{ gap: 8 }}>
            <ChoiceRow
              selected={choice === "rebase"}
              onSelect={() => setChoice("rebase")}
              label="变基"
              hint="git pull --rebase：本地提交接到远端提交之后，历史保持线性"
            />
            <ChoiceRow
              selected={choice === "merge"}
              onSelect={() => setChoice("merge")}
              label="合并"
              hint="git pull --no-rebase：保留两边的提交，另生成一个合并提交"
            />
            <Text style={{ ...type.small, color: c.muted }}>有未提交的改动时会先自动贮藏，完成后恢复。</Text>
          </View>
        ) : null}
      </View>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// branch create
// ---------------------------------------------------------------------------

export function BranchCreateDialog({
  open,
  onOpenChange,
  defaultStartPoint = "HEAD",
  onCreate,
}: {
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

  const trimmed = name.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="新建分支"
      icon="GitBranch"
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            label="创建"
            disabled={!ready}
            onPress={() => {
              onOpenChange(false);
              onCreate(trimmed, startPoint.trim() || "HEAD", checkout);
            }}
          />
        </DialogFooter>
      )}
    >
      <TextField label="分支名" mono value={name} onChangeText={setName} placeholder="如 feature/login" autoFocus />
      <TextField label="起点" hint="分支或提交，默认当前 HEAD" mono value={startPoint} onChangeText={setStartPoint} placeholder="HEAD" />
      <CheckRow label="创建后检出该分支" checked={checkout} onChange={setCheckout} />
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// tag create
// ---------------------------------------------------------------------------

export function TagCreateDialog({
  open,
  onOpenChange,
  defaultRef,
  onCreate,
}: {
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

  const trimmed = name.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="新建标签"
      icon="Tag"
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            label="创建"
            disabled={!ready}
            onPress={() => {
              onOpenChange(false);
              onCreate(trimmed, ref.trim() || "HEAD", message.trim());
            }}
          />
        </DialogFooter>
      )}
    >
      <TextField label="标签名" mono value={name} onChangeText={setName} placeholder="如 v1.2.0" autoFocus />
      <TextField label="目标" hint="分支、标签或提交，默认当前 HEAD" mono value={ref} onChangeText={setRef} placeholder="HEAD" />
      <TextField label="说明" hint="留空创建轻量标签；填写则创建附注标签" value={message} onChangeText={setMessage} placeholder="发布说明…" />
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// text input (rename etc.)
// ---------------------------------------------------------------------------

export function TextInputDialog({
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

  const trimmed = value.trim();
  const ready = trimmed.length > 0 && !trimmed.startsWith("-");

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      icon={icon}
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            label={confirmLabel}
            disabled={!ready}
            onPress={() => {
              onOpenChange(false);
              onConfirm(trimmed);
            }}
          />
        </DialogFooter>
      )}
    >
      <TextField label={label} hint={hint} mono value={value} onChangeText={setValue} placeholder={placeholder} autoFocus />
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// worktree add
// ---------------------------------------------------------------------------

export function WorktreeAddDialog({
  open,
  onOpenChange,
  parentDir,
  onAdd,
}: {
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

  const trimmed = folder.trim();
  const ready = trimmed.length > 0 && !trimmed.includes("..");
  const preview = ready ? `${parentDir}/${trimmed.replace(/\/+$/, "")}` : `${parentDir}/…`;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="添加 Worktree"
      icon="Split"
      footer={(close) => (
        <DialogFooter>
          <Button tone="ghost" label="取消" onPress={close} />
          <Button
            tone="primary"
            label="添加"
            disabled={!ready}
            onPress={() => {
              onOpenChange(false);
              onAdd(trimmed, newBranch.trim(), ref.trim());
            }}
          />
        </DialogFooter>
      )}
    >
      <TextField
        label="目录"
        hint={`相对路径以仓库同级目录为基准；也可粘贴绝对路径。将创建于 ${preview}`}
        value={folder}
        onChangeText={setFolder}
        placeholder="如 myapp-feature"
        autoFocus
      />
      <TextField
        label="新分支名"
        hint="留空则直接检出下方起点（检出已占用分支会被 git 拒绝）"
        mono
        value={newBranch}
        onChangeText={setNewBranch}
        placeholder="如 feature/login"
      />
      <TextField label="起点" mono value={ref} onChangeText={setRef} placeholder="HEAD" />
    </Dialog>
  );
}
