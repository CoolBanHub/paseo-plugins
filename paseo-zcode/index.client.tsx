import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FailoverSettingsScreen } from "./client/FailoverSettingsScreen";
import { SkillsSettingsScreen } from "./client/SkillsSettingsScreen";
import { createSkillsComposerItem } from "./client/SkillsComposerItem";
import { UsageSettingsScreen } from "./client/UsageSettingsScreen";
import { ZcodeImageItem } from "./client/ZcodeImageItem";
import { ZCODE_IMAGE_ITEM_KIND, ZCODE_IMAGE_ITEM_VERSION, zcodeImageItemDataSchema } from "./shared/zcode-images";

// The ZCode integration is a native provider: sessions appear alongside
// Claude Code and Codex. The client UI is three settings screens — which
// coding-plan accounts Paseo's usage view shows, the switch for moving a
// session to another account when its allowance runs out, and which skills
// ZCode offers — and, in a ZCode agent's composer, the list of the skills
// its session injects. It also draws the images ZCode tools return, which
// follow a tool's own row.
export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "zcode-usage",
    title: "ZCode 用量显示",
    icon: "Gauge",
    Component: UsageSettingsScreen,
  });
  const removeFailover = client.addSettingsScreen({
    id: "zcode-failover",
    title: "ZCode 账号切换",
    icon: "Repeat",
    Component: FailoverSettingsScreen,
  });
  const removeSkills = client.addSettingsScreen({
    id: "zcode-skills",
    title: "ZCode Skills",
    icon: "Sparkles",
    Component: SkillsSettingsScreen,
  });
  const removeComposer = client.addComposerItem({ id: "zcode-skills", Component: createSkillsComposerItem(client) });
  const removeImages = client.addTimelineRenderer({
    kind: ZCODE_IMAGE_ITEM_KIND,
    version: ZCODE_IMAGE_ITEM_VERSION,
    schema: zcodeImageItemDataSchema,
    Component: ZcodeImageItem,
  });

  return () => {
    removeImages();
    removeComposer();
    removeSkills();
    removeFailover();
    removeSettings();
  };
}
