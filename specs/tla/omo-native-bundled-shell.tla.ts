// #17368. provisionLauncher unpacks the main payload, copies the executable, then unpacks the optional bundled shell
// into one runtime directory. Processes share that directory, so every filesystem call below is its own step.
// Assumption: one version has one set of shell bytes. Two builds of one version with different shells never run at
// once, so replaceBuild waits until nothing runs; the code does not enforce that.
type Proc = "p1" | "p2"
type Build = "old" | "new"

const build: Build = "new" // the build the live processes run
let embedded: "intact" | "corrupt" = "intact" // the stored bash.exe bytes inside that build
let mainMarker: "none" | Build = "none"
let shellMarker: "none" | Build = "none"
let restoredMarker: "none" | Build = "none" // the build whose lost file was already put back once
let bash: "none" | "damaged" | "corrupt" | Build = "none"
let removed = false // bash.exe was taken away and no start has put it back yet
let rest: "none" | Build = "none" // sh.exe, tools/timeout.exe and the notices
let phase: Record<
  Proc,
  | "idle"
  | "main"
  | "copy"
  | "check"
  | "sweep"
  | "clear"
  | "note"
  | "load"
  | "temp"
  | "rename"
  | "rest"
  | "mark"
  | "running"
  | "refused"
  | "halted"
  | "starved" // the shell's files took the space the executable needed
> = { p1: "idle", p2: "idle" }
let temp = { p1: false, p2: false }
let leftover = { p1: false, p2: false } // the temporary file of an earlier, killed run
// What this start found: "gap" without its build's marker, "lost" files under that marker, or files lost "again".
// "tried" replaces all but a recorded "lost" once the pass has begun.
let saw: Record<Proc, "whole" | "gap" | "lost" | "again" | "tried"> = { p1: "whole", p2: "whole" }
let executable = false
let room: 1 | 3 = 1 // how many files as large as the executable or bash.exe fit beside the main payload

// The order of provisionLauncher.
const AFTER_MAIN = "copy"
const AFTER_COPY = "check"
const AFTER_SHELL = "running"

const swapped = (owner: "none" | Build) => (owner === "none" ? "none" : owner === "new" ? "old" : "new")
const count = (present: boolean) => (present ? 1 : 0)
const shellFiles = () =>
  count(bash !== "none") + count(temp.p1) + count(temp.p2) + count(leftover.p1) + count(leftover.p2)

export function resizeDisk(next: 1 | 3) {
  room = next
}

// An earlier interrupted writer or a disk fault left a wrong bash.exe where no marker vouches for it. Never after a
// removal, so `removed` always means a missing file.
export function damageUnmarkedFile() {
  if (!executable || removed || bash !== "none" || shellMarker !== "none") return
  bash = "damaged"
}

// Antivirus software or a person deletes bash.exe at any time, also under a valid marker.
export function removeBash() {
  if (bash === "none") return
  bash = "none"
  removed = true
}

// The other build of the same version starts in the same directory once nothing runs from it. The two are
// interchangeable, so `build` stays "new" and the files change sides: half the states, the same behavior.
export function replaceBuild(bytes: "intact" | "corrupt") {
  if (phase.p1 !== "idle" || phase.p2 !== "idle") return
  embedded = bytes
  mainMarker = swapped(mainMarker)
  shellMarker = swapped(shellMarker)
  restoredMarker = swapped(restoredMarker)
  rest = swapped(rest)
  if (bash === "new") bash = "old"
  else if (bash === "old") bash = "new"
}

export function start(id: Proc) {
  if (phase[id] !== "idle") return
  phase[id] = mainMarker === build ? AFTER_MAIN : "main"
}

export function unpackMain(id: Proc, ok: boolean) {
  if (phase[id] !== "main") return
  if (ok) mainMarker = build
  phase[id] = ok ? AFTER_MAIN : "halted"
}

export function copyExecutable(id: Proc) {
  if (phase[id] !== "copy") return
  if (executable || shellFiles() < room) {
    executable = true
    phase[id] = AFTER_COPY
  } else phase[id] = "starved"
}

export function checkShellMarker(id: Proc) {
  if (phase[id] !== "check") return
  const whole = bash === build && rest === build
  const lost = restoredMarker === build ? "again" : "lost"
  saw[id] = whole ? "whole" : shellMarker === build ? lost : "gap"
  phase[id] = (whole && shellMarker === build) || saw[id] === "again" ? AFTER_SHELL : "sweep"
}

