import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  checkTokenUsageRpc,
  listTokenUsageSettingsRpc,
  saveTokenUsageSettingsRpc,
  type TokenUsageSettings,
} from "../shared/settings";
import { createImmediateSave } from "./immediateSave";
import { Button, KitProvider, Notice, space } from "./kit";

type Switches = Pick<TokenUsageSettings, "claude" | "codex">;
/** What a change is: the switches as the page shows them now, and what to say once they are stored. */
type Change = Switches & { message: string };

const SHOWN: Record<keyof Switches, string> = { claude: "Claude Code", codex: "Codex" };

function switchesOf(settings: TokenUsageSettings): Switches {
  return { claude: settings.claude, codex: settings.codex };
}

/**
 * The plugin's Settings page: whether Claude Code sessions and Codex
 * sessions get token usage rows, and why they cannot on this host when they
 * cannot. A switch is saved as soon as it moves and applies to the next
 * session opened.
 *
 * The page is drawn with the host's own settings card and rows, so it reads
 * as part of the Settings it sits in.
 */
export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listTokenUsageSettingsRpc);
  const saveRpc = useRpc(saveTokenUsageSettingsRpc);
  const checkRpc = useRpc(checkTokenUsageRpc);

  const [settings, setSettings] = useState<TokenUsageSettings>({ claude: true, codex: true, unavailable: null });
  const [loaded, setLoaded] = useState(false);
  // Why the settings could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  // Whether the start-up checks are being run again, and why that could not be done.
  const [checking, setChecking] = useState(false);
  const [checkFailure, setCheckFailure] = useState<string | null>(null);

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

  /** Runs the start-up checks again, for once what they depend on has changed: no reload of the plugin. */
  const recheck = useCallback(async () => {
    setChecking(true);
    try {
      const result = await checkRpc({});
      if (result.ok) {
        setSettings(result.settings);
        setCheckFailure(null);
      } else {
        setCheckFailure(result.error ?? "未知错误");
      }
    } catch (err) {
      setCheckFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [checkRpc]);

  const saver = useMemo(() => createImmediateSave<Change, TokenUsageSettings>({
    save: async (change) => {
      const result = await saveRpc({ claude: change.claude, codex: change.codex });
      if (!result.ok) throw new Error(result.error ?? "未知错误");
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

  const toggle = useCallback((provider: keyof Switches, value: boolean) => {
    const name = SHOWN[provider];
    setSettings((current) => ({ ...current, [provider]: value }));
    saver.ask((latest) => ({
      ...(latest ?? switchesOf(settings)),
      [provider]: value,
      message: value
        ? `已开启：之后打开的 ${name} 会话会显示 Token 用量`
        : `已关闭：${name} 会话不再显示 Token 用量`,
    }));
  }, [saver, settings]);

  return (
    <SettingsSection
      title="Token 用量"
      info="Claude Code 和 Codex 的会话里，每次模型请求结束，时间线上就记一行用量：输入、缓存读写、输出和生成速度，和 ZCode、dsh 会话里的那一行一样。关掉立刻不记；打开只对之后打开的会话生效"
    >
      <KitProvider theme={theme}>
        <View style={{ gap: space.sm, marginTop: space.xs }}>
          {loadFailure ? (
            <Notice
              tone="danger"
              action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}
            >
              {`读取设置失败：${loadFailure}`}
            </Notice>
          ) : null}
          {saveFailure ? (
            <Notice
              tone="danger"
              action={<Button size="sm" label="重新读取" onPress={() => { void reload(); }} />}
            >
              {`保存失败：${saveFailure}`}
            </Notice>
          ) : null}
          {checkFailure ? (
            <Notice
              tone="danger"
              action={<Button size="sm" label="重试" onPress={() => { void recheck(); }} />}
            >
              {`重新检测失败：${checkFailure}`}
            </Notice>
          ) : null}
          {!loaded ? (
            <Loading />
          ) : (
            <>
              <SettingsCard>
                {(Object.keys(SHOWN) as Array<keyof Switches>).map((provider) => (
                  <SettingsSwitch
                    key={provider}
                    label={SHOWN[provider]}
                    hint={settings[provider] ? "已开启：会话里显示 Token 用量" : "已关闭：会话里不显示 Token 用量"}
                    value={settings[provider]}
                    onValueChange={(value) => toggle(provider, value)}
                  />
                ))}
              </SettingsCard>
              {settings.unavailable ? (
                <Notice
                  tone="info"
                  action={<Button size="sm" label="重新检测" busy={checking} onPress={() => { void recheck(); }} />}
                >
                  {`${settings.unavailable}。处理好之后点「重新检测」，不用重载插件`}
                </Notice>
              ) : null}
            </>
          )}
        </View>
      </KitProvider>
    </SettingsSection>
  );
}
