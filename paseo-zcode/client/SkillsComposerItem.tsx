import { useMemo, useSyncExternalStore } from "react";
import { Action, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useAgents, useComposer, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { SkillsList, type SkillsTarget } from "./SkillsList";

/**
 * The composer whose Skills dialog is open. Paseo mounts a second copy of an
 * item in the composer's overflow sheet, and the copy that opened the dialog
 * can go away with the sheet; both copies read this, so the one that is left
 * shows the dialog.
 */
let openComposer: PluginComposer | null = null;
const dialogListeners = new Set<() => void>();

function setOpenComposer(composer: PluginComposer | null): void {
  if (openComposer === composer) return;
  openComposer = composer;
  for (const listener of dialogListeners) listener();
}

function subscribeDialog(listener: () => void): () => void {
  dialogListeners.add(listener);
  return () => dialogListeners.delete(listener);
}

/** The Skills button of a ZCode agent's composer. */
export function createSkillsComposerItem(client: { composers(selector: { agentId: string }): readonly PluginComposer[] }) {
  // Paseo gives an item no agent id, so the item finds its own: the agent
  // whose composer is the very object `useComposer()` returned here.
  return function SkillsComposerItem(props: PluginComposerItemProps) {
    const composer = useComposer();
    const agents = useAgents();
    if (composer.context !== "agent" || composer.agent.provider !== "zcode") return null;
    const agentId = agents.find((agent) => client.composers({ agentId: agent.id }).includes(composer))?.id ?? null;
    return <AgentSkills {...props} composer={composer} agentId={agentId} />;
  };
}

function AgentSkills({ theme, composer, agentId }: PluginComposerItemProps & { composer: PluginComposer; agentId: string | null }) {
  const open = useSyncExternalStore(subscribeDialog, () => openComposer === composer);
  // Without its agent the list falls back to the skills every workspace gets.
  const target = useMemo<SkillsTarget>(() => (agentId === null ? {} : { sessionId: agentId }), [agentId]);
  return (
    <>
      <Action title="Skills" icon="Sparkles" onPress={() => setOpenComposer(composer)} />
      {open ? (
        <Modal
          open
          onOpenChange={(value) => { if (!value) setOpenComposer(null); }}
          title="Skills"
          icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
        >
          <Modal.Content scrollable={false}>
            <SkillsList theme={theme} target={target} dialog />
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
