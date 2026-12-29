// #17368. provisionLauncher unpacks the main payload, copies the executable, then unpacks the optional bundled shell
// into one runtime directory. Processes share that directory, so every filesystem call below is its own step, and a
// kill can fall between any two (#17803, #17738). One file stands for the whole main payload.
// Assumption: one version has one set of shell bytes. Two builds of one version with different shells never run at
// once, so replaceBuild waits until nothing runs; the code does not enforce that. Another build's executable counts as
// this one's: replacing it needs room beside the installed shell, which is left out.
// The two processes are interchangeable. The only running one is always p1, so the states with its mirror image are left
// out; see start and end.
type Proc = "p1" | "p2"
type Build = "old" | "new"

const build: Build = "new" // the build the live processes run
let embedded: "intact" | "corrupt" = "intact" // the stored bash.exe bytes inside that build
let mainMarker: "none" | Build = "none"
let mainFile: "none" | "short" | Build = "none"
let shellMarker: "none" | Build = "none"
let restoredMarker: "none" | Build = "none" // the build whose lost file was already put back once
let bash: "none" | "damaged" | "corrupt" | Build = "none"
let removed = false // bash.exe was taken away and no start has put it back yet
let rest: "none" | Build = "none" // sh.exe, tools/timeout.exe and the notices
let phase: Record<
  Proc,
  | "idle"
  | "main"
  | "placeMain"
  | "markMain"
  | "copy"
  | "placeCopy"
  | "sweep"
  | "check"
  | "judgeRestored" // .restored named this build when it was read
  | "judge"
  | "clear"
  | "note"
  | "temp"
  | "rename"
  | "rest"
  | "mark"
  | "running"
  | "refused"
  | "starved" // the shell's files took the space the executable needed
> = { p1: "idle", p2: "idle" }
let temp = { p1: false, p2: false }
let leftover: Record<Proc, "none" | "copy" | "shell"> = { p1: "none", p2: "none" } // of an earlier, killed run
// What this start found: "gap" without its build's marker, "lost" files under that marker, or files lost "again".
// "tried" replaces all but a recorded "lost" once the pass has begun. "mistaken" is a repair in progress taken for "again".
let saw: Record<Proc, "whole" | "gap" | "lost" | "again" | "mistaken" | "tried"> = { p1: "whole", p2: "whole" }
let executable: "none" | "partial" | "whole" = "none"
let room: 1 | 3 = 1 // how many files as large as the executable or bash.exe fit beside the main payload

// The order of provisionLauncher.
const AFTER_MAIN = "copy"
const AFTER_COPY = "sweep"
const AFTER_SHELL = "running"

const swapped = (owner: "none" | Build) => (owner === "none" ? "none" : owner === "new" ? "old" : "new")
const count = (present: boolean) => (present ? 1 : 0)
const copying = (id: Proc) => temp[id] && phase[id] === "placeCopy"
const shellFiles = () =>
  count(bash !== "none") +
  count(temp.p1 && !copying("p1")) +
  count(temp.p2 && !copying("p2")) +
  count(leftover.p1 === "shell") +
  count(leftover.p2 === "shell")
const copies = () =>
  count(executable === "whole") +
  count(copying("p1")) +
  count(copying("p2")) +
  count(leftover.p1 === "copy") +
  count(leftover.p2 === "copy")

// The process is gone. A killed writer leaves only its own uniquely named temporary file.
function end(id: Proc) {
  if (temp[id]) leftover[id] = copying(id) ? "copy" : "shell"
  temp[id] = false
  saw[id] = "whole"
  phase[id] = "idle"
  if (id === "p1" && phase.p2 !== "idle") {
    phase = { p1: phase.p2, p2: "idle" }
    temp = { p1: temp.p2, p2: false }
    saw = { p1: saw.p2, p2: "whole" }
    leftover = { p1: leftover.p2, p2: leftover.p1 }
  }
}

export function resizeDisk(next: 1 | 3) {
  room = next
}

// A build from before #17803 copied straight to the final name and was killed. The file can have the full size.
export function leavePartialCopy() {
  if (executable !== "none" || phase.p1 !== "idle") return
  executable = "partial"
}

// An earlier interrupted writer or a disk fault left a wrong bash.exe where no marker vouches for it. Never after a
// removal, so `removed` always means a missing file.
export function damageUnmarkedFile() {
  if (executable !== "whole" || removed || bash !== "none" || shellMarker !== "none") return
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
  if (phase.p1 !== "idle") return
  embedded = bytes
  if (mainFile !== "short") mainFile = swapped(mainFile)
  mainMarker = swapped(mainMarker)
  shellMarker = swapped(shellMarker)
  restoredMarker = swapped(restoredMarker)
  rest = swapped(rest)
  if (bash === "new") bash = "old"
  else if (bash === "old") bash = "new"
}

export function start(id: Proc) {
  if (phase[id] !== "idle" || (id === "p2" && phase.p1 === "idle")) return
  phase[id] = mainMarker === build ? AFTER_MAIN : "main"
}

// Withdraws the marker first, also one that another start wrote since this one looked. The bytes go to a temporary file, which nobody else reads.
export function writeMain(id: Proc) {
  if (phase[id] !== "main") return
  mainMarker = "none"
  phase[id] = "placeMain"
}

