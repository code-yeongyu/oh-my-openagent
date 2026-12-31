import { callSignal, commandWaitMs, withCallDeadline } from "../call-budget/call-deadline"
import { ENDPOINT_LIST_TIMEOUT_MS } from "../thread/live-surface-listing"
import type { AddressBookHost } from "../thread/address-book"
import type { ThreadHost, ThreadHostSession } from "../thread/tools/ports"

type Owner = ThreadHostSession | "listing_incomplete" | "not_found"
const matches = (row: ThreadHostSession, durable: string) => (row.durableSessionId ?? row.sessionId) === durable

type Asking = { readonly requireOperator: boolean; readonly signal?: AbortSignal }
/** Rounds a lookup asks while engines come and go. After the last one it says that the listing is incomplete. */
const ROUNDS = 3

/**
 * A positive answer is final immediately. A miss needs a complete round, and SDK clients also need the operator to answer.
 * Engines come and go while the others are asked, so a miss is checked after the last answer: it counts only when the
 * registry still names the endpoints that were asked, and those that were dead still are. `openHost` makes a surface that
 * reads the registry afresh.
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
    if (await unchanged(next, asked, durable, asking)) return { owner, host }
    host = next
  }
  return { owner: "listing_incomplete", host }
}

const nameOf = (hosts: readonly { readonly socket: string }[]) =>
  JSON.stringify(hosts.map((host) => host.socket).sort())
const isDead = (host: AddressBookHost) => !host.alive && host.reason === "dead"

/** Whether the endpoints that were asked are still the registered ones, and those that were dead do not answer now. */
async function unchanged(
  now: ThreadHost,
  asked: readonly AddressBookHost[],
  durable: string,
  asking: Asking,
): Promise<boolean> {
  const { listTarget } = now
  const registered = await now.endpoints?.()
  if (registered === undefined || listTarget === undefined) return true
  if (nameOf(registered) !== nameOf(asked)) return false
  const dead = new Set(asked.filter(isDead).map((host) => host.socket))
  const views = await withinListing(
    () => Promise.all(registered.filter((endpoint) => dead.has(endpoint.socket)).map((at) => listTarget(durable, at))),
    asking.signal,
  )
  return views.every((view) => view.hosts.every(isDead))
}

const withinListing = <T>(run: () => Promise<T>, ...signals: (AbortSignal | undefined)[]): Promise<T> =>
  withCallDeadline(
    Date.now() + commandWaitMs(ENDPOINT_LIST_TIMEOUT_MS),
    run,
    AbortSignal.any([callSignal(), ...signals].filter((signal) => signal !== undefined)),
  )

/** One round, and the endpoints it asked. A host with no listing view is one endpoint, which cannot change. */
async function askOnce(
  host: ThreadHost,
  durable: string,
  { requireOperator, signal }: Asking,
): Promise<{ readonly owner: Owner; readonly asked?: readonly AddressBookHost[] }> {
  if (!host.listView) return { owner: (await host.listSessions()).find((row) => matches(row, durable)) ?? "not_found" }
  const cancel = new AbortController()
  const first = Promise.withResolvers<ThreadHostSession>()
  const list = host.listView
  try {
    const round = withinListing(
      () =>
        list({
          offline: true,
          onEndpoint(rows) {
            const found = rows.find((row) => matches(row, durable))
            if (found) first.resolve(found)
          },
        }),
      cancel.signal,
      signal,
    ).then(({ sessions, hosts }): { readonly owner: Owner; readonly asked?: readonly AddressBookHost[] } => {
      const found = sessions.find((row) => matches(row, durable))
      if (found) return { owner: found }
      const owner =
        hosts.some((endpoint) => endpoint.alive && (!requireOperator || endpoint.legacy)) &&
        hosts.every((host) => host.alive || host.reason === "dead")
          ? "not_found"
          : "listing_incomplete"
      return { owner, asked: hosts }
    })
    return await Promise.race([first.promise.then((owner) => ({ owner })), round])
  } finally {
    cancel.abort()
  }
}
