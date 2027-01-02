import { createConnection } from "node:net"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { AddressBookHost } from "../thread/address-book"
import type { ThreadHost, ThreadHostSession } from "../thread/tools/ports"
import { handleOf } from "./seams"
import { hostUnavailableRefusal } from "../../../../senpi-task/src/runners/rpc-host/host-refusal"
import type { DeviceRow, SessionRow } from "./types"

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

const updatedMs = (session: ThreadHostSession): number => {
  const stamp =
    text(session.updatedAt) ?? text(session.updated_at) ?? text(session.createdAt) ?? text(session.created_at)
  const parsed = stamp === undefined ? Number.NaN : Date.parse(stamp)
  return Number.isNaN(parsed) ? 0 : parsed
}

// A failure that means nothing runs behind the endpoint: no socket file, or a socket a host left behind when it exited.
const NOT_RUNNING_CODES: ReadonlySet<string> = new Set(["ENOENT", "ECONNREFUSED"])
const runsNothing = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message.startsWith("device_unavailable:") ||
    hostUnavailableRefusal(error) !== undefined ||
    NOT_RUNNING_CODES.has(String(Reflect.get(error, "code"))))
const endpointRunsNothing = (host: AddressBookHost): boolean =>
  host.reason === "dead" || String(host.error ?? "").startsWith("device_unavailable:")

export type LocalListing = {
  readonly rows: readonly SessionRow[]
  readonly complete: boolean
}

/**
 * This device's sessions as listing rows, read from its own endpoints (#13787): the service's listing does not carry the
 * asking device's sessions, and every member serves them locally by durable id, which is their handle. A session its host
 * is closing or has closed is `ended`; any other one the host holds is `running`, as the service's listing marks a session
 * an engine holds. An endpoint that is gone holds no sessions. A broken endpoint leaves the result incomplete
 * even if another endpoint answered (#13960, #16508).
 */
export async function localSessionRows(
  hostOn: (connect: ThreadSocketConnect) => Promise<ThreadHost>,
  self: DeviceRow,
  onEndpoint?: (rows: () => readonly SessionRow[]) => void,
): Promise<LocalListing> {
  const rowOf = (session: ThreadHostSession) => localSessionRow(session, self)
  try {
    const host = await hostOn((path) => createConnection(path))
    if (host.listView === undefined) return { rows: (await host.listSessions()).map(rowOf), complete: true }
    const view = await host.listView({
      offline: true,
      onEndpoint: (reply) => onEndpoint?.(() => reply.map(rowOf)),
    })
    return {
      rows: view.sessions.map(rowOf),
      complete: view.hosts.every((endpoint) => endpoint.alive !== false || endpointRunsNothing(endpoint)),
    }
  } catch (error) {
    return { rows: [], complete: runsNothing(error) }
  }
}

export const localSessionRow = (session: ThreadHostSession, self: DeviceRow): SessionRow => {
  const durable = session.durableSessionId ?? session.sessionId
  const name = text(session.name) ?? ""
  return {
    thread: handleOf(self.id, durable),
    durable_id: durable,
    name,
    title: name,
    device: self,
    project: session.cwd,
    path: session.sessionPath ?? "",
    state: session.status === "closing" || session.status === "closed" ? "ended" : "running",
    archived: session.archived === true,
    ...(session.model === undefined ? {} : { model: `${session.model.provider}/${session.model.id}` }),
    updated_ms: updatedMs(session),
    source: "live",
  }
}
