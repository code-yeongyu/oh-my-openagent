// #17368. provisionLauncher unpacks the main payload, copies the executable, then unpacks the optional bundled shell
// into one runtime directory. Processes share that directory, so every filesystem call below is its own step.
// Assumption: one version has one set of shell bytes. Two builds of one version with different shells never run at
// once, so replaceBuild waits until nothing runs; the code does not enforce that.
type Proc = "p1" | "p2"
type Build = "old" | "new"

let build: Build = "old" // the build the live processes run
let embedded: "intact" | "corrupt" = "intact" // the stored bash.exe bytes inside that build
let mainMarker: "none" | Build = "none"
let shellMarker: "none" | Build = "none"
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
let attempted = { p1: false, p2: false }
let sawGap = { p1: false, p2: false } // a shell file was missing or wrong when this start looked
let executable = false
let room: 1 | 3 = 1 // how many files as large as the executable or bash.exe fit beside the main payload

// The order of provisionLauncher.
const AFTER_MAIN = "copy"
const AFTER_COPY = "check"
const AFTER_SHELL = "running"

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

// A different build of the same version starts in the same directory once nothing runs from it.
export function replaceBuild(next: Build, bytes: "intact" | "corrupt") {
  if (phase.p1 !== "idle" || phase.p2 !== "idle") return
  build = next
  embedded = bytes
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
  sawGap[id] = bash !== build || rest !== build
  phase[id] = shellMarker === build && bash === build && rest === build ? AFTER_SHELL : "sweep"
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
  attempted[id] = true
  if (ok) shellMarker = "none"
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
  attempted[id] = false
  sawGap[id] = false
  phase[id] = "idle"
}

const startsWithIntactMain = (id: Proc) => phase[id] !== "refused" || (mainMarker === build && embedded === "corrupt")
export const intactPayloadAlwaysStarts = () => startsWithIntactMain("p1") && startsWithIntactMain("p2")

export const shellMarkerMeansEveryFile = () =>
  shellMarker === "none" || ((bash === shellMarker || (bash === "none" && removed)) && rest === shellMarker)

// Only a file removed after this start had looked may stay missing.
const retried = (id: Proc) =>
  phase[id] !== "running" || (bash === build && rest === build) || attempted[id] || (removed && !sawGap[id])
export const incompleteShellIsRetried = () => retried("p1") && retried("p2")

export const corruptBytesNeverInstalled = () => bash !== "corrupt"

const settledClean = (id: Proc) => (phase[id] !== "running" && phase[id] !== "refused") || !temp[id]
export const settledPassLeavesNoTemp = () => settledClean("p1") && settledClean("p2")

export const shellNeverTakesTheExecutablesSpace = () => phase.p1 !== "starved" && phase.p2 !== "starved"

const ownTemp = (id: Proc) => phase[id] !== "rename" || temp[id]
export const sweepSparesLiveWriters = () => ownTemp("p1") && ownTemp("p2")

const sweptOwn = (id: Proc) => phase[id] !== "clear" || !leftover[id]
export const sweepRemovesOwnLeftover = () => sweptOwn("p1") && sweptOwn("p2")
