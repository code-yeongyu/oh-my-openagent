import { THREAD_SUMMARY_MAX_LENGTH } from "../contracts/fields"
import { carryProvenance } from "../refusal-texts"

// The owner's ruling B2 on T1a review LOW 1: a resolution call's refusal candidates carry exactly what threads.list
// returns to that caller for the same rows (it could list them already), plus the address core's last-message preview
// for a row the caller may read, at most THREAD_SUMMARY_MAX_LENGTH code points. A candidate is the caller's list row for
// that thread, field for field; a candidate whose thread the list does not return to the caller is dropped. Whether the
// caller may read is the root's answer from the matrix line governing threads.read (`reads`), so a later split of the
// read and list lines changes what a candidate carries. Only threads.* and devices.resolve reach this, so it ships in
// the thread runtime file, not the SDK root (slice P1c, #15031).

type Row = Readonly<Record<string, unknown>>

const bounded = (preview: string): string => [...preview].slice(0, THREAD_SUMMARY_MAX_LENGTH).join("")

export function listProjectedCandidates(
  candidates: readonly unknown[],
  listRows: readonly Row[],
  mayRead: (row: Row) => boolean,
): Row[] {
  const byThread = new Map(listRows.map((row) => [row["thread"], row]))
  return candidates.flatMap((candidate): Row[] => {
    const shown = Object(candidate) as Row
    // A device candidate (the device resolver's): its id and name, the fields devices.list returns for it.
    if (shown["thread"] === undefined)
      return typeof shown["device"] === "string" ? [{ device: shown["device"], name: shown["name"] }] : []
    const row = byThread.get(shown["thread"])
    if (row === undefined) return []
    return [
      mayRead(row) && typeof shown["preview"] === "string"
        ? { ...row, preview: bounded(shown["preview"]) }
        : { ...row },
    ]
  })
}

/** `failure` (a thread or remote failure) with its candidates projected; the list is read only for thread candidates. */
export async function projectedCandidates<F extends { readonly details?: Readonly<Record<string, unknown>> }>(
  failure: F,
  reads: boolean,
  listRows: () => Promise<readonly Row[]>,
): Promise<F> {
  const candidates = failure.details?.["candidates"]
  if (!Array.isArray(candidates)) return failure
  const threadCandidates = candidates.some((candidate) => Object(candidate)["thread"] !== undefined)
  const projected = listProjectedCandidates(candidates, threadCandidates ? await listRows() : [], () => reads)
  return carryProvenance(failure, { ...failure, details: { ...failure.details, candidates: projected } })
}
