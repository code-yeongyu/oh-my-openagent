import { callSignal, commandWaitMs, withCallDeadline } from "../call-budget/call-deadline"
import { ENDPOINT_LIST_TIMEOUT_MS } from "../thread/live-surface-listing"
import type { ThreadHost, ThreadHostSession } from "../thread/tools/ports"

type Owner = ThreadHostSession | "listing_incomplete" | "not_found"
const matches = (row: ThreadHostSession, durable: string) => (row.durableSessionId ?? row.sessionId) === durable

type Asking = { readonly requireOperator: boolean; readonly signal?: AbortSignal }
/** Rounds a lookup asks while engines come and go. After the last one it says that the listing is incomplete. */
const ROUNDS = 3

/**
 * A positive answer is final immediately. A miss needs a complete round, and SDK clients also need the operator to answer.
 * An engine can register while the others are asked, so the registry is read again after the last answer: a miss counts
 * only when it still names the endpoints that were asked. `openHost` makes a surface that reads the registry afresh.
 */
export async function localOwner(
  openHost: () => Promise<ThreadHost>,
  durable: string,
  asking: Asking,
): Promise<{ readonly owner: Owner; readonly host: ThreadHost }> {
  let host = await openHost()
  for (let round = 0; round < ROUNDS; round++) {
    const { owner, asked } = await askOnce(host, durable, asking)
    if (owner !== "not_found" || asked === undefined) return { owner, host }
    const next = await openHost()
    const registered = await next.endpointSockets?.()
    if (registered === undefined || nameOf(registered) === asked) return { owner, host }
    host = next
  }
  return { owner: "listing_incomplete", host }
}

const nameOf = (sockets: readonly string[]) => JSON.stringify([...sockets].sort())

/** One round, and the endpoints it asked. A host with no listing view is one endpoint, which cannot change. */
async function askOnce(
  host: ThreadHost,
  durable: string,
  { requireOperator, signal }: Asking,
): Promise<{ readonly owner: Owner; readonly asked?: string }> {
  if (!host.listView) return { owner: (await host.listSessions()).find((row) => matches(row, durable)) ?? "not_found" }
  const cancel = new AbortController()
  const parent = callSignal()
  const signals = [cancel.signal]
  if (parent) signals.push(parent)
  if (signal) signals.push(signal)
  const first = Promise.withResolvers<ThreadHostSession>()
  const list = host.listView
  try {
    const round = withCallDeadline(
      Date.now() + commandWaitMs(ENDPOINT_LIST_TIMEOUT_MS),
      () =>
        list({
          offline: true,
          onEndpoint(rows) {
            const found = rows.find((row) => matches(row, durable))
            if (found) first.resolve(found)
          },
        }),
      AbortSignal.any(signals),
    ).then(({ sessions, hosts }): { readonly owner: Owner; readonly asked?: string } => {
      const found = sessions.find((row) => matches(row, durable))
      if (found) return { owner: found }
      const owner =
        hosts.some((endpoint) => endpoint.alive && (!requireOperator || endpoint.legacy)) &&
        hosts.every((host) => host.alive || host.reason === "dead")
          ? "not_found"
          : "listing_incomplete"
      return { owner, asked: nameOf(hosts.map((endpoint) => endpoint.socket)) }
    })
    return await Promise.race([first.promise.then((owner) => ({ owner })), round])
  } finally {
    cancel.abort()
  }
}
