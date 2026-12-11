// The repository switcher of a workspace that holds several repositories:
// the name of the one shown opens a searchable list of the others.
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { Icon, SearchField, radius, transition, type, useKit } from "./kit";
import { OptionRow } from "./filters";
import { Dialog, HoverPressable, ToolButton, rowWash, useMetrics } from "./parts";
import type { RepoCandidate } from "../shared/types";

export function RepoPicker({
  repos,
  truncated,
  value,
  onChange,
  pill = false,
}: {
  repos: readonly RepoCandidate[];
  truncated: boolean;
  /** Path of the repository currently shown. */
  value: string;
  onChange: (path: string) => void;
  /** A control for a toolbar; the default is the bare icon + title of the branch pane header. */
  pill?: boolean;
}) {
  const c = useKit();
  const m = useMetrics();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => repos.filter((repo) => needle.length === 0 || repo.name.toLowerCase().includes(needle)),
    [needle, repos],
  );
  const current = repos.find((repo) => repo.path === value)?.name ?? value;
  const press = () => {
    setQuery("");
    setOpen(true);
  };

  return (
    <View style={pill ? { maxWidth: m.phone ? 180 : 200 } : { flexShrink: 1, minWidth: 0 }}>
      {pill ? (
        <ToolButton
          icon="Folder"
          label={current}
          mono
          maxWidth={m.phone ? 180 : 200}
          accessibilityLabel={`切换仓库，当前 ${current}`}
          onPress={press}
        />
      ) : (
        // The branch pane's own title: the repository, named where a title goes.
        <HoverPressable
          accessibilityRole="button"
          accessibilityLabel={`切换仓库，当前 ${current}`}
          onPress={press}
          style={({ hovered }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 6,
            paddingVertical: 4,
            borderRadius: radius.control,
            ...transition,
            // Shrinks with its room so a long name truncates instead of running into neighbouring controls.
            flexShrink: 1,
            minWidth: 0,
            backgroundColor: rowWash(c, hovered),
          })}
        >
          <Icon name="Folder" size={m.icon} color={c.muted} />
          <Text numberOfLines={1} style={{ ...type.body, fontWeight: "600", color: c.text, flexShrink: 1 }}>
            {current}
          </Text>
          <Icon name="ChevronDown" size={m.icon} color={c.muted} />
        </HoverPressable>
      )}

      <Dialog open={open} onOpenChange={setOpen} title="选择仓库" icon="Folder" footer={() => null}>
        <SearchField value={query} onChange={setQuery} placeholder="搜索仓库…" />
        <View style={{ gap: 2 }}>
          {visible.map((repo) => (
            <OptionRow
              key={repo.path}
              icon="Folder"
              label={repo.name}
              selected={repo.path === value}
              onPress={() => {
                onChange(repo.path);
                setOpen(false);
              }}
            />
          ))}
          {visible.length === 0 ? <Text style={{ ...type.body, color: c.muted, paddingVertical: 8 }}>没有匹配的仓库</Text> : null}
        </View>
        {truncated ? (
          <Text style={{ ...type.small, color: c.muted }}>仓库较多，仅列出按路径排序的前 {repos.length} 个</Text>
        ) : null}
      </Dialog>
    </View>
  );
}
