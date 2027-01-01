import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_SETTINGS,
  listGenerativeUiSettingsRpc,
  saveGenerativeUiSettingsRpc,
  type GenerativeUiSettings,
} from "../shared/settings";
import { forgetSettings } from "./clientSettings";
import { createImmediateSave } from "./immediateSave";
import { Button, KitProvider, Notice, space } from "./kit";

/** What a change is: the switches as the page shows them now, and what to say once they are stored. */
type Change = GenerativeUiSettings & { message: string };

/** The page's three rows: the switch, what each position means, and what the toast says when it moves. */
const ROWS: ReadonlyArray<{
  key: keyof GenerativeUiSettings;
  label: string;
  on: string;
  off: string;
  onMessage: string;
  offMessage: string;
}> = [
  {
    key: "injectPrompt",
    label: "告诉会话这种写法",
    on: "已开启：之后打开的会话知道可以写 paseo-ui 代码块",
    off: "已关闭：会话不知道这种写法，已有的回复照常显示界面",
    onMessage: "已开启：之后打开的会话可以画生成式界面",
    offMessage: "已关闭：之后打开的会话不再被告知这种写法",
  },
  {
    key: "allowCdn",
    label: "允许从 CDN 加载脚本库",
    on: "已开启：界面可以从 jsdelivr、unpkg、cdnjs、esm.sh 加载图表库",
    off: "已关闭：界面只能用自己内联的 HTML、CSS、JS",
    onMessage: "已开启：界面可以从 CDN 加载脚本库",
    offMessage: "已关闭：界面只能用内联的脚本",
  },
  {
    key: "confirmFollowUp",
    label: "发送前确认",
    on: "已开启：界面发起的追问先给你看，确认后才发给智能体",
    off: "已关闭：界面发起的追问直接发给智能体",
    onMessage: "已开启：界面发起的追问发送前先确认",
    offMessage: "已关闭：界面发起的追问直接发送",
  },
];

/**
 * The plugin's Settings page: whether sessions are told about the `paseo-ui`
 * fence, whether widgets may load libraries from the CDN list, and whether a
 * widget's follow-up is confirmed before it is sent. A switch is saved as
 * soon as it moves and applies to the next widget drawn or session opened.
 *
 * The page is drawn with the host's own settings card and rows, so it reads
 * as part of the Settings it sits in.
 */
export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listGenerativeUiSettingsRpc);
  const saveRpc = useRpc(saveGenerativeUiSettingsRpc);

  const [settings, setSettings] = useState<GenerativeUiSettings>({ ...DEFAULT_SETTINGS });
  const [loaded, setLoaded] = useState(false);
  // Why the settings could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok) {
        setSettings(result.settings);
        setLoadFailure(null);
      } else {
        setLoadFailure(result.error ?? "未知错误");
      }
    } catch (err) {
      setLoadFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [listRpc]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const saver = useMemo(() => createImmediateSave<Change, GenerativeUiSettings>({
    save: async (change) => {
      const { message: _message, ...switches } = change;
      const result = await saveRpc(switches);
      if (!result.ok) throw new Error(result.error ?? "未知错误");
      // A widget drawn from now on reads the switches again.
      forgetSettings();
      return result.settings;
    },
    settled: (outcome, change) => {
      if (!outcome.ok) {
        // The page goes back to what is really stored.
        setSaveFailure(outcome.error);
        void reload();
        return;
      }
      setSaveFailure(null);
      setSettings(outcome.value);
      toast.show(change.message);
    },
  }), [reload, saveRpc, toast]);

  const toggle = useCallback((key: keyof GenerativeUiSettings, value: boolean) => {
    const row = ROWS.find((candidate) => candidate.key === key);
    if (!row) return;
    setSettings((current) => ({ ...current, [key]: value }));
    saver.ask((latest) => ({
      ...(latest ?? settings),
      [key]: value,
      message: value ? row.onMessage : row.offMessage,
    }));
  }, [saver, settings]);

  return (
    <SettingsSection
      title="生成式 UI"
      info="智能体在回复里写一个 paseo-ui 代码块，这里就把它画成可交互的界面：图表、模拟器、对比、界面草稿。界面上的操作可以变成给智能体的消息"
    >
      <KitProvider theme={theme}>
        <View style={{ gap: space.sm, marginTop: space.xs }}>
          {loadFailure ? (
            <Notice tone="danger" action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}>
              {`读取设置失败：${loadFailure}`}
            </Notice>
          ) : null}
          {saveFailure ? (
            <Notice tone="danger" action={<Button size="sm" label="重新读取" onPress={() => { void reload(); }} />}>
              {`保存失败：${saveFailure}`}
            </Notice>
          ) : null}
          {!loaded ? (
            <Loading />
          ) : (
            <SettingsCard>
              {ROWS.map((row) => (
                <SettingsSwitch
                  key={row.key}
                  label={row.label}
                  hint={settings[row.key] ? row.on : row.off}
                  value={settings[row.key]}
                  onValueChange={(value) => toggle(row.key, value)}
                />
              ))}
            </SettingsCard>
          )}
        </View>
      </KitProvider>
    </SettingsSection>
  );
}
