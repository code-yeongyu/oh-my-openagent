// Computer Use observation context. One caller reads one window up to three times while its context can be
// compacted at almost any point, also while a cell is running.
// Models packages/omo-computer-sdk/src/context.ts and session.ts over crates/omo-computer-session/src/diff.rs.
//
// `seen` is the truth: the reads the caller's context holds. `base` and `ref` are what the SDK believes. The host
// changes the first and only then tells the SDK, and the SDK records a read before the caller has it, so the two
// differ in between. The caller may name any earlier read or ref, because its own variables survive a compaction.
//
// Assumed, not checked: nobody acts on the new context before the host has told the SDK of it, and no compaction
// falls between the end of a cell and the arrival of its value.

type Read = "r1" | "r2" | "r3"
type Reads = Record<Read, boolean>

const NO_READS: Reads = { r1: false, r2: false, r3: false }

let seen: Reads = { ...NO_READS }
let base: Reads = { ...NO_READS }
let ref: Reads = { ...NO_READS }
let latest: "none" | Read = "none"
// The host dropped the context and has not told the SDK yet.
let untold = false

// The order of the elements on the screen, and in each read.
let screen: "a" | "b" = "a"
let order: Record<Read, "a" | "b"> = { r1: "a", r2: "a", r3: "a" }

// The cell that runs: its read, the baseline the engine was given, and the one its answer is a diff against.
let phase: "idle" | "walked" | "answered" | "again" | "returned" = "idle"
let reading: Read = "r1"
let asked: "none" | Read = "none"
let against: "none" | Read = "none"
// What the cell did after its read, whether the answer shows the effect of that, and whether it says so.
let later: "nothing" | "read" | "input" = "nothing"
let showsLaterInput = false
let marked = false
let staleRefSent = false

export function observe(since: "none" | Read): void {
  if (phase !== "idle" || untold || latest === "r3") return
  reading = latest === "none" ? "r1" : latest === "r1" ? "r2" : "r3"
  latest = reading
  asked = since !== "none" && base[since] ? since : "none"
  against = "none"
  later = "nothing"
  showsLaterInput = false
  marked = false
  order[reading] = screen
  phase = "walked"
}

/** The engine compares two reads it holds. What the screen does meanwhile is in neither. */
export function decide(): void {
  if (phase !== "walked") return
  if (asked !== "none" && order[asked] === order[reading]) against = asked
  phase = "answered"
}

export function reorder(): void {
  screen = screen === "a" ? "b" : "a"
}

export function laterStep(kind: "read" | "input"): void {
  if (phase !== "answered" || later === "input") return
  later = kind
}

export function compact(): void {
  if (latest === "none" || untold || phase === "returned") return
  seen = { ...NO_READS }
  untold = true
}

export function tellTheSdk(): void {
  if (!untold) return
  base = { ...NO_READS }
  ref = { ...NO_READS }
  untold = false
}

/** The cell is done. A diff that lost its baseline on the way is read again in full first. */
export function handOver(): void {
  if (phase !== "answered" || untold) return
  if (against !== "none" && !base[against]) {
    phase = "again"
    return
  }
  base[reading] = true
  ref[reading] = true
  phase = "returned"
}

/** The full read takes the place of the lost diff. It is as late as the end of the cell. */
export function readAgain(): void {
  if (phase !== "again") return
  order[reading] = screen
  against = "none"
  showsLaterInput = later === "input"
  marked = later !== "nothing"
  phase = "answered"
}

export function arrive(): void {
  if (phase !== "returned") return
  seen[reading] = true
  phase = "idle"
}

/** The cell failed, or the read was not the last step of a chain: its value never reaches the caller. */
export function drop(): void {
  if (phase === "idle" || phase === "returned") return
  phase = "idle"
}

export function useRef(read: Read): void {
  if (untold || phase === "returned") return
  if (!ref[read]) return
  if (!seen[read]) staleRefSent = true
}

const claimsTooMuch = (read: Read) => (base[read] || ref[read]) && !seen[read]

export const theSdkNeverClaimsMoreThanTheCallerHas = () =>
  untold || phase === "returned" || !(claimsTooMuch("r1") || claimsTooMuch("r2") || claimsTooMuch("r3"))

export const everyDiffHasItsBaseline = () => phase !== "returned" || against === "none" || seen[against]

export const noDiffSpansAReorder = () => against === "none" || order[against] === order[reading]

export const aReadOfALaterScreenSaysSo = () => !showsLaterInput || marked

export const noStaleRefIsSent = () => !staleRefSent
