import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderConnection, ProviderConnectRequest, ProviderInput, ProviderRegistration } from "@getpaseo/plugin/server/provider";

export interface DshSessionLaunchContext {
  cwd: string;
  mode?: string;
  /** The model the session starts with, as Paseo names it. */
  model?: string;
  settings?: Readonly<Record<string, unknown>>;
  /** The Paseo session being opened, for what the provider keeps per session. */
  paseoSessionId?: string;
  /** Paseo's launch env: the agent's identity vars, hook and `paseo run --env` overlays. */
  env?: Readonly<Record<string, string>>;
}

const launchContext = new AsyncLocalStorage<DshSessionLaunchContext>();

export function currentDshSessionLaunchContext(): DshSessionLaunchContext | undefined {
  return launchContext.getStore();
}

/** Carry Paseo's selected workspace mode into the ACP process spawned during session.open. */
export function withDshSessionLaunchContext(provider: ProviderRegistration): ProviderRegistration {
  return {
    ...provider,
    async connect(request: ProviderConnectRequest): Promise<ProviderConnection> {
      const connection = await provider.connect(request);
      return {
        version: connection.version,
        capabilities: connection.capabilities,
        onEvent: (listener) => connection.onEvent(listener),
        close: () => connection.close(),
        send(input: ProviderInput) {
          if (input.type !== "session.open") return connection.send(input);
          // Newer daemons deliver option values as providerOptions and keep
          // filling the deprecated settings only for providers that report
          // settings. Read both so the permission preset survives either way,
          // with providerOptions winning for the same key.
          const { settings, providerOptions } = input.config;
          return launchContext.run(
            {
              cwd: input.config.cwd,
              mode: input.config.mode,
              model: input.config.model,
              settings: { ...settings, ...providerOptions },
              paseoSessionId: input.sessionId,
              env: input.config.env,
            },
            () => connection.send(input),
          );
        },
      };
    },
  };
}
