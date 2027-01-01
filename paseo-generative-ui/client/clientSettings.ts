import { DEFAULT_SETTINGS, type GenerativeUiSettings } from "../shared/settings.ts";

/**
 * The stored settings, read once per client. The settings page and every
 * widget drawn share the one read, so a conversation with many widgets does
 * not ask the daemon once per widget; the page forgets what it read when it
 * saves a change, so the next widget to mount sees the new switches.
 */

type SettingsResult = { ok: boolean; error: string | null; settings: GenerativeUiSettings };
type SettingsReader = (input: {}) => Promise<SettingsResult>;

let loaded: Promise<GenerativeUiSettings> | null = null;

/** The stored settings, or the defaults when the read fails; a failed read is not kept, so the next widget asks again. */
export function loadSettings(read: SettingsReader): Promise<GenerativeUiSettings> {
  if (!loaded) {
    loaded = read({})
      .then((result) => {
        if (!result.ok) throw new Error(result.error || "未知错误");
        return result.settings;
      })
      .catch(() => {
        loaded = null;
        return DEFAULT_SETTINGS;
      });
  }
  return loaded;
}

export function forgetSettings(): void {
  loaded = null;
}
