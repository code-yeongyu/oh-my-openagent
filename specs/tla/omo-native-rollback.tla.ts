// #17443: runRollbackPrepare with shard metadata and two present stores.
// The first plan names A. The second names A or A and B. Both records
// remain stable and each migration call returns. A preview is not a write.
type Phase = "discover" | "plan" | "status" | "migrate" | "refused" | "done"
type Ownership = "unknown" | "generation" | "claim" | "dead"
let phase: Phase = "discover"
let index = false
let explicit = false
let override = false
let preview = false
let plans = 0
let distinct = 0
let checked = 0
let last: Ownership = "unknown"
let dead = 0
let calls = 0
let writes = 0

/** @fair */
export function discover(present: boolean, storeFlag: boolean, allowMissing: boolean, dryRun: boolean) {
  if (phase !== "discover") return
  index = present
  explicit = storeFlag
  override = allowMissing
  preview = dryRun
  phase = !present && !storeFlag && !allowMissing ? "refused" : "plan"
}

/** @fair */
export function plan(alsoB: boolean) {
  if (phase !== "plan") return
  plans++
  if (plans === 2) {
    distinct = alsoB ? 2 : 1
    phase = "status"
  }
}

// A complete report from exit 0 or 3 can establish that a socket is dead.
/** @fair */
export function status(result: Ownership) {
  if (phase !== "status") return
  last = result
  checked++
  if (result !== "dead") {
    phase = "refused"
    return
  }
  dead++
  if (checked === distinct) phase = "migrate"
}

/** @fair */
export function migrate() {
  if (phase !== "migrate") return
  calls++
  if (!preview) writes++
  if (calls === 2) phase = "done"
}

export const coverageGate = () =>
  phase === "discover" || (phase === "refused" && plans === 0) === (!index && !explicit && !override)
export const planAllFirst = () => phase !== "status" || plans === 2
export const checkOnce = () => checked <= distinct && (phase !== "status" || checked < distinct)
export const refuseUnverified = () => checked === 0 || (phase === "refused") === (last !== "dead")
export const preflightAll = () =>
  (phase !== "migrate" && calls === 0) || (plans === 2 && checked === distinct && dead === distinct)
export const dryRunNeverWrites = () => writes === (preview ? 0 : calls)
export const visitBoth = () => calls <= 2 && (phase === "done") === (calls === 2)
/** @eventually */
export const settles = () => phase === "done" || phase === "refused"
