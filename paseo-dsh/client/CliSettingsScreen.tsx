import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { DSH_SOURCES, listDshCliRpc, saveDshCliRpc, type DshCliView, type DshSource } from "../shared/dsh-cli";
import { SOURCE_HINTS, SOURCE_LABELS, SOURCE_SHORT, inUseText, savedMessage, withDefaultOrder, withFirst, type Change } from "./cliOrder";
import { createImmediateSave } from "./immediateSave";
import { Button, KitProvider, Notice, Tag } from "./kit";

/**
 * Host-level settings screen for where the dsh of a new session comes from:
 * the source to look in first, and what every source has installed. A change
 * is saved at once and applies to the next session opened, without a plugin
 * reload.
 *
 * The page is drawn with the host's own settings rows, so it reads as part
 * of the Settings it sits in. What it says of a view, and shows of a change
 * before that is stored, is in `cliOrder`.
 */
export function CliSettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const listRpc = useRpc(listDshCliRpc);
  const saveRpc = useRpc(saveDshCliRpc);

  const [cli, setCli] = useState<DshCliView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Why the sources could not be read, and why a change was not stored: said in place, each until it no longer applies.
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  // The change a failed save was for, that 「重试」 asks for again; undefined once there is none.
  const [failedChange, setFailedChange] = useState<Change | undefined>(undefined);

  const reload = useCallback(async () => {
    try {
      const result = await listRpc({});
      if (result.ok && result.cli) {
        setCli(result.cli);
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

  /** Looks for a dsh in every source again, for one installed while the page was open. */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await reload();
    } finally {
      setRefreshing(false);
    }
  }, [reload]);

  const saver = useMemo(() => createImmediateSave<Change, DshCliView>({
    save: async (change) => {
      const result = await saveRpc({ prefer: change.prefer });
      if (!result.ok || !result.cli) throw new Error(result.error ?? "未知错误");
      return result.cli;
    },
    settled: (outcome, change) => {
      if (!outcome.ok) {
        // The page goes back to what is really stored.
        setSaveFailure(outcome.error);
        setFailedChange(change);
        void reload();
        return;
      }
      setSaveFailure(null);
      setFailedChange(undefined);
      setCli(outcome.value);
      toast.show(savedMessage(outcome.value, change));
    },
  }), [reload, saveRpc, toast]);

  const prefer = useCallback((source: DshSource) => {
    setFailedChange(undefined);
    // Shown moved to the front at once; which dsh is in use follows from what the page shows now.
    setCli((current) => current && withFirst(current, source));
    saver.ask({ prefer: source });
  }, [saver]);

  const reset = useCallback(() => {
    setFailedChange(undefined);
    setCli((current) => current && withDefaultOrder(current));
    saver.ask({ prefer: null });
  }, [saver]);

  /** Asks again for the change that was not stored, showing it as it was shown then. */
  const retry = useCallback(() => {
    if (failedChange === undefined) return;
    if (failedChange.prefer === null) reset();
    else prefer(failedChange.prefer);
  }, [failedChange, prefer, reset]);

  // The dsh DSH_BIN names is the one run, whatever the order says; the page says so instead of pointing at a row.
  const overridden = cli?.active?.source === "DSH_BIN";

  return (
    <SettingsSection
      title="dsh 来源"
      info="新开 dsh 会话时用哪一份 dsh：先用「优先使用」选的来源，那里没有就按下面的顺序往下找。改了立即生效，已经在运行的会话不受影响"
    >
      <KitProvider theme={theme}>
        <View style={{ gap: 8, marginTop: 4 }}>
          {loadFailure ? (
            <Notice tone="danger" action={<Button size="sm" label="重试" onPress={() => { void reload(); }} />}>
              {`读取失败：${loadFailure}`}
            </Notice>
          ) : null}
          {saveFailure ? (
            <Notice tone="danger" action={<Button size="sm" label="重试" onPress={retry} />}>
              {`保存失败：${saveFailure}`}
            </Notice>
          ) : null}
          {!loaded ? (
            <Loading />
          ) : cli ? (
            <>
              {cli.envBin ? (
                <Notice tone={overridden ? "info" : "warning"}>
                  {overridden
                    ? `环境变量 DSH_BIN 指定了 dsh，新开的会话都用它；这里选的来源要在去掉这个变量后才生效`
                    : `环境变量 DSH_BIN 指向的文件不存在（${cli.envBin}），没有用它，按这里选的来源查找`}
                </Notice>
              ) : null}
              {!cli.active ? (
                <Notice
                  tone="warning"
                  action={<Button size="sm" label="重新检测" busy={refreshing} onPress={() => { void refresh(); }} />}
                >
                  {`没有找到 dsh：${SOURCE_HINTS.desktop}，或者 ${SOURCE_HINTS.global}`}
                </Notice>
              ) : null}
              {cli.fileProblem ? (
                <Notice tone="warning">
                  {cli.fileProblem === "notJson" ? `${cli.file} 不是合法的 JSON` : `${cli.file} 里没有 order 数组`}
                  ，没有按它来：现在按默认顺序查找，在这里选一个来源会把它重新写好
                </Notice>
              ) : null}
              {cli.unknown.length > 0 ? (
                <Notice tone="info">{`${cli.file} 里有不认识的来源（${cli.unknown.join("、")}），已经跳过`}</Notice>
              ) : null}
              <SettingsCard>
                <SettingsSelect<DshSource>
                  label="优先使用"
                  hint={inUseText(cli)}
                  value={cli.order[0]}
                  options={DSH_SOURCES.map((source) => ({
                    value: source,
                    label: cli.sources.find((one) => one.source === source)?.found
                      ? SOURCE_LABELS[source]
                      : `${SOURCE_LABELS[source]}（没有找到）`,
                  }))}
                  onValueChange={prefer}
                />
                {cli.sources.map((one, index) => (
                  <SettingsRow
                    key={one.source}
                    label={`${index + 1}. ${SOURCE_LABELS[one.source]}`}
                    hint={one.found
                      ? `${one.found.location}${one.found.version ? ` · dsh ${one.found.version}` : ""}`
                      : `没有找到：${SOURCE_HINTS[one.source]}`}
                  >
                    {!overridden && cli.active?.source === one.source ? <Tag tone="success" label="正在使用" /> : null}
                  </SettingsRow>
                ))}
                {cli.custom ? (
                  <SettingsAction
                    label="恢复默认顺序"
                    hint={`默认是 ${DSH_SOURCES.map((source) => SOURCE_SHORT[source]).join(" → ")}；会删掉 ${cli.file}`}
                    actionLabel="恢复默认"
                    onPress={reset}
                  />
                ) : null}
              </SettingsCard>
            </>
          ) : null}
        </View>
      </KitProvider>
    </SettingsSection>
  );
}
