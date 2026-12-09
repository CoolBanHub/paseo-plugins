import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createSkillsComposerItem } from "./client/SkillsComposerItem";
import { SkillsSettingsScreen } from "./client/SkillsSettingsScreen";

// dsh is a native provider: its sessions appear alongside Claude Code and
// Codex. The client UI is the Skills list, in a dsh agent's composer and as a
// settings screen: it shows which skills a session injects, and switches them.
export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "dsh-skills",
    title: "dsh Skills",
    icon: "Sparkles",
    Component: SkillsSettingsScreen,
  });
  const removeComposer = client.addComposerItem({ id: "dsh-skills", Component: createSkillsComposerItem(client) });

  return () => {
    removeComposer();
    removeSettings();
  };
}
