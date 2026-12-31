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
 * An engine can register after the round read the registry, so a miss counts only when the next round, over a registry
 * read afresh, asked the same endpoints. `openHost` makes the surface of one round.
 */
export async function localOwner(
  openHost: () => Promise<ThreadHost>,
  durable: string,
  asking: Asking,
): Promise<{ readonly owner: Owner; readonly host: ThreadHost }> {
  let host = await openHost()
  let last = await askOnce(host, durable, asking)
  for (let round = 1; round < ROUNDS; round++) {
    if (last.owner !== "not_found" || last.endpoints === undefined) return { owner: last.owner, host }
    host = await openHost()
    const next = await askOnce(host, durable, asking)
    if (next.owner !== "not_found" || next.endpoints === last.endpoints) return { owner: next.owner, host }
    last = next
  }
  return { owner: "listing_incomplete", host }
}

/** One round, and the endpoints it asked. A host with no listing view is one endpoint, which cannot change. */
async function askOnce(
  host: ThreadHost,
  durable: string,
  { requireOperator, signal }: Asking,
): Promise<{ readonly owner: Owner; readonly endpoints?: string }> {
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
    ).then(({ sessions, hosts }): { readonly owner: Owner; readonly endpoints?: string } => {
      const found = sessions.find((row) => matches(row, durable))
      if (found) return { owner: found }
      const endpoints = JSON.stringify(hosts.map((endpoint) => endpoint.socket).sort())
      const owner =
        hosts.some((endpoint) => endpoint.alive && (!requireOperator || endpoint.legacy)) &&
        hosts.every((host) => host.alive || host.reason === "dead")
          ? "not_found"
          : "listing_incomplete"
      return { owner, endpoints }
    })
    return await Promise.race([first.promise.then((owner) => ({ owner })), round])
  } finally {
    cancel.abort()
  }
}
