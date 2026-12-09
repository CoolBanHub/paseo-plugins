import { useCallback, useEffect, useMemo, useState } from "react";
import { Dimensions, Pressable, Switch, Text, View } from "react-native";
import { ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { listDshSkillsRpc, saveDshSkillsRpc, type DshSkillView } from "../shared/dsh-skills";

type Theme = PluginSurfaceProps["theme"];

/** Which skills to list: a session's own, or without one the ones dsh sessions have reported. */
export interface SkillsTarget {
  sessionId?: string;
}

interface Listing {
  skills: DshSkillView[];
  injected: boolean | null;
  supported: boolean;
  live: boolean;
}

/** Where dsh loads a skill from, in the order the list groups it; a source not named shows as itself. */
const SOURCE_LABELS: Record<string, string> = {
  "project-agents": "项目 .agents/skills",
  "project-dsh": "项目 .dsh/skills",
  "user-agents": "~/.agents/skills",
  "user-dsh": "~/.dsh/skills",
  custom: "自定义",
  bundled: "dsh 内置",
  runtime: "运行时",
  "": "来源未知",
};
const SOURCE_ORDER: readonly string[] = ["project-agents", "project-dsh", "user-agents", "user-dsh", "custom", "bundled", "runtime", ""];

/** The list of a composer's Skills dialog, and of the settings screen. */
export function SkillsList({
  theme,
  target,
  dialog = false,
}: {
  theme: Theme;
  target: SkillsTarget;
  /** Inside a dialog the rows scroll on their own, under a search box that stays put. */
  dialog?: boolean;
}) {
  const toast = useToast();
  const listRpc = useRpc(listDshSkillsRpc);
  const saveRpc = useRpc(saveDshSkillsRpc);

  const [listing, setListing] = useState<Listing>({ skills: [], injected: null, supported: true, live: false });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");

  const reload = useCallback(async () => {
    try {
      const result = await listRpc(target);
      if (result.ok) {
        setListing(result);
        setError(null);
      } else {
        setError(result.error ?? "未知错误");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [listRpc, target]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Writes the whole switched-off list, showing the result before dsh confirms it. */
  const persist = useCallback(async (skills: DshSkillView[], message: string) => {
    const previous = listing.skills;
    setBusy(true);
    setListing((current) => ({ ...current, skills }));
    try {
      const result = await saveRpc({ ...target, disabled: skills.filter((skill) => !skill.enabled).map((skill) => skill.name) });
      if (!result.ok) {
        setListing((current) => ({ ...current, skills: previous }));
        toast.error(`保存失败：${result.error ?? "未知错误"}`);
        return;
      }
      setListing(result);
      setError(null);
      toast.show(message);
    } catch (err) {
      setListing((current) => ({ ...current, skills: previous }));
      toast.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [listing.skills, saveRpc, target, toast]);

  const toggle = useCallback((skill: DshSkillView, enabled: boolean) => {
    if (busy || skill.enabled === enabled) return;
    const next = listing.skills.map((entry) => entry.name === skill.name ? { ...entry, enabled } : entry);
    void persist(next, `已${enabled ? "开启" : "停用"} ${skill.name}`);
  }, [busy, listing.skills, persist]);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => listing.skills.filter((skill) => {
    if (!needle) return true;
    return [skill.name, skill.description, skill.location, skill.source].some((field) => field.toLowerCase().includes(needle));
  }), [listing.skills, needle]);
  const groups = useMemo(() => {
    const sources = [...SOURCE_ORDER, ...[...new Set(visible.map((skill) => skill.source))].filter((source) => !SOURCE_ORDER.includes(source))];
    return sources
      .map((source) => ({ source, skills: visible.filter((skill) => skill.source === source) }))
      .filter((group) => group.skills.length > 0);
  }, [visible]);
  const off = visible.filter((skill) => !skill.enabled).length;
  // A skill dsh itself keeps from the model cannot be switched, on or off, to any effect.
  const switchable = visible.filter((skill) => !skill.enabled || skill.active).length;

  const setAll = useCallback((enabled: boolean) => {
    if (busy) return;
    const names = new Set(visible.map((skill) => skill.name));
    const next = listing.skills.map((entry) => names.has(entry.name) && (enabled || !entry.enabled || entry.active) ? { ...entry, enabled } : entry);
    const changed = next.filter((entry, index) => entry.enabled !== listing.skills[index].enabled).length;
    if (changed === 0) return;
    void persist(next, `已${enabled ? "开启" : "停用"} ${changed} 个 skills`);
  }, [busy, listing.skills, persist, visible]);

  // What the list stands on, when it is not what the session's dsh resolves now.
  // The first two say the list is not the session's to change; the others only how it was read.
  let note: { text: string; warning: boolean } | null = null;
  if (listing.injected === false) {
    note = { text: "这个会话的「注入 Skills」是「Skills 已关闭」，下面的清单不会注入模型；在输入框里改成「Skills 已开启」后恢复", warning: true };
  } else if (!listing.supported) {
    note = { text: "这个会话的 dsh 没有提供 Skill 工具，没有可注入的 skills", warning: true };
  } else if (!listing.live && listing.injected !== null && target.sessionId !== undefined) {
    note = { text: "这个会话的 dsh 当前没有在运行，显示的是它上次运行时的 skills；改动会保存，下次运行时套用", warning: false };
  } else if (listing.injected === null && target.sessionId !== undefined) {
    note = { text: "这个会话的 dsh 还没有上报过 skills，显示的是其他会话上报的；给它发一条消息后就是它自己的清单", warning: false };
  }

  const muted = theme.colors.foregroundMuted;
  const header = (
    <>
      {note ? (
        <Text style={{ color: note.warning ? theme.colors.statusWarning : muted, fontSize: 11, lineHeight: 16 }}>{note.text}</Text>
      ) : null}
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="搜索 skills…"
        placeholderTextColor={muted}
        accessibilityLabel="搜索 skills"
        style={{
          color: theme.colors.foreground,
          fontSize: 12.5,
          backgroundColor: theme.colors.surface1,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          paddingHorizontal: 8,
          paddingVertical: 6,
          marginTop: note ? 8 : 0,
        }}
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginTop: 6 }}>
        <Text numberOfLines={1} style={{ color: muted, fontSize: 11, flex: 1 }}>
          {needle ? `匹配 ${visible.length} 个` : `共 ${visible.length} 个`} · 开启 {visible.length - off} · 停用 {off}
        </Text>
        <TextButton theme={theme} label="全部开启" disabled={busy || off === 0} onPress={() => setAll(true)} />
        <TextButton theme={theme} label="全部停用" disabled={busy || off === visible.length || switchable === 0} onPress={() => setAll(false)} />
      </View>
    </>
  );

  const body = (
    <>
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12, paddingVertical: 8 }}>读取失败：{error}</Text>
      ) : null}
      {groups.map((group) => (
        <View key={group.source} style={{ marginTop: 6 }}>
          <Text style={{ color: muted, fontSize: 10.5, paddingHorizontal: 8, paddingBottom: 2 }}>
            {SOURCE_LABELS[group.source] ?? group.source}（{group.skills.length}）
          </Text>
          {group.skills.map((skill) => (
            <SkillRow key={skill.name} theme={theme} skill={skill} busy={busy} onToggle={toggle} />
          ))}
        </View>
      ))}
      {loaded && !error && visible.length === 0 ? (
        <Text style={{ color: muted, fontSize: 12, paddingVertical: 8 }}>
          {needle ? "没有匹配的 skills" : target.sessionId === undefined && listing.injected === null
            ? "还没有 dsh 会话上报过 skills：打开一个 dsh 会话后，这里会显示它的清单"
            : "没有可用的 skills"}
        </Text>
      ) : null}
    </>
  );

  if (!dialog) {
    return (
      <View style={{ marginTop: 6 }}>
        {header}
        {body}
      </View>
    );
  }
  // The rows get a height of their own: a dialog's body has no fixed height for them to fill.
  const screen = Dimensions.get("window");
  return (
    <View style={{ width: Math.max(240, Math.min(640, screen.width - 28)) }}>
      {header}
      <ScrollView
        style={{ marginTop: 4, maxHeight: Math.max(200, Math.round(screen.height * 0.6)) }}
        contentContainerStyle={{ paddingBottom: 6 }}
      >
        {body}
      </ScrollView>
    </View>
  );
}

