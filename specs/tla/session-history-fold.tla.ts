// One shared history fold answers every component that looks for its own records
// (packages/omo-senpi/src/extension/session-fold.ts). The engine keeps the fold per session load and adds only entries
// appended since; a reload drops it. "early" is a component that exists from the start, "late" one that is created at
// any time, also after the session was folded: it is not in that fold and has to read on its own.
let early = 0
let late = 0
let lateCreated = false
let reloads = 0

let folded = false
let foldEarly = 0
let foldLate = 0
let foldHasLate = false

let answeredEarly = 0
let expectedEarly = 0
let answeredLate = 0
let expectedLate = 0

function reduceSharedFold() {
  if (!folded) {
    folded = true
    foldHasLate = lateCreated
  }
  foldEarly = early
  if (foldHasLate) foldLate = late
}

export function appendEarly() {
  if (early === 3) return
  early = early + 1
}

export function appendLate() {
  if (late === 3) return
  late = late + 1
}

export function createLate() {
  if (lateCreated) return
  lateCreated = true
}

export function reload() {
  if (reloads === 2) return
  reloads = reloads + 1
  folded = false
  foldEarly = 0
  foldLate = 0
  foldHasLate = false
}

export function readEarly() {
  reduceSharedFold()
  answeredEarly = foldEarly
  expectedEarly = early
}

export function readLate() {
  if (!lateCreated) return
  reduceSharedFold()
  answeredLate = foldHasLate ? foldLate : late
  expectedLate = late
}

export const everyReadSeesAllRecords = () => answeredEarly === expectedEarly && answeredLate === expectedLate
export const lateIsNeverFoldedBeforeItExists = () => !foldHasLate || lateCreated
