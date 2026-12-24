import { join } from "node:path";
import { DSH_SOURCES, type DshCliView, type DshSource } from "../shared/dsh-cli.ts";
import { desktopAppOf, dshScriptOfSource, resolveDsh } from "./dsh-acp.ts";
import {
  completeSourceOrder,
  dshCliOrderFile,
  dshSourceOrder,
  readDshSourceOrder,
  saveDshSourceOrder,
} from "./dsh-cli-order.ts";
import { readDshFile } from "./dsh-files.ts";
import { abbreviateHome } from "./dsh-skills.ts";

/**
 * The version of the `@deepseek-ai/dsh` package a bin script belongs to: the
 * manifest npm lays two directories above `lib/bin.js`, read from whichever
 * side of an archive the runtime reads it. A script that is no package's, or
 * a manifest that cannot be read, has none.
 */
export function dshVersionOf(script: string): string | undefined {
  const bytes = readDshFile(join(script, "..", "..", "package.json"));
  if (!bytes) return undefined;
  try {
    const manifest: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof manifest !== "object" || manifest === null) return undefined;
    const { name, version } = manifest as { name?: unknown; version?: unknown };
    return name === "@deepseek-ai/dsh" && typeof version === "string" && version ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the dsh a bin script belongs to was installed to, as a person names
 * it: the desktop app's bundle; an npm prefix, for a global install under its
 * `lib/node_modules` or a copy in the npx cache under its `node_modules`; or
 * the command itself when it is none of these.
 */
function locationOf(script: string): string {
  return abbreviateHome(
    desktopAppOf(script) ?? script.replace(/(?:\/lib)?\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js$/, ""),
  );
}

const foundAt = (script: string) => ({ location: locationOf(script), version: dshVersionOf(script) ?? null });

/**
 * What the source settings screen shows: the sources in the order they are
 * looked in, the dsh each has, and the one a new session is started from.
 * Nothing is run to find out.
 */
export function dshCliView(): DshCliView {
  const file = dshCliOrderFile();
  const read = readDshSourceOrder(file);
  const order = completeSourceOrder(read.listed);
  const active = resolveDsh();
  return {
    order,
    custom:
      read.problem !== null || read.unknown.length > 0 || order.some((source, index) => source !== DSH_SOURCES[index]),
    file: abbreviateHome(file),
    fileProblem: read.problem,
    unknown: read.unknown,
    envBin: process.env.DSH_BIN?.trim() ? abbreviateHome(process.env.DSH_BIN.trim()) : null,
    active: active ? { source: active.source, found: foundAt(active.script) } : null,
    sources: order.map((source) => {
      const script = dshScriptOfSource(source);
      return { source, found: script ? foundAt(script) : null };
    }),
  };
}

/**
 * Puts `source` first, the others keeping their order; null puts the default
 * order back. When the order cannot be stored, what went wrong is said with
 * the file it went wrong with: the screen shows that message as it is.
 */
export function saveDshCli(prefer: DshSource | null): DshCliView {
  const file = dshCliOrderFile();
  const others = dshSourceOrder(file).filter((source) => source !== prefer);
  try {
    saveDshSourceOrder(prefer ? [prefer, ...others] : [...DSH_SOURCES], file);
  } catch (error) {
    throw new Error(`the order could not be stored in ${abbreviateHome(file)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return dshCliView();
}