function TextButton({ theme, label, disabled, onPress }: { theme: Theme; label: string; disabled: boolean; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 5,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>{label}</Text>
    </Pressable>
  );
}

function SkillRow({
  theme,
  skill,
  busy,
  onToggle,
}: {
  theme: Theme;
  skill: DshSkillView;
  busy: boolean;
  onToggle(skill: DshSkillView, enabled: boolean): void;
}) {
  const muted = theme.colors.foregroundMuted;
  // Switched on in the list, but dsh itself keeps it from the model: nothing a switch can change.
  const kept = skill.enabled && !skill.active;
  return (
    <View
      accessibilityLabel={`${skill.enabled ? "已开启" : "已停用"} ${skill.name}`}
      style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, paddingVertical: 6 }}
    >
      <Switch
        accessibilityLabel={`${skill.enabled ? "停用" : "开启"} ${skill.name}`}
        value={skill.enabled}
        disabled={busy || kept}
        onValueChange={(value) => onToggle(skill, value)}
        trackColor={{ true: theme.colors.accent, false: theme.colors.surface2 }}
        thumbColor={theme.colors.foreground}
      />
      <View style={{ flex: 1, opacity: skill.active ? 1 : 0.6 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
            {skill.name}
          </Text>
          {kept ? <Text numberOfLines={1} style={{ color: theme.colors.statusWarning, fontSize: 10.5 }}>dsh 自身未向模型提供</Text> : null}
        </View>
        <Text numberOfLines={1} style={{ color: muted, fontSize: 10.5, marginTop: 2 }}>{skill.location}</Text>
        {skill.description ? (
          <Text numberOfLines={2} style={{ color: muted, fontSize: 11, lineHeight: 15, marginTop: 2 }}>{skill.description}</Text>
        ) : null}
      </View>
    </View>
  );
}
