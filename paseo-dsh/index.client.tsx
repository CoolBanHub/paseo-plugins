import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CliSettingsScreen } from "./client/CliSettingsScreen";
import { DshImageItem } from "./client/DshImageItem";
import { createSkillsComposerItem } from "./client/SkillsComposerItem";
import { SkillsSettingsScreen } from "./client/SkillsSettingsScreen";
import { DSH_IMAGE_ITEM_KIND, DSH_IMAGE_ITEM_VERSION, dshImageItemDataSchema } from "./shared/dsh-images";

// dsh is a native provider: its sessions appear alongside Claude Code and
// Codex. The client UI is the Skills list, in a dsh agent's composer and as a
// settings screen: it shows which skills a session injects, and switches them.
// A second settings screen picks where the dsh of a new session comes from.
// It also draws the images dsh tools return, which follow a tool's own row.
export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "dsh-skills",
    title: "dsh Skills",
    icon: "Sparkles",
    Component: SkillsSettingsScreen,
  });
  const removeSource = client.addSettingsScreen({
    id: "dsh-cli",
    title: "dsh 来源",
    icon: "ListOrdered",
    Component: CliSettingsScreen,
  });
  const removeComposer = client.addComposerItem({ id: "dsh-skills", Component: createSkillsComposerItem(client) });
  const removeImages = client.addTimelineRenderer({
    kind: DSH_IMAGE_ITEM_KIND,
    version: DSH_IMAGE_ITEM_VERSION,
    schema: dshImageItemDataSchema,
    Component: DshImageItem,
  });

  return () => {
    removeImages();
    removeComposer();
    removeSource();
    removeSettings();
  };
}
