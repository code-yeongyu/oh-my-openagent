// #18325. When openRemote() may say that a session does not exist. The session exists for the whole lookup: an engine runs
// it, its transcript lies in one of two folders, or both. It may be parked, opened again by either engine, and its file may
// be renamed, moved or unreadable for a while, in any await gap. The second engine may die, come back and register late.
// Assumed: a transcript moves by a rename, which marks the folder it leaves, or with its own folder, which marks that folder,
// and its header names one session for good. A folder further up that changes places and comes back is left out.
// Left out: which refusal the caller gets, and the time a lookup takes.
type Place = "none" | "a" | "b"
type Engine = "none" | "operator" | "shard"
type Step = "engines" | "shard" | "check" | "listA" | "listB" | "open" | "done"
let runs: Engine = "operator"
let file: Place = "none"
let readable = true
let shard: "dead" | "alive" = "alive"
let registered = false // the second engine is in the registry
let busy = false // it runs and does not answer now
let moves = 0 // folder changes, bounded by the environment
let folders = 0 // the folders' own change marks
let behind = 0 // the marks of the folders a link leads through

let step: Step = "engines"
let asked: "absent" | "dead" | "alive" = "absent" // what this round knows of the second engine
let sawA = false
let sawB = false
let unclear = false
let before = 0 // the folders' marks as the reading began
let behindBefore = 0 // the same for the folders behind links
let round = 0
let answer: "none" | "found" | "cannot_say" | "not_found" = "none"

// The session may as well be a new one of the second engine, which no transcript shows yet.
export function startsOnShard() {
  if (step !== "engines" || round > 0 || runs !== "operator" || file !== "none" || shard !== "alive") return
  registered = true // an engine registers before it takes a session
  runs = "shard"
}
// The engine writes the transcript before it may park a session.
export function engineWrites() {
  if (runs === "none" || file !== "none") return
  file = "a"
  folders++
}
export function parks() {
  if (runs === "none" || file === "none") return
  runs = "none"
}
export function opensAgain(on: "operator" | "shard") {
  if (runs !== "none" || !readable || (on === "shard" && shard !== "alive")) return
  runs = on
}
export function fileMoves() {
  if (file === "none" || moves >= 4) return
  moves++
  folders++
  file = file === "a" ? "b" : "a"
}
// Both names are links that stay, and the file behind them moves. No folder that is listed changes.
export function movesBehindLinks() {
  if (file === "none" || moves >= 4) return
  moves++
  behind++
  file = file === "a" ? "b" : "a"
}
export function fileUnreadable() {
  if (file === "none" || !readable || moves >= 4) return
  moves++
  readable = false
}
export function fileReadable() {
  readable = true
}
export function shardRegisters() {
  registered = true
}
export function shardComesBack() {
  shard = "alive"
}
export function shardBusy() {
  if (shard === "alive") busy = !busy
}
// A dying engine takes no written conversation with it. One it never wrote is gone, which ends this lookup's premise.
export function shardDies() {
  if (shard !== "alive" || (runs === "shard" && file === "none")) return
  shard = "dead"
  if (runs === "shard") runs = "none"
}

const settle = (value: typeof answer) => {
  answer = value
  step = "done"
}
export function asksOperator() {
  if (step !== "engines") return
  asked = registered ? shard : "absent" // the registry as this round read it
  if (runs === "operator") return settle("found")
  step = "shard"
}
export function asksShard() {
  if (step !== "shard") return
  if (asked !== "absent" && shard === "alive" && busy) return settle("cannot_say")
  if (asked !== "absent" && shard === "alive" && runs === "shard") return settle("found")
  if (asked !== "absent") asked = shard
  step = "check"
}
// The registry read again after the last answer: an engine that came since is asked in a new round.
export function checksRegistry() {
  if (step !== "check") return
  if ((registered ? shard : "absent") !== asked) {
    round++
    if (round >= 2) return settle("cannot_say")
    step = "engines"
    return
  }
  before = folders
  behindBefore = behind
  step = "listA"
}
export function listsA() {
  if (step !== "listA") return
  sawA = file === "a"
  step = "listB"
}
export function listsB() {
  if (step !== "listB") return
  sawB = file === "b"
  step = "open"
}
// Opens what was listed. A name that is gone by now, or that cannot be read, proves nothing.
export function opens() {
  if (step !== "open") return
  if (sawA || sawB) {
    if ((sawA ? file === "a" : file === "b") && readable) return settle("found")
    unclear = true
  }
  if (unclear) return settle("cannot_say")
  settle(folders === before && behind === behindBefore ? "not_found" : "cannot_say")
}

export const existingIsNeverAbsent = () => answer !== "not_found"
export const anAnswerEndsIt = () => (answer === "none") === (step !== "done")
