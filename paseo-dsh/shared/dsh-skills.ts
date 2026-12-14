import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the Skills composer item and settings screen and the
 * daemon-side handler. A skill is addressed by its name, the kebab-case id
 * dsh's skill registry resolves it by.
 */

/** A dsh skill name, in dsh's own grammar. */
export const dshSkillNameSchema = z.string().min(1).max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const dshSkillViewSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** Where dsh loads the skill from, in dsh's own terms: `user-agents`, `project-dsh`, `custom`, … */
  source: z.string(),
  /** The skill's instruction file, with the home directory written as `~`; empty for a skill without one. */
  location: z.string(),
  /** This plugin's switch: false while the skill is on the switched-off list. */
  enabled: z.boolean(),
  /** Whether dsh offers the skill to the model now. */
  active: z.boolean(),
});
export type DshSkillView = z.output<typeof dshSkillViewSchema>;

const skillsResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  skills: z.array(dshSkillViewSchema),
  /**
   * Whether the session injects its skills at all, the state of its 注入 Skills
   * switch; null when the list is not a session's.
   */
  injected: z.boolean().nullable(),
  /** False when the session's dsh has no skill tool to switch or list. */
  supported: z.boolean(),
  /** True for what a live session resolves now, false for the skills sessions have reported so far. */
  live: z.boolean(),
});

const targetInput = z.object({
  /** The Paseo session id; omit for the settings screen. */
  sessionId: z.string().optional(),
});

/** The skills a session's dsh resolves, or without a session the ones sessions have reported. */
export const listDshSkillsRpc = defineRpc({
  name: "dsh.skills.list",
  input: targetInput.extend({
    /**
     * Ask every live dsh session what it resolves now before answering; only
     * a list with no session needs it, one with a session already asks it.
     */
    refresh: z.boolean().optional(),
  }),
  output: skillsResult,
});

/** Replaces the skills switched off for every dsh session. */
export const saveDshSkillsRpc = defineRpc({
  name: "dsh.skills.save",
  input: targetInput.extend({ disabled: z.array(dshSkillNameSchema).max(2000) }),
  output: skillsResult,
});