export function renameMain(id: Proc, ok: boolean) {
  if (phase[id] !== "placeMain") return
  if (ok) mainFile = build
  if (mainFile === build) phase[id] = "markMain"
  else end(id)
}

export function markMain(id: Proc, ok: boolean) {
  if (phase[id] !== "markMain") return
  if (ok) {
    mainMarker = build
    phase[id] = AFTER_MAIN
  } else end(id)
}

// Compares the bytes, or finds them verified before, and sweeps the copies of killed runs.
export function copyExecutable(id: Proc) {
  if (phase[id] !== "copy") return
  leftover = {
    p1: leftover.p1 === "copy" ? "none" : leftover.p1,
    p2: leftover.p2 === "copy" ? "none" : leftover.p2,
  }
  if (executable === "whole") phase[id] = AFTER_COPY
  else if (copies() + shellFiles() < room) {
    temp[id] = true
    phase[id] = "placeCopy"
  } else if (shellFiles() > 0) phase[id] = "starved"
  else end(id)
}

// A wrong file in use is moved aside in the same step: nobody starts a file that is not whole.
export function renameExecutable(id: Proc, ok: boolean) {
  if (phase[id] !== "placeCopy") return
  temp[id] = false
  if (ok) executable = "whole"
  if (executable === "whole") phase[id] = AFTER_COPY
  else end(id)
}

// Every start removes the files of killed runs only. A refused removal is left out: the start goes on without it.
export function sweepLeftovers(id: Proc) {
  if (phase[id] !== "sweep") return
  leftover = {
    p1: leftover.p1 === "shell" ? "none" : leftover.p1,
    p2: leftover.p2 === "shell" ? "none" : leftover.p2,
  }
  phase[id] = "check"
}

export function readFirstMarker(id: Proc) {
  if (phase[id] !== "check") return
  phase[id] = restoredMarker === build ? "judgeRestored" : "judge"
}

export function checkShellMarker(id: Proc) {
  if (phase[id] !== "judgeRestored" && phase[id] !== "judge") return
  const restored = phase[id] === "judgeRestored"
  const marked = shellMarker === build
  const whole = bash === build && rest === build
  const again = shellMarker === build ? "again" : "mistaken"
  saw[id] = whole ? "whole" : !marked ? "gap" : restored ? again : "lost"
  phase[id] = (whole && marked) || saw[id] === "again" || saw[id] === "mistaken" ? AFTER_SHELL : "clear"
}

// Another build's marker stops vouching before the first file changes.
export function clearShellMarker(id: Proc, ok: boolean) {
  if (phase[id] !== "clear") return
  if (ok) shellMarker = "none"
  phase[id] = ok ? (saw[id] === "lost" ? "note" : "temp") : AFTER_SHELL
  if (!ok || saw[id] !== "lost") saw[id] = "tried"
}

// The repair is recorded before the first file, so a kill later cannot hide it.
export function noteRepair(id: Proc, ok: boolean) {
  if (phase[id] !== "note") return
  if (ok) restoredMarker = build
  else saw[id] = "tried"
  phase[id] = ok ? "temp" : AFTER_SHELL
}

// Checking the stored bytes first touches nothing that another process sees, so it is no step of its own.
export function writeTemp(id: Proc, ok: boolean) {
  if (phase[id] !== "temp") return
  if (embedded === "corrupt") phase[id] = "refused"
  else if (ok && copies() + shellFiles() < room) {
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

// A normal exit, or a kill at any point.
export function exit(id: Proc) {
  if (phase[id] === "idle") return
  end(id)
}

const startsWithIntactMain = (id: Proc) => phase[id] !== "refused" || (mainFile === build && embedded === "corrupt")
export const intactPayloadAlwaysStarts = () => startsWithIntactMain("p1") && startsWithIntactMain("p2")

export const mainMarkerMeansEveryFile = () => mainMarker === "none" || mainFile === mainMarker

// The launcher starts the copy once its own passes have ended.
export const onlyAWholeExecutableRuns = () =>
  executable === "whole" || (phase.p1 !== "running" && phase.p2 !== "running")

export const shellMarkerMeansEveryFile = () =>
  shellMarker === "none" || ((bash === shellMarker || (bash === "none" && removed)) && rest === shellMarker)

export const repairInProgressIsNoSecondLoss = () => saw.p1 !== "mistaken" && saw.p2 !== "mistaken"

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

const ownTemp = (id: Proc) => (phase[id] !== "rename" && phase[id] !== "placeCopy") || temp[id]
export const sweepSparesLiveWriters = () => ownTemp("p1") && ownTemp("p2")

// Each kind has its own sweep, which every start passes, also one that will find a complete shell.
const sweptOwn = (id: Proc) =>
  (phase[id] !== "check" || leftover[id] !== "shell") && (phase[id] !== "placeCopy" || leftover[id] !== "copy")
export const sweepRemovesOwnLeftover = () => sweptOwn("p1") && sweptOwn("p2")

const stopped = (id: Proc) => saw[id] !== "again" || phase[id] === "running"
export const secondLossIsNotUnpackedAgain = () => stopped("p1") && stopped("p2")

const recorded = (id: Proc) =>
  saw[id] !== "lost" || restoredMarker === build || ["clear", "note", "running"].includes(phase[id])
export const repairIsRecordedFirst = () => recorded("p1") && recorded("p2")
