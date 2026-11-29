import { createRelayControl } from "./relay-control"
import { createRelaySessionHost } from "./relay-session-host"

/**
 * The relay session host and relay control a remote client opens and controls a session on another device through
 * (RemoteClientDeps.relaySessions). A client that drives sessions there injects this; a client that never does (the SDK
 * root's devices.*) omits it and carries none of the control path.
 */
export const relaySessions = { host: createRelaySessionHost, control: createRelayControl } as const
