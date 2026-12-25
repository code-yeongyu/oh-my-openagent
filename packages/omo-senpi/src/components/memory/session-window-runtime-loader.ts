// The bounded session window and its fold ship in the lazily loaded recall sidecar
// (#omo-recall-store-runtime), keeping their code out of the omo.js main bundle. One import is shared per
// process; a failed import is not cached so the next hook retries.
let pending: Promise<typeof import("#omo-recall-store-runtime")> | undefined

export function loadSessionWindowRuntime(): Promise<typeof import("#omo-recall-store-runtime")> {
  pending ??= import("#omo-recall-store-runtime").catch((error: unknown) => {
    pending = undefined
    throw error
  })
  return pending
}
