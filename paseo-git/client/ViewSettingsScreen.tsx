import { useCallback, useEffect, useState } from "react";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { DENSITIES, DENSITY_LABELS, gitViewSettings, type Density } from "../shared/view";

/**
 * How dense the Git panel draws its lists, on the host's own settings card.
 * The choice takes effect at once in every open panel and is kept for this
 * device: it is a property of the screen, not of the repository.
 */
export function ViewSettingsScreen(_props: PluginSurfaceProps) {
  const view = useSettings(gitViewSettings);
  const ready = view.status === "ready";
  const stored: Density = ready ? view.values.density : "standard";
  // What went wrong, if something did: the row says it under itself.
  const problem = view.saveError ?? (view.status === "error" || view.status === "invalid" ? view.error : undefined);
  /** Picked and not confirmed by the store yet, so the row answers the click at once. */
  const [pending, setPending] = useState<Density | null>(null);
  useEffect(() => {
    if (pending !== null && stored === pending) setPending(null);
  }, [pending, stored]);

  const pick = useCallback(
    (next: Density) => {
      if (!ready || next === (pending ?? stored)) return;
      setPending(next);
      void view.save({ density: next }, view.revision).then((saved) => {
        if (!saved) setPending(null);
      });
    },
    [pending, ready, stored, view],
  );

  return (
    <SettingsSection title="Git 面板" info="列表的字号和行高。紧凑一档行高 28，适合把面板放在侧边；标准一档行高 36。">
      <SettingsSelect
        label="密度"
        hint={problem}
        value={pending ?? stored}
        options={DENSITIES.map((density) => ({ value: density, label: DENSITY_LABELS[density] }))}
        onValueChange={pick}
        disabled={!ready}
      />
    </SettingsSection>
  );
}
