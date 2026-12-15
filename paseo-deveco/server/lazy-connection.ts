import {
  negotiateProviderCapabilities,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";

/**
 * Capabilities the generic ACP adapter offers for DevEco Code 0.2.x: ACP
 * prompt/message/command, images, session configure/list/persistence,
 * permissions, request cancellation and launch wraps. Kept explicit so the
 * provider connection can be established without first spawning a `deveco acp`
 * capability probe (Paseo gives connect only 30 seconds, while DevEco's own
 * startup can occasionally take longer).
 */
const DEVECO_ACP_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "permission",
  "request.cancel",
  "session.launch_wrap",
  "prompt.image",
  "session.list",
  "session.persistence",
] as const;

/**
 * Returns a Paseo provider connection immediately and creates the real ACP
 * adapter connection on first use. Catalog hits served by the wrapper's disk
 * cache never open a process at all; when a process is needed, the catalog
 * refresh deadline (120s) applies instead of Paseo's 30s connect deadline.
 */
export function createLazyDevecoConnection(
  open: () => Promise<ProviderConnection>,
  offeredCapabilities: readonly string[],
): ProviderConnection {
  const capabilities = negotiateProviderCapabilities(
    offeredCapabilities,
    DEVECO_ACP_CAPABILITIES,
  );
  const listeners = new Set<(event: ProviderEvent) => void>();
  let inner: ProviderConnection | undefined;
  let innerPromise: Promise<ProviderConnection> | undefined;
  let stopInner: (() => void) | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const emit = (event: ProviderEvent) => {
    for (const listener of [...listeners]) listener(event);
  };

  const ensureInner = (): Promise<ProviderConnection> => {
    if (inner) return Promise.resolve(inner);
    if (innerPromise) return innerPromise;
    const pending = Promise.resolve()
      .then(open)
      .then((connection) => {
        if (closed) {
          void connection.close().catch(() => undefined);
          throw new Error("Provider connection is closed");
        }
        inner = connection;
        stopInner = connection.onEvent(emit);
        return connection;
      });
    innerPromise = pending;
    void pending.catch(() => {
      if (innerPromise === pending) innerPromise = undefined;
    });
    return pending;
  };

  return {
    version: PROVIDER_PROTOCOL_VERSION,
    capabilities,
    async send(input: ProviderInput) {
      if (closed) throw new Error("Provider connection is closed");
      const connection = await ensureInner();
      if (closed) throw new Error("Provider connection is closed");
      return connection.send(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        const pending = innerPromise;
        let connection = inner;
        if (!connection && pending) {
          try {
            connection = await pending;
          } catch {
            connection = undefined;
          }
        }
        stopInner?.();
        stopInner = undefined;
        listeners.clear();
        if (connection) await connection.close();
      })();
      return closePromise;
    },
  };
}
