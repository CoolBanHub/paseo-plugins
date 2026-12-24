import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDshProvider } from "./server/provider";
import { DshSkillsService } from "./server/dsh-skills";
import { loadDshImage } from "./server/dsh-images";
import { dshCliView, saveDshCli } from "./server/dsh-cli";
import { listDshCliRpc, saveDshCliRpc } from "./shared/dsh-cli";
import { listDshSkillsRpc, saveDshSkillsRpc } from "./shared/dsh-skills";
import { loadDshImageRpc } from "./shared/dsh-images";

export default function contribute(server: PluginServerContext) {
  const log = (message: string, detail?: unknown) =>
    console.log(`[dsh] ${message}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 600));
  // One switched-off list for every dsh session; the connectors hosting them
  // register their sessions on it.
  const skills = new DshSkillsService();
  server.registerProvider(createDshProvider(log, skills));

  // The bytes behind an image row, which carries dsh's reference to the image.
  server.handle(loadDshImageRpc, (input) => loadDshImage(input));

  // Skills: what a session's dsh resolves, and the skills switched off everywhere.
  const failed = (error: unknown) => ({
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
    skills: [],
    injected: null,
    supported: true,
    live: false,
  });

  server.handle(listDshSkillsRpc, async (input) => {
    try {
      return { ok: true as const, error: null, ...(await skills.list(input.sessionId, { refresh: input.refresh === true })) };
    } catch (error) {
      return failed(error);
    }
  });

  server.handle(saveDshSkillsRpc, async (input) => {
    try {
      return { ok: true as const, error: null, ...(await skills.save(input)) };
    } catch (error) {
      return failed(error);
    }
  });

  // The source dsh is looked for first, and what each source has installed: the source settings screen.
  const unreadable = (error: unknown) => ({
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
    cli: null,
  });

  server.handle(listDshCliRpc, async () => {
    try {
      return { ok: true as const, error: null, cli: dshCliView() };
    } catch (error) {
      return unreadable(error);
    }
  });

  server.handle(saveDshCliRpc, async (input) => {
    try {
      return { ok: true as const, error: null, cli: saveDshCli(input.prefer) };
    } catch (error) {
      return unreadable(error);
    }
  });
  return () => {};
}
