import { useCallback, useEffect, useMemo, useState } from "react";
import { Dimensions, Text, View } from "react-native";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { listDshSkillsRpc, saveDshSkillsRpc, type DshSkillView } from "../shared/dsh-skills";
import { createImmediateSave } from "./immediateSave";
import { Button, EmptyState, KitProvider, Notice, SearchField, Switch, Tag, mono, nums, space, useKit, type } from "./kit";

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

/** A change to the list: the skills as the page shows them now, and what to say once it is stored. */
type Change = { skills: DshSkillView[]; message: string };

/** What the list stands on, when it is not what the session's dsh resolves now; said above the list. */
type Note = { text: string; tone: "info" | "warning" };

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
export function SkillsList(props: {
  theme: Theme;
  target: SkillsTarget;
  /** Inside a dialog the rows scroll on their own, under a search box that stays put. */
  dialog?: boolean;
}) {
  return (
    <KitProvider theme={props.theme}>
      <SkillsPane {...props} />
    </KitProvider>
  );
}

function SkillsPane({ target, dialog = false }: { target: SkillsTarget; dialog?: boolean }) {
  const c = useKit();
  const toast = useToast();
  const listRpc = useRpc(listDshSkillsRpc);
  const saveRpc = useRpc(saveDshSkillsRpc);

  const [listing, setListing] = useState<Listing>({ skills: [], injected: null, supported: true, live: false });
  const [loaded, setLoaded] = useState(false);
  // Why the list could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const reload = useCallback(async (refresh = false) => {
    try {
      const result = await listRpc(refresh ? { ...target, refresh } : target);
      if (result.ok) {
        setListing(result);
        setLoadFailure(null);
      } else {
        setLoadFailure(result.error ?? "未知错误");
      }
    } catch (err) {
      setLoadFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [listRpc, target]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Reads the list again; a settings-screen list also asks the live sessions for their skills. */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await reload(true);
    } finally {
      setRefreshing(false);
    }
  }, [reload]);

  /** Writes the whole switched-off list, showing the result before dsh confirms it. */
  const saver = useMemo(() => createImmediateSave<Change, Listing>({
    save: async (change) => {
      const result = await saveRpc({ ...target, disabled: change.skills.filter((skill) => !skill.enabled).map((skill) => skill.name) });
      if (!result.ok) throw new Error(result.error ?? "未知错误");
      return result;
    },
    settled: (outcome, change) => {
      if (!outcome.ok) {
        // The page goes back to what is really stored.
        setSaveFailure(outcome.error);
        void reload();
        return;
      }
      setSaveFailure(null);
      setListing(outcome.value);
      toast.show(change.message);
    },
  }), [reload, saveRpc, target, toast]);

  const toggle = useCallback((skill: DshSkillView, enabled: boolean) => {
    if (skill.enabled === enabled) return;
    // A skill switched off comes back from dsh as not offered to the model; switched on here, it is shown as offered until the reply says otherwise.
    const flip = (skills: DshSkillView[]) => skills.map((entry) => entry.name === skill.name ? { ...entry, enabled, active: enabled } : entry);
    setListing((current) => ({ ...current, skills: flip(current.skills) }));
    // Made on top of a change not stored yet, when there is one: switches pressed in a row all count.
    saver.ask((latest) => ({
      skills: flip(latest?.skills ?? listing.skills),
      message: `已${enabled ? "开启" : "停用"} ${skill.name}`,
    }));
  }, [listing.skills, saver]);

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
    const names = new Set(visible.map((skill) => skill.name));
    const flip = (skills: DshSkillView[]) => skills.map((entry) => names.has(entry.name) && (enabled || !entry.enabled || entry.active) ? { ...entry, enabled, active: enabled } : entry);
    // Whether there is anything to switch, counted on what the page shows now.
    const changedNow = flip(listing.skills).some((entry, index) => entry.enabled !== listing.skills[index].enabled);
    if (!changedNow) return;
    setListing((current) => ({ ...current, skills: flip(current.skills) }));
    // Made on top of a change not stored yet, when there is one: what was pressed before still counts.
    saver.ask((latest) => {
      const base = latest?.skills ?? listing.skills;
      const next = flip(base);
      const changed = next.filter((entry, index) => entry.enabled !== base[index].enabled).length;
      // Nothing left to switch on top of the change waiting: that one stands as it is.
      if (changed === 0 && latest) return latest;
      return { skills: next, message: `已${enabled ? "开启" : "停用"} ${changed} 个 skills` };
    });
  }, [listing.skills, saver, visible]);

  // What the list stands on, when it is not what the session's dsh resolves now.
  // A session that injects no skills is told above the list; the others only say how the list was read.
  let note: Note | null = null;
  if (listing.injected === false) {
    note = { tone: "warning", text: "这个会话的「注入 Skills」是「Skills 关」，下面的清单不会注入模型；在输入框的 Features 里改成「Skills 开」后恢复" };
  } else if (!listing.live && listing.injected !== null && target.sessionId !== undefined) {
    note = { tone: "info", text: "这个会话的 dsh 当前没有在运行，显示的是它上次运行时的 skills；改动会保存，下次运行时套用" };
  } else if (listing.injected === null && target.sessionId !== undefined) {
    note = { tone: "info", text: "这个会话的 dsh 还没有上报过 skills，显示的是其他会话上报的；给它发一条消息后就是它自己的清单" };
  }

  let empty: { icon: string; title: string; detail: string } | null = null;
  if (needle) {
    empty = { icon: "SearchX", title: "没有匹配的 skills", detail: "换个词搜，或者清除搜索看全部" };
  } else if (!listing.supported) {
    empty = { icon: "CircleOff", title: "没有可注入的 skills", detail: "这个会话的 dsh 没有提供 Skill 工具" };
  } else if (target.sessionId === undefined && listing.injected === null) {
    empty = { icon: "Sparkles", title: "还没有 dsh 会话上报过 skills", detail: "打开一个 dsh 会话后，这里会显示它上报的清单" };
  } else {
    empty = { icon: "Sparkles", title: "没有可用的 skills", detail: "dsh 解析到 skills 后，这里会显示它们" };
  }

  // Nothing to search or switch while the list could not be read, or while the session's dsh has no skills to inject: the notice or the empty state says why.
  const toolbar = listing.supported && (listing.skills.length > 0 || !loadFailure);

  const header = (
    <>
      {note ? <Notice tone={note.tone}>{note.text}</Notice> : null}
      {loadFailure ? (
        <Notice
          tone="danger"
          action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}
        >
          {`读取失败：${loadFailure}`}
        </Notice>
      ) : null}
      {saveFailure ? <Notice tone="danger">{`保存失败：${saveFailure}`}</Notice> : null}
      {toolbar ? (
        <>
          {/* The list's own read action sits with the search box, leaving the count line to the bulk switches. */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <SearchField
                value={query}
                onChange={setQuery}
                placeholder="搜索 skills…"
                label="搜索 skills"
                autoFocus={dialog}
              />
            </View>
            <Button
              size="sm"
              icon="RefreshCw"
              label="刷新"
              busy={refreshing}
              disabled={!loaded}
              onPress={() => { void refresh(); }}
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {loaded ? (
              <Text numberOfLines={1} style={{ ...type.small, ...nums, color: c.muted, flex: 1 }}>
                {needle ? `匹配 ${visible.length} 个` : `共 ${visible.length} 个`} · 开启 {visible.length - off} · 停用 {off}
              </Text>
            ) : <View style={{ flex: 1 }} />}
            <Button size="sm" label="全部开启" disabled={off === 0} onPress={() => setAll(true)} />
            <Button size="sm" label="全部停用" disabled={off === visible.length || switchable === 0} onPress={() => setAll(false)} />
          </View>
        </>
      ) : null}
    </>
  );

  const body = (
    <>
      {!loaded ? <Loading /> : null}
      {groups.map((group, index) => (
        <View key={group.source} style={{ gap: 2, marginTop: index === 0 ? 0 : space.sm }}>
          <Text style={{ ...type.label, ...nums, color: c.muted, paddingHorizontal: 2, paddingBottom: 2 }}>
            {SOURCE_LABELS[group.source] ?? group.source}（{group.skills.length}）
          </Text>
          {group.skills.map((skill) => (
            <SkillRow key={skill.name} skill={skill} onToggle={toggle} />
          ))}
        </View>
      ))}
      {loaded && !loadFailure && visible.length === 0 ? (
        <EmptyState icon={empty.icon} title={empty.title} detail={empty.detail} />
      ) : null}
    </>
  );

  if (!dialog) {
    return (
      <View style={{ gap: 8, marginTop: 6 }}>
        {header}
        {body}
      </View>
    );
  }
  // The list takes the dialog's width, whatever the host makes it (it drew 640 into a 520-wide
  // dialog before, and both sides were cut off). The rows get a height of their own: a dialog's
  // body has no fixed height for them to fill.
  const screen = Dimensions.get("window");
  return (
    <View style={{ alignSelf: "stretch", gap: 8 }}>
      {header}
      <ScrollView
        style={{ maxHeight: Math.max(200, Math.round(screen.height * 0.6)) }}
        contentContainerStyle={{ paddingBottom: 6 }}
      >
        {body}
      </ScrollView>
    </View>
  );
}

