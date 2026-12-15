import { useCallback, useEffect, useMemo, useState } from "react";
import { Dimensions, Text, View } from "react-native";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  listZcodeSkillsRpc,
  saveZcodeSkillsRpc,
  type ZcodeSkillSource,
  type ZcodeSkillView,
} from "../shared/zcode-skills";
import { createImmediateSave } from "./immediateSave";
import { Button, EmptyState, KitProvider, Notice, SearchField, Switch, Tag, mono, nums, space, useKit, type } from "./kit";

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

/** A change to the list: the skills as the page shows them now, and what to say once it is stored. */
type Change = { skills: ZcodeSkillView[]; message: string };

/** What the list stands on, when it is not what the session applies; said above the list. */
type Note = { text: string; tone: "info" | "warning" };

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
  const listRpc = useRpc(listZcodeSkillsRpc);
  const saveRpc = useRpc(saveZcodeSkillsRpc);

  const [listing, setListing] = useState<Listing>({ skills: [], pending: false, injected: null, supported: true });
  const [loaded, setLoaded] = useState(false);
  // Why the list could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [polls, setPolls] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc(target);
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

  useEffect(() => {
    if (!listing.pending || polls >= PENDING_POLLS) return;
    const timer = setTimeout(() => {
      setPolls((count) => count + 1);
      void reload();
    }, PENDING_POLL_MS);
    return () => clearTimeout(timer);
  }, [listing.pending, polls, reload]);

  /** Reads the list again; a pending session gets fresh follow-up polls. */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setPolls(0);
    try {
      await reload();
    } finally {
      setRefreshing(false);
    }
  }, [reload]);

  /** Writes the whole list of switched-off skills, showing the result before ZCode confirms it. */
  const saver = useMemo(() => createImmediateSave<Change, Listing>({
    save: async (change) => {
      const result = await saveRpc({
        ...target,
        disabledPaths: change.skills.filter((skill) => !skill.enabled && !skill.projectControlled).map((skill) => skill.path),
      });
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
      setPolls(0);
      setListing(outcome.value);
      toast.show(outcome.value.pending ? `${change.message}，当前会话几秒后生效` : change.message);
    },
  }), [reload, saveRpc, target, toast]);

  const toggle = useCallback((skill: ZcodeSkillView, enabled: boolean) => {
    if (skill.projectControlled || skill.enabled === enabled) return;
    const flip = (skills: ZcodeSkillView[]) => skills.map((entry) => entry.path === skill.path ? { ...entry, enabled } : entry);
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
    const paths = new Set(visible.map((skill) => skill.path));
    const flip = (skills: ZcodeSkillView[]) => skills.map((entry) => paths.has(entry.path) && !entry.projectControlled ? { ...entry, enabled } : entry);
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

  let note: Note | null = null;
  if (listing.injected === false) {
    note = { tone: "warning", text: "这个会话的「注入 Skills」是「Skills 关」，下面的清单不会注入模型；在输入框的 Features 里改成「Skills 开」后恢复" };
  } else if (listing.injected === null && target.sessionId !== undefined) {
    note = { tone: "info", text: "没找到这个会话的 ZCode 连接，显示的是通用清单，不含项目内的 skills" };
  } else if (listing.pending) {
    note = polls >= PENDING_POLLS
      ? { tone: "warning", text: "当前会话仍在使用改动前的清单，重新打开会话后生效" }
      : { tone: "info", text: "正在把改动套用到当前会话，几秒后生效…" };
  }

  // Nothing to search or switch while the list could not be read, or while ZCode has no skills to list: the notice or the empty state says why.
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
            <Button size="sm" label="全部开启" disabled={off === 0 || switchable === 0} onPress={() => setAll(true)} />
            <Button size="sm" label="全部停用" disabled={off === visible.length || switchable === 0} onPress={() => setAll(false)} />
          </View>
        </>
      ) : null}
      {doubled > 0 ? (
        <Notice tone="info">
          {`有 ${doubled} 个 skill 从多个位置加载的是同一份文件，ZCode 会把它给模型多份；这里的开关对所有位置一起生效。要只留一份，删掉多出来的那个位置`}
        </Notice>
      ) : null}
    </>
  );

  const body = (
    <>
      {!loaded ? <Loading /> : null}
      {loaded && !loadFailure && !listing.supported ? (
        <EmptyState icon="TriangleAlert" title="当前 ZCode 不支持 skills 目录" detail="升级 ZCode 后，重新打开这个页面" />
      ) : null}
      {groups.map((group, index) => (
        <View key={group.source} style={{ gap: 2, marginTop: index === 0 ? 0 : space.sm }}>
          <Text style={{ ...type.label, ...nums, color: c.muted, paddingHorizontal: 2, paddingBottom: 2 }}>
            {SOURCE_LABELS[group.source]}（{group.skills.length}）
          </Text>
          {group.skills.map((skill) => (
            <SkillRow key={skill.path} skill={skill} onToggle={toggle} />
          ))}
        </View>
      ))}
      {loaded && !loadFailure && listing.supported && visible.length === 0 ? (
        needle
          ? <EmptyState icon="SearchX" title="没有匹配的 skills" detail="换个词搜，或者清除搜索看全部" />
          : <EmptyState icon="Sparkles" title="没有可用的 skills" detail="把 skill 放进 ~/.agents/skills 或 ~/.zcode/skills 后，重新打开这个页面" />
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

/** One skill: its name, where it lives and what it does, and the switch that offers it to ZCode or not. */
function SkillRow({
  skill,
  onToggle,
}: {
  skill: ZcodeSkillView;
  onToggle(skill: ZcodeSkillView, enabled: boolean): void;
}) {
  const c = useKit();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: 6, paddingHorizontal: 2 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text
            numberOfLines={1}
            style={{ ...type.body, fontWeight: "500", flexShrink: 1, color: skill.enabled ? c.text : c.muted }}
          >
            {skill.name}
          </Text>
          {skill.duplicates.length > 0 ? (
            <Tag tone="warning" label={`加载了 ${skill.duplicates.length + 1} 份`} />
          ) : null}
          {skill.projectControlled ? <Tag tone="warning" label="由项目配置决定" /> : null}
        </View>
        <Text numberOfLines={1} style={{ ...type.small, ...mono, color: c.muted }}>{skill.location}</Text>
        {skill.duplicates.map((copy) => (
          <Text key={copy.path} numberOfLines={1} style={{ ...type.small, color: c.muted }}>
            另从 {copy.location} 加载
          </Text>
        ))}
        {skill.description ? (
          <Text numberOfLines={2} style={{ ...type.small, color: c.muted }}>{skill.description}</Text>
        ) : null}
      </View>
      {/* Named after the skill: the switch itself says whether it is on. */}
      <Switch
        accessibilityLabel={skill.name}
        value={skill.enabled}
        disabled={skill.projectControlled}
        onValueChange={(value) => onToggle(skill, value)}
      />
    </View>
  );
}
