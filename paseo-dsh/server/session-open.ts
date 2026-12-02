import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

/**
 * Marks every real session open on the wire with `_meta._paseo`.
 *
 * The connector tells catalog probes from real sessions by this marker: only
 * discovery's throwaway `session/new` goes without it (see `isProbeNewSession`
 * in dsh-acp.ts). @getpaseo/plugin 0.15.x attached it unconditionally; from
 * 0.18.x the adapter only forwards the metadata a transformer's `sessionOpen`
 * returns. Without this transformer every real session read as a probe: hidden
 * from the session list, swept as an empty one and cut off from its mirrored
 * sidecar events, which is the road `ask_user_question` takes to Paseo.
 */
export const dshSessionOpenTransformer: AcpTransformer = {
  sessionOpen: () => ({ metadata: { _paseo: {} } }),
};
