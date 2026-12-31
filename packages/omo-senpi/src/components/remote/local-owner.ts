import { callSignal, commandWaitMs, withCallDeadline } from "../call-budget/call-deadline"
import { ENDPOINT_LIST_TIMEOUT_MS } from "../thread/live-surface-listing"
import type { ThreadHost, ThreadHostSession } from "../thread/tools/ports"

type Owner = ThreadHostSession | "listing_incomplete" | "not_found"
const matches = (row: ThreadHostSession, durable: string) => (row.durableSessionId ?? row.sessionId) === durable

/** A positive answer is final immediately. A miss needs a complete round. SDK clients also need the operator to answer. */
export async function localOwner(
  host: ThreadHost,
  durable: string,
  { requireOperator, signal }: { requireOperator: boolean; signal?: AbortSignal },
): Promise<Owner> {
  if (!host.listView) return (await host.listSessions()).find((row) => matches(row, durable)) ?? "not_found"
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
    ).then(({ sessions, hosts }): Owner => {
      const found = sessions.find((row) => matches(row, durable))
      if (found) return found
      return hosts.some((endpoint) => endpoint.alive && (!requireOperator || endpoint.legacy)) &&
        hosts.every((host) => host.alive || host.reason === "dead")
        ? "not_found"
        : "listing_incomplete"
    })
    return await Promise.race([first.promise, round])
  } finally {
    cancel.abort()
  }
}
