import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/react-native";
import { dialogWidth, OptionRow } from "./filters";
import { HoverPressable, MONO_FONT, type PanelTheme, useInputMetrics, useTouchLayout } from "./parts";
import type { RepoCandidate } from "../shared/types";

/**
 * The repository switcher of a workspace that holds several repositories:
 * the name of the one shown opens a searchable list of the others.
 */
export function RepoPicker({
  theme,
  repos,
  truncated,
  value,
  onChange,
  pill = false,
}: {
  theme: PanelTheme;
  repos: readonly RepoCandidate[];
  truncated: boolean;
  /** Path of the repository currently shown. */
  value: string;
  onChange: (path: string) => void;
  /** Bordered control for a toolbar; the default is the bare icon + title of the branch pane header. */
  pill?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const touch = useTouchLayout();
  const input = useInputMetrics();
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => repos.filter((repo) => needle.length === 0 || repo.name.toLowerCase().includes(needle)),
    [needle, repos],
  );
  const current = repos.find((repo) => repo.path === value)?.name ?? value;

  return (
    <View style={pill ? { maxWidth: touch ? 180 : 150 } : { flexShrink: 1, minWidth: 0 }}>
      <HoverPressable
        accessibilityRole="button"
        accessibilityLabel={`切换仓库，当前 ${current}`}
        onPress={() => {
          setQuery("");
          setOpen(true);
        }}
        style={({ hovered }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: pill ? 4 : 5,
          paddingHorizontal: pill ? 8 : 4,
          paddingVertical: pill ? (touch ? 7 : 4) : touch ? 5 : 1,
          borderWidth: pill ? 1 : 0,
          borderColor: theme.colors.border,
          borderRadius: 6,
          backgroundColor: hovered ? theme.colors.surface1 : "transparent",
          // Shrinks with its room so a long name truncates instead of running into neighbouring controls.
          flexShrink: 1,
          minWidth: 0,
        })}
      >
        <Icon name="Folder" size={pill ? 12 : 13} color={pill ? theme.colors.accent : theme.colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: pill ? (touch ? 12 : 11) : touch ? 13 : 12,
            fontFamily: pill ? MONO_FONT : undefined,
            fontWeight: pill ? "400" : "600",
            flexShrink: 1,
          }}
        >
          {current}
        </Text>
        <Icon name="ChevronDown" size={touch ? 13 : 11} color={theme.colors.foregroundMuted} />
      </HoverPressable>

      <Modal
        open={open}
        onOpenChange={setOpen}
        title="选择仓库"
        icon={<Icon name="Folder" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content scrollable>
          <View style={{ paddingVertical: 6, gap: 8, width: dialogWidth(380) }}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="搜索仓库…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                fontSize: input.fontSize,
                backgroundColor: theme.colors.surface1,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                paddingHorizontal: 8,
                paddingVertical: input.paddingVertical,
              }}
            />
            <View style={{ gap: 2 }}>
              {visible.map((repo) => (
                <OptionRow
                  key={repo.path}
                  theme={theme}
                  icon="Folder"
                  label={repo.name}
                  selected={repo.path === value}
                  onPress={() => {
                    onChange(repo.path);
                    setOpen(false);
                  }}
                />
              ))}
              {visible.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, paddingVertical: 6 }}>没有匹配的仓库</Text>
              ) : null}
            </View>
            {truncated ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, paddingHorizontal: 8 }}>
                仓库较多，仅列出按路径排序的前 {repos.length} 个
              </Text>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