/** One skill: its name, where it lives and what it does, and the switch that offers it to dsh or not. */
function SkillRow({
  skill,
  onToggle,
}: {
  skill: DshSkillView;
  onToggle(skill: DshSkillView, enabled: boolean): void;
}) {
  const c = useKit();
  // Switched on in the list, but dsh itself keeps it from the model: nothing a switch can change.
  const kept = skill.enabled && !skill.active;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: 6, paddingHorizontal: 2 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text
            numberOfLines={1}
            style={{ ...type.body, fontWeight: "500", flexShrink: 1, color: skill.active ? c.text : c.muted }}
          >
            {skill.name}
          </Text>
          {kept ? <Tag tone="warning" label="dsh 自身未向模型提供" /> : null}
        </View>
        {skill.location ? (
          <Text numberOfLines={1} style={{ ...type.small, ...mono, color: c.muted }}>{skill.location}</Text>
        ) : null}
        {skill.description ? (
          <Text numberOfLines={2} style={{ ...type.small, color: c.muted }}>{skill.description}</Text>
        ) : null}
      </View>
      {/* Named after the skill: the switch itself says whether it is on. */}
      <Switch
        accessibilityLabel={skill.name}
        value={skill.enabled}
        disabled={kept}
        onValueChange={(value) => onToggle(skill, value)}
      />
    </View>
  );
}
