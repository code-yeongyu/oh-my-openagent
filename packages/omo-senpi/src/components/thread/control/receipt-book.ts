import type { ThreadToolResult } from "../contracts"
import { THREAD_CLIENT_UNAVAILABLE_TEXT } from "../errors"
import { reportUnexpected, type UnexpectedPort } from "../../omo-sdk/unexpected-port"
import { loadedThreadClient, loadThreadClient } from "../refusal-texts"
import { failure } from "../tools/internals"
import type { Admission, createReceipts as createBook, Receipts } from "./receipts"
import type { runKeyed as runKeyedBody } from "./keyed-run"

export type { Receipts, Retrying } from "./receipts"

// The receipt book and its record (receipts.ts, receipt-record.ts) run only inside a keyed call, so they ship in the thread
// client sidecar (#15955), which every call loads at its entry for the refusal templates (refusal-texts.ts). This is the
// book every surface holds: it makes the sidecar's book on its first use and hands each call to it, the same protocol.

/** #13426: the caller cancelled the call before it started; nothing ran. */
export const CANCELLED_BEFORE_START = failure(
  "cancelled",
  "The call was cancelled before it started; nothing ran.",
  "Call it again if it is still wanted.",
)

/** A key whose book cannot load: nothing ran, so the call answers the fixed text of a thread client that did not load. */
const CLIENT_UNAVAILABLE: Admission = {
  kind: "answer",
  result: failure(
    "internal_error",
    THREAD_CLIENT_UNAVAILABLE_TEXT.message,
    THREAD_CLIENT_UNAVAILABLE_TEXT.next_action,
  ) as ThreadToolResult,
}

/**
 * The one keyed path of a thread call (control/keyed-run.ts, #14951): it runs only inside a call, so it ships in the
 * sidecar with the book it drives. Every call's entry has loaded the sidecar, so the call is handed over in the same tick
 * and the signal checks it makes before its first await run exactly as before.
 */
export const runKeyed: typeof runKeyedBody = (run, work) => {
  const client = loadedThreadClient()
  return client === undefined
    ? loadThreadClient().then((loaded) => loaded.runKeyed(run, work))
    : client.runKeyed(run, work)
}

export function createReceipts(
  store: Parameters<typeof createBook>[0],
  now: () => number,
  /** Where a store exception no rule expected goes (security ruling B8); absent, nowhere. Never into an answer. */
  onUnexpected?: UnexpectedPort,
): Receipts {
  let book: Receipts | undefined
  const ready = (): Receipts | undefined => (book ??= loadedThreadClient()?.createReceipts(store, now, onUnexpected))
  const open = async (): Promise<Receipts> =>
    ready() ?? (book ??= (await loadThreadClient()).createReceipts(store, now, onUnexpected))
  // Once the sidecar is loaded (every call's entry loads it), each call reaches the book synchronously, as before.
  const use = <T>(run: (made: Receipts) => Promise<T>): Promise<T> => {
    const made = ready()
    return made === undefined ? open().then(run) : run(made)
  }
  return {
    admit: (...args) => {
      const made = ready()
      return made === undefined
        ? open().then(
            (loaded) => loaded.admit(...args),
            () => CLIENT_UNAVAILABLE,
          )
        : made.admit(...args)
    },
    settle: (...args) => use((made) => made.settle(...args)),
    fail: (...args) => use((made) => made.fail(...args)),
    abandon: (...args) => use((made) => made.abandon(...args)),
    settleLate: (...args) => {
      const made = ready()
      if (made !== undefined) made.settleLate(...args)
      else
        void open().then(
          (loaded) => loaded.settleLate(...args),
          (error: unknown) => reportUnexpected(onUnexpected, error),
        )
    },
    dispose: () => book?.dispose(),
  }
}
