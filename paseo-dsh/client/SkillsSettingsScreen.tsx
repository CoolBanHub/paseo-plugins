import { useMemo } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { SkillsList, type SkillsTarget } from "./SkillsList";

/**
 * Settings screen listing the skills dsh sessions use. One list serves every
 * dsh session and subagent, and Paseo is the only one keeping it: dsh Web
 * still offers every skill. What is shown here is what sessions have reported.
 */
export function SkillsSettingsScreen({ theme }: PluginSurfaceProps) {
  const target = useMemo<SkillsTarget>(() => ({}), []);

  return (
    <SettingsSection
      title="dsh Skills"
      info="选择 dsh 可以使用哪些 skills。停用的 skill 不再出现在模型的 skills 清单里，也加载不了；所有 dsh 会话和子代理都生效，下一步模型请求前套用。这里列的是各个会话上报过的 skills，改动立即保存"
    >
      <SkillsList theme={theme} target={target} />
    </SettingsSection>
  );
}
