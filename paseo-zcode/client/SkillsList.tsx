import { useCallback, useEffect, useMemo, useState } from "react";
import { Dimensions, Pressable, Switch, Text, View } from "react-native";
import { ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  listZcodeSkillsRpc,
  saveZcodeSkillsRpc,
  type ZcodeSkillSource,
  type ZcodeSkillView,
} from "../shared/zcode-skills";

type Theme = PluginSurfaceProps["theme"];

/** Which skills to list: a session's own, or without one the ones every workspace gets. */
export interface SkillsTarget {
  sessionId?: string;
}

interface Listing {
  skills: ZcodeSkillView[];
  pending: boolean;
  injected: boolean | null;
  supported: boolean;
}

/** The folder each source stands for, in the order the list groups them. */
const SOURCE_LABELS: Record<ZcodeSkillSource, string> = {
  workspace: "当前项目",
  user: "用户目录",
  zcode: "~/.zcode/skills",
  agents: "~/.agents/skills",
  plugin: "ZCode 插件",
};
const SOURCE_ORDER: readonly ZcodeSkillSource[] = ["workspace", "user", "zcode", "agents", "plugin"];

/** ZCode applies a config change to an open session a few seconds later; read again until it has. */
const PENDING_POLL_MS = 2500;
const PENDING_POLLS = 8;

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
  const listRpc = useRpc(listZcodeSkillsRpc);
  const saveRpc = useRpc(saveZcodeSkillsRpc);

  const [listing, setListing] = useState<Listing>({ skills: [], pending: false, injected: null, supported: true });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [polls, setPolls] = useState(0);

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

  useEffect(() => {
    if (!listing.pending || polls >= PENDING_POLLS) return;
    const timer = setTimeout(() => {
      setPolls((count) => count + 1);
      void reload();
    }, PENDING_POLL_MS);
    return () => clearTimeout(timer);
  }, [listing.pending, polls, reload]);

  /** Writes the whole list of switched-off skills, showing the result before ZCode confirms it. */
  const persist = useCallback(async (skills: ZcodeSkillView[], message: string) => {
    const previous = listing.skills;
    setBusy(true);
    setListing((current) => ({ ...current, skills }));
    try {
      const result = await saveRpc({
        ...target,
        disabledPaths: skills.filter((skill) => !skill.enabled && !skill.projectControlled).map((skill) => skill.path),
      });
      if (!result.ok) {
        setListing((current) => ({ ...current, skills: previous }));
        toast.error(`保存失败：${result.error ?? "未知错误"}`);
        return;
      }
      setPolls(0);
      setListing(result);
      setError(null);
      toast.show(result.pending ? `${message}，当前会话几秒后生效` : message);
    } catch (err) {
      setListing((current) => ({ ...current, skills: previous }));
      toast.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [listing.skills, saveRpc, target, toast]);

  const toggle = useCallback((skill: ZcodeSkillView, enabled: boolean) => {
    if (busy || skill.projectControlled || skill.enabled === enabled) return;
    const next = listing.skills.map((entry) => entry.path === skill.path ? { ...entry, enabled } : entry);
    void persist(next, `已${enabled ? "开启" : "停用"} ${skill.name}`);
  }, [busy, listing.skills, persist]);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => listing.skills.filter((skill) => {
    if (!needle) return true;
    return [skill.name, skill.description, skill.location, skill.pluginName ?? "", ...skill.duplicates.map((copy) => copy.location)]
      .some((field) => field.toLowerCase().includes(needle));
  }), [listing.skills, needle]);
  const groups = useMemo(() => SOURCE_ORDER
    .map((source) => ({ source, skills: visible.filter((skill) => skill.source === source) }))
    .filter((group) => group.skills.length > 0), [visible]);
  const off = visible.filter((skill) => !skill.enabled).length;
  const switchable = visible.filter((skill) => !skill.projectControlled).length;
  // A skill ZCode reaches through more than one directory is given to the model once per directory.
  const doubled = visible.filter((skill) => skill.duplicates.length > 0).length;

  const setAll = useCallback((enabled: boolean) => {
    if (busy) return;
    const paths = new Set(visible.map((skill) => skill.path));
    const next = listing.skills.map((entry) => paths.has(entry.path) && !entry.projectControlled ? { ...entry, enabled } : entry);
    const changed = next.filter((entry, index) => entry.enabled !== listing.skills[index].enabled).length;
    if (changed === 0) return;
    void persist(next, `已${enabled ? "开启" : "停用"} ${changed} 个 skills`);
  }, [busy, listing.skills, persist, visible]);

  let hint: string | null = null;
  if (listing.injected === false) {
    hint = "这个会话的「注入 Skills」是「Skills 已关闭」，下面的清单不会注入模型；在输入框里改成「Skills 已开启」后恢复";
  } else if (listing.injected === null && target.sessionId !== undefined) {
    hint = "没找到这个会话的 ZCode 连接，显示的是通用清单，不含项目内的 skills";
  } else if (listing.pending) {
    hint = polls >= PENDING_POLLS
      ? "当前会话仍在使用改动前的清单，重新打开会话后生效"
      : "正在把改动套用到当前会话，几秒后生效…";
  }

  const muted = theme.colors.foregroundMuted;
  const header = (
    <>
      {hint ? (
        <Text style={{ color: listing.pending && polls < PENDING_POLLS ? muted : theme.colors.statusWarning, fontSize: 11, lineHeight: 16 }}>
          {hint}
        </Text>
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
          marginTop: hint ? 8 : 0,
        }}
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginTop: 6 }}>
        <Text numberOfLines={1} style={{ color: muted, fontSize: 11, flex: 1 }}>
          {needle ? `匹配 ${visible.length} 个` : `共 ${visible.length} 个`} · 开启 {visible.length - off} · 停用 {off}
        </Text>
        <TextButton theme={theme} label="全部开启" disabled={busy || off === 0 || switchable === 0} onPress={() => setAll(true)} />
        <TextButton theme={theme} label="全部停用" disabled={busy || off === visible.length || switchable === 0} onPress={() => setAll(false)} />
      </View>
      {doubled > 0 ? (
        <Text style={{ color: muted, fontSize: 11, lineHeight: 16, marginTop: 4 }}>
          有 {doubled} 个 skill 从多个位置加载的是同一份文件，ZCode 会把它给模型多份；这里的开关对所有位置一起生效。要只留一份，删掉多出来的那个位置
        </Text>
      ) : null}
    </>
  );

  const body = (
    <>
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12, paddingVertical: 8 }}>读取失败：{error}</Text>
      ) : null}
      {!listing.supported ? (
        <Text style={{ color: muted, fontSize: 12, paddingVertical: 8 }}>当前 ZCode 不支持 skills 目录，请升级 ZCode</Text>
      ) : null}
      {groups.map((group) => (
        <View key={group.source} style={{ marginTop: 6 }}>
          <Text style={{ color: muted, fontSize: 10.5, paddingHorizontal: 8, paddingBottom: 2 }}>
            {SOURCE_LABELS[group.source]}（{group.skills.length}）
          </Text>
          {group.skills.map((skill) => (
            <SkillRow key={skill.path} theme={theme} skill={skill} busy={busy} onToggle={toggle} />
          ))}
        </View>
      ))}
      {loaded && !error && listing.supported && visible.length === 0 ? (
        <Text style={{ color: muted, fontSize: 12, paddingVertical: 8 }}>{needle ? "没有匹配的 skills" : "没有可用的 skills"}</Text>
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
  skill: ZcodeSkillView;
  busy: boolean;
  onToggle(skill: ZcodeSkillView, enabled: boolean): void;
}) {
  const muted = theme.colors.foregroundMuted;
  return (
    <View
      accessibilityLabel={`${skill.enabled ? "已开启" : "已停用"} ${skill.name}`}
      style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, paddingVertical: 6 }}
    >
      <Switch
        accessibilityLabel={`${skill.enabled ? "停用" : "开启"} ${skill.name}`}
        value={skill.enabled}
        disabled={busy || skill.projectControlled}
        onValueChange={(value) => onToggle(skill, value)}
        trackColor={{ true: theme.colors.accent, false: theme.colors.surface2 }}
        thumbColor={theme.colors.foreground}
      />
      <View style={{ flex: 1, opacity: skill.enabled ? 1 : 0.6 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
            {skill.name}
          </Text>
          {skill.duplicates.length > 0 ? (
            <Text numberOfLines={1} style={{ color: theme.colors.statusWarning, fontSize: 10.5 }}>
              加载了 {skill.duplicates.length + 1} 份
            </Text>
          ) : null}
          {skill.projectControlled ? (
            <Text numberOfLines={1} style={{ color: theme.colors.statusWarning, fontSize: 10.5 }}>
              由项目配置决定
            </Text>
          ) : null}
        </View>
        <Text numberOfLines={1} style={{ color: muted, fontSize: 10.5, marginTop: 2 }}>{skill.location}</Text>
        {skill.duplicates.map((copy) => (
          <Text key={copy.path} numberOfLines={1} style={{ color: muted, fontSize: 10.5, marginTop: 1 }}>
            另从 {copy.location} 加载
          </Text>
        ))}
        {skill.description ? (
          <Text numberOfLines={2} style={{ color: muted, fontSize: 11, lineHeight: 15, marginTop: 2 }}>{skill.description}</Text>
        ) : null}
      </View>
    </View>
  );
}
