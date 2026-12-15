/**
 * Presentation tables this plugin hardcodes into discovery results: the
 * Agent mode list, the permission preset setting, the Agent Teams toggle
 * and the Skills toggle. Labels stay compact for the rows and menus of
 * Paseo's Features sheet, where these settings are shown (see
 * composer-labels.ts); descriptions keep the full wording from the dsh
 * desktop app's zh-CN strings. The accompanying values are dsh-protocol
 * level and are forwarded to dsh verbatim, never parsed back from labels.
 */

export const DSH_MODES = [
  { id: "standard", name: "标准", description: "日常编码任务的标准工具组合。" },
  { id: "ptc", name: "PTC", description: "使用 dsh 的 PTC 工具呈现处理批量工具任务。" },
  { id: "minimal", name: "极简", description: "使用 dsh 的精简工具组合。" },
  { id: "cordis", name: "创造", description: "使用 dsh 的创造者工具组合。" },
] as const;

export type DshModeId = (typeof DSH_MODES)[number]["id"];

export const PERMISSION_SETTING_ID = "paseo_dsh_permission_preset";
export const PERMISSION_SETTING_NAME = "权限";
export const PERMISSION_SETTING_DESCRIPTION = "选择此项目会话的 dsh 权限模式。";

// Permission labels follow the dsh desktop app's zh-CN strings
// (preset.readOnly / preset.workspaceWrite / preset.fullAccess), with
// "工作区内修改" shortened to "工作区修改" to keep the choice compact;
// values stay dsh-protocol-level and are passed to dsh's permissionPresets
// verbatim. dsh's zh locale keeps "auto" in English, so it is not
// translated here.
export const DEFAULT_PERMISSION_OPTIONS = [
  { value: "read-only", name: "仅可查看" },
  { value: "workspace-write", name: "工作区修改" },
  { value: "danger-full-access", name: "完全权限" },
];
export const PERMISSION_LABELS: Record<string, string> = {
  "read-only": "仅可查看",
  "workspace-write": "工作区修改",
  "danger-full-access": "完全权限",
  auto: "Auto review",
};

// dsh's own switch reads "使用智能体团队" in the model & reasoning menu.
//
// Paseo draws a boolean provider setting as an icon-only control: the icon
// keeps the same muted colour in both states, and only its tooltip names the
// state, so a toggle for a non-built-in setting is invisible at a glance.
// A select setting spells its value out in the Features sheet next to 权限
// instead, so Team mode is offered as two choices with self-describing labels
// while the dsh protocol keeps using a boolean.
export const TEAM_SETTING_ID = "paseo_dsh_agent_team";
export const TEAM_SETTING_CATEGORY = "dsh_agent_team";
export const TEAM_SETTING_NAME = "智能体团队";
export const TEAM_SETTING_DESCRIPTION = "开启后主会话与子代理通过共享任务板协作。";
export const TEAM_SETTING_OPTIONS = [
  { value: "true", name: "团队开启" },
  { value: "false", name: "团队关闭" },
] as const;

// A select for the same reason as Agent Teams above. The labels drop dsh's
// "已" so the choice stays compact.
export const SKILLS_SETTING_ID = "paseo_dsh_skills_inject";
export const SKILLS_SETTING_CATEGORY = "dsh_skills";
export const SKILLS_SETTING_NAME = "注入 Skills";
export const SKILLS_SETTING_DESCRIPTION = "把可用 skills 的清单放进模型上下文，并让模型能按需加载 skill。";
export const SKILLS_SETTING_OPTIONS = [
  { value: "true", name: "Skills 开" },
  { value: "false", name: "Skills 关" },
] as const;

/**
 * Everything from this file that surfaces through catalog discovery. dsh
 * Catalog cache keys hash this fingerprint, so editing any label here (or
 * adding a mode/preset) invalidates Paseo's cached provider catalog —
 * equal keys share discovery, and hashing profile files alone would keep
 * serving the stale labels after a plugin update.
 */
export const dshCatalogShape = JSON.stringify({
  modes: DSH_MODES,
  permissionSetting: {
    id: PERMISSION_SETTING_ID,
    name: PERMISSION_SETTING_NAME,
    description: PERMISSION_SETTING_DESCRIPTION,
  },
  permissionOptions: DEFAULT_PERMISSION_OPTIONS,
  permissionLabels: PERMISSION_LABELS,
  teamSetting: {
    id: TEAM_SETTING_ID,
    name: TEAM_SETTING_NAME,
    description: TEAM_SETTING_DESCRIPTION,
    options: TEAM_SETTING_OPTIONS,
  },
  skillsSetting: {
    id: SKILLS_SETTING_ID,
    name: SKILLS_SETTING_NAME,
    description: SKILLS_SETTING_DESCRIPTION,
    options: SKILLS_SETTING_OPTIONS,
  },
});
