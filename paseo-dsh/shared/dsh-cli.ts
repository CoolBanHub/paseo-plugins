import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPC contracts between the dsh source settings screen and the daemon-side
 * handler. A source is named as the order file (`cli.json`) names it. The
 * screen shows the sources in the order they are looked in and what each has
 * installed, and stores the source to look in first.
 */

/**
 * Where the dsh the plugin runs may be installed, named as the order file
 * names them, in the order they are looked in by default.
 */
export const DSH_SOURCES = ["desktop", "global", "path", "npx"] as const;
export type DshSource = (typeof DSH_SOURCES)[number];

const source = z.enum(DSH_SOURCES);

/** A dsh on disk: where it was installed to and which version it is. */
const dshFoundSchema = z.object({
  /**
   * Where that dsh was installed to, the way a person names it: the app's
   * bundle, the npm prefix, the npx cache slot, the command's own path. The
   * home directory is written as `~`.
   */
  location: z.string(),
  /** The version of the `@deepseek-ai/dsh` package, when its manifest can be read. */
  version: z.string().nullable(),
});

const dshCliViewSchema = z.object({
  /** Every source, in the order they are looked in; the first is the one looked in first. */
  order: z.array(source),
  /**
   * Whether the order file is there and asks for anything other than the
   * default: another order, names that are no source, or a file that is no
   * order at all.
   */
  custom: z.boolean(),
  /** The order file, the home directory written as `~`. */
  file: z.string(),
  /** Why the order file was not followed; null when it was, or when there is none. */
  fileProblem: z.enum(["notJson", "noOrder"]).nullable(),
  /** The names in the order file that are no source; each is skipped. */
  unknown: z.array(z.string()),
  /** What `DSH_BIN` names, when the variable is set; it is run whatever the order says. */
  envBin: z.string().nullable(),
  /** The dsh a new session is started from, and the source it comes from; null when none is installed. */
  active: z.object({ source: source.or(z.literal("DSH_BIN")), found: dshFoundSchema }).nullable(),
  /** What each source has, in the order they are looked in. */
  sources: z.array(z.object({ source, found: dshFoundSchema.nullable() })),
});
export type DshCliView = z.output<typeof dshCliViewSchema>;

const cliResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  cli: dshCliViewSchema.nullable(),
});

/** The sources in the order they are looked in, and the dsh each has. */
export const listDshCliRpc = defineRpc({
  name: "dsh.cli.list",
  input: z.object({}),
  output: cliResult,
});

/**
 * Stores the source to look in first, ahead of the others, which keep their
 * order; null puts the default order back. It applies to the next session
 * opened.
 */
export const saveDshCliRpc = defineRpc({
  name: "dsh.cli.save",
  input: z.object({ prefer: source.nullable() }),
  output: cliResult,
});
