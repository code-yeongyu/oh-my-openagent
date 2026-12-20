import { log } from "@oh-my-opencode/utils"

import type { HostSessionIdentity } from "../../state"
import { HostSessionClient } from "./session-client"
import type { HostSessionPort } from "./handle-port"

/**
 * THE single writer that ends a daemon session this process does not hold a handle for: cancel, TTL
 * and reconciliation all route here. It attaches to the recorded session path, aborts whatever turn
 * is in flight, and issues `close_session`. It NEVER signals a pid - the only pid on the other end
 * is the machine-wide daemon's, which belongs to no child (invariant I1).
 *
 * A missing answer is not evidence of an end. The caller keeps the cancellation pending.
 */

export type HostSessionCloseOutcome = "closed" | "unreachable"

export type HostSessionCloseInput = {
  readonly canSend?: () => boolean
  readonly hostSession: HostSessionIdentity
  /** The child's recorded cwd; the daemon needs one to open a session, and it never changes here. */
  readonly cwd?: string
}

/** The seam a suite drives: an attachable session that can be aborted and closed. */
export interface HostSessionCloseChannel extends Pick<HostSessionPort, "send" | "close" | "closeConfirmed"> {
  open(input: { readonly sessionPath: string; readonly cwd: string }): Promise<unknown>
  detach(): Promise<void>
}

export type HostSessionClosePorts = {
  readonly createChannel?: (socket: string) => HostSessionCloseChannel
  /** The agent dir the host was launched in. With none named the host cannot be proven, so nothing is sent to it. */
  readonly keyRoot?: string
}

function defaultChannel(socket: string, keyRoot: string): HostSessionCloseChannel {
  const client = new HostSessionClient({ socketPath: socket, keyRoot })
  return {
    // Re-attaching to close: `retain_on_disconnect` is false so a failure mid-teardown cannot leave
    // the session pinned, and the worker kind keeps it out of every interactive session list.
    open: (input) =>
      client.open({
        sessionPath: input.sessionPath,
        cwd: input.cwd,
        kind: "worker",
        context: {},
        retainOnDisconnect: false,
        autoTitle: false,
      }),
    send: (command) => client.send(command),
    close: () => client.close(),
    closeConfirmed: () => client.closeConfirmed(),
    detach: () => client.detach(),
  }
}

export async function closeHostSession(
  input: HostSessionCloseInput,
  ports: HostSessionClosePorts = {},
): Promise<HostSessionCloseOutcome> {
  const { keyRoot } = ports
  const create =
    ports.createChannel ?? (keyRoot === undefined ? undefined : (socket: string) => defaultChannel(socket, keyRoot))
  if (create === undefined) {
    log("senpi-task host session close names no key root for its host", { sessionPath: input.hostSession.session_path })
    return "unreachable"
  }
  const channel = create(input.hostSession.socket)
  const detach = async (): Promise<"unreachable"> => {
    await channel.detach().catch(() => undefined)
    return "unreachable"
  }
  try {
    if (input.canSend?.() === false) return detach()
    await channel.open({ sessionPath: input.hostSession.session_path, cwd: input.cwd ?? process.cwd() })
  } catch (error) {
    log("senpi-task host session close could not attach", {
      sessionPath: input.hostSession.session_path,
      error: String(error),
    })
    return detach()
  }
  try {
    if (input.canSend?.() === false) return detach()
    await channel.send({ type: "abort" }).catch((error: unknown) => {
      log("senpi-task host session close abort rejected", { error: String(error) })
    })
    if (input.canSend?.() === false) return detach()
    if (channel.closeConfirmed !== undefined) {
      await channel.closeConfirmed()
      return "closed"
    }
    if (await channel.close()) return "closed"
    return detach()
  } catch (error) {
    log("senpi-task host session close_session rejected", {
      sessionPath: input.hostSession.session_path,
      error: String(error),
    })
    return detach()
  }
}