// Removes the files of killed runs only. A refused removal is left out: the pass goes on as if nothing was swept.
export function sweepLeftovers(id: Proc) {
  if (phase[id] !== "sweep") return
  leftover = { p1: false, p2: false }
  phase[id] = "clear"
}

// Another build's marker stops vouching before the first file changes.
export function clearShellMarker(id: Proc, ok: boolean) {
  if (phase[id] !== "clear") return
  if (ok) shellMarker = "none"
  phase[id] = ok ? (saw[id] === "lost" ? "note" : "load") : AFTER_SHELL
  if (!ok || saw[id] !== "lost") saw[id] = "tried"
}

// The repair is recorded before the first file, so a kill later cannot hide it.
export function noteRepair(id: Proc, ok: boolean) {
  if (phase[id] !== "note") return
  if (ok) restoredMarker = build
  else saw[id] = "tried"
  phase[id] = ok ? "load" : AFTER_SHELL
}

export function loadBash(id: Proc) {
  if (phase[id] !== "load") return
  phase[id] = embedded === "intact" ? "temp" : "refused"
}

export function writeTemp(id: Proc, ok: boolean) {
  if (phase[id] !== "temp") return
  if (ok && count(executable) + shellFiles() < room) {
    temp[id] = true
    phase[id] = "rename"
  } else phase[id] = bash === build ? "rest" : AFTER_SHELL
}

export function renameBash(id: Proc, ok: boolean) {
  if (phase[id] !== "rename") return
  temp[id] = false
  if (ok) bash = embedded === "intact" ? build : "corrupt"
  if (ok) removed = false
  phase[id] = bash === build ? "rest" : AFTER_SHELL
}

export function placeRest(id: Proc, ok: boolean) {
  if (phase[id] !== "rest") return
  if (ok) rest = build
  phase[id] = rest === build ? "mark" : AFTER_SHELL
}

export function markShell(id: Proc, ok: boolean) {
  if (phase[id] !== "mark") return
  if (ok) shellMarker = build
  phase[id] = AFTER_SHELL
}

// A normal exit, or a kill at any point; a killed writer leaves only its own uniquely named temporary file.
export function exit(id: Proc) {
  if (phase[id] === "idle") return
  if (temp[id]) leftover[id] = true
  temp[id] = false
  saw[id] = "whole"
  phase[id] = "idle"
}

const startsWithIntactMain = (id: Proc) => phase[id] !== "refused" || (mainMarker === build && embedded === "corrupt")
export const intactPayloadAlwaysStarts = () => startsWithIntactMain("p1") && startsWithIntactMain("p2")

export const shellMarkerMeansEveryFile = () =>
  shellMarker === "none" || ((bash === shellMarker || (bash === "none" && removed)) && rest === shellMarker)

// Only a file removed after this start had looked, or removed again after its one repair, may stay missing.
const mayStayMissing = (id: Proc) =>
  removed && (saw[id] === "whole" || (saw[id] === "again" && restoredMarker === build))
const tried = (id: Proc) => saw[id] === "tried" || (saw[id] === "lost" && restoredMarker === build)
const retried = (id: Proc) =>
  phase[id] !== "running" || (bash === build && rest === build) || tried(id) || mayStayMissing(id)
export const incompleteShellIsRetried = () => retried("p1") && retried("p2")

export const corruptBytesNeverInstalled = () => bash !== "corrupt"

const settledClean = (id: Proc) => (phase[id] !== "running" && phase[id] !== "refused") || !temp[id]
export const settledPassLeavesNoTemp = () => settledClean("p1") && settledClean("p2")

export const shellNeverTakesTheExecutablesSpace = () => phase.p1 !== "starved" && phase.p2 !== "starved"

const ownTemp = (id: Proc) => phase[id] !== "rename" || temp[id]
export const sweepSparesLiveWriters = () => ownTemp("p1") && ownTemp("p2")

const sweptOwn = (id: Proc) => phase[id] !== "clear" || !leftover[id]
export const sweepRemovesOwnLeftover = () => sweptOwn("p1") && sweptOwn("p2")

const stopped = (id: Proc) => saw[id] !== "again" || phase[id] === "running"
export const secondLossIsNotUnpackedAgain = () => stopped("p1") && stopped("p2")

const recorded = (id: Proc) =>
  saw[id] !== "lost" || restoredMarker === build || ["sweep", "clear", "note", "running"].includes(phase[id])
export const repairIsRecordedFirst = () => recorded("p1") && recorded("p2")
