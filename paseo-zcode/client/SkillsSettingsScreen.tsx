import { useMemo } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { SkillsList, type SkillsTarget } from "./SkillsList";

/**
 * Settings screen listing the skills ZCode offers every workspace. A switch
 * is written to ZCode's own user config, so ZCode's desktop app and CLI follow
 * it too; the skills of a project show in the Skills list of its sessions.
 */
export function SkillsSettingsScreen({ theme }: PluginSurfaceProps) {
  // Without a session the list leaves out the skills of any one project.
  const target = useMemo<SkillsTarget>(() => ({}), []);

  return (
    <SettingsSection
      title="ZCode Skills"
      info="选择 ZCode 可以使用哪些 skills。停用的 skill 不再出现在模型的 skills 清单里，ZCode 桌面版和 CLI 同样生效；改动立即保存。项目内的 skills 在该会话输入框的 Features 里点「Skills」查看"
    >
      <SkillsList theme={theme} target={target} />
    </SettingsSection>
  );
}
