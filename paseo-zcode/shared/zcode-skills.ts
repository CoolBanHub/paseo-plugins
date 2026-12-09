import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the Skills composer item and settings screen and the
 * daemon-side handler. A skill is addressed by the absolute path of its
 * SKILL.md, the key ZCode's own `skill` config uses.
 */

/** The provider option behind the composer's 注入 Skills switch. */
export const ZCODE_SKILLS_OPTION_KEY = "zcodeSkills";

/** Where a skill comes from, as the list groups it. */
export const zcodeSkillSourceSchema = z.enum(["plugin", "zcode", "agents", "user", "workspace"]);
export type ZcodeSkillSource = z.output<typeof zcodeSkillSourceSchema>;

export const zcodeSkillViewSchema = z.object({
  /** Absolute path of the skill's SKILL.md; of several that lead to one file, the one the switch is written for. */
  path: z.string(),
  name: z.string(),
  /** Empty when the skill is switched off and its frontmatter could not be read. */
  description: z.string(),
  source: zcodeSkillSourceSchema,
  /** The skill's directory, with the home directory written as `~`. */
  location: z.string(),
  /**
   * Other paths ZCode loads this same skill from, as when a directory links to
   * another it scans as well. ZCode lists the skill once per path, so the
   * model is given it more than once; the switch covers them all.
   */
  duplicates: z.array(z.object({ path: z.string(), location: z.string() })),
  pluginName: z.string().nullable(),
  /** Whether ZCode currently offers this skill. */
  enabled: z.boolean(),
  /** Who switched it off: the user config this plugin writes, or a project config. */
  disabledBy: z.enum(["user", "project"]).nullable(),
  /** A project config sets this skill too, so the user-level switch cannot change it. */
  projectControlled: z.boolean(),
});
export type ZcodeSkillView = z.output<typeof zcodeSkillViewSchema>;

const skillsResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  skills: z.array(zcodeSkillViewSchema),
  /**
   * The session still lists skills differently from what the config says.
   * ZCode applies a config change to an open session a few seconds later.
   */
  pending: z.boolean(),
  /**
   * Whether the session injects its skills at all, the state of its 注入 Skills
   * switch; null when the list is not a session's.
   */
  injected: z.boolean().nullable(),
  /** False when the installed ZCode has no `skills/referenceCatalog`. */
  supported: z.boolean(),
});

/** A session's working directory, for when the daemon no longer holds the session itself. */
const listInput = z.object({
  /** The Paseo session id; omit for the settings screen. */
  sessionId: z.string().optional(),
  cwd: z.string().min(1).optional(),
});

/**
 * The skills a session's ZCode sees, or without a session the user-level and
 * plugin skills every workspace gets.
 */
export const listZcodeSkillsRpc = defineRpc({
  name: "zcode.skills.list",
  input: listInput,
  output: skillsResult,
});

/**
 * Replaces the skills switched off in ZCode's user config. Skills a project
 * config decides are left to that config.
 */
export const saveZcodeSkillsRpc = defineRpc({
  name: "zcode.skills.save",
  input: listInput.extend({
    disabledPaths: z.array(z.string().min(1).max(4096)).max(2000),
  }),
  output: skillsResult,
});
