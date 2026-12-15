import { useMemo, useState } from "react";
import { Action, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useAgents, useComposer, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { SkillsList, type SkillsTarget } from "./SkillsList";

/** The Skills button of a ZCode agent's composer. */
export function createSkillsComposerItem(client: { composers(selector: { agentId: string }): readonly PluginComposer[] }) {
  // Paseo gives an item no agent id, so the item finds its own: the agent
  // whose composer is the very object `useComposer()` returned here.
  return function SkillsComposerItem(props: PluginComposerItemProps) {
    const composer = useComposer();
    const agents = useAgents();
    if (composer.context !== "agent" || composer.agent.provider !== "zcode") return null;
    const agentId = agents.find((agent) => client.composers({ agentId: agent.id }).includes(composer))?.id ?? null;
    return <AgentSkills {...props} agentId={agentId} />;
  };
}

function AgentSkills({ theme, agentId }: PluginComposerItemProps & { agentId: string | null }) {
  // Each copy of the item owns its dialog. While the control row is folded, Paseo keeps the row's
  // copy mounted out of sight and shows a second copy in the Features sheet, and the host closes a
  // dialog opened from inside that hidden copy at once: with one state shared between the copies,
  // the hidden copy closed the dialog the visible one had just opened.
  const [open, setOpen] = useState(false);
  // Without its agent the list falls back to the skills every workspace gets.
  const target = useMemo<SkillsTarget>(() => (agentId === null ? {} : { sessionId: agentId }), [agentId]);
  return (
    <>
      <Action title="Skills" icon="Sparkles" onPress={() => setOpen(true)} />
      {open ? (
        <Modal
          open
          onOpenChange={(value) => { if (!value) setOpen(false); }}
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
