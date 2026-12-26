// #17746. Two processes share one memory repository. Note texts live in immutable segment files addressed by git blob
// id; each process keeps a text it cannot find in a segment in its own heap. HEAD moves once (blob "a" becomes "b").
// A process loads (list segments, adopt what they hold, read the rest from git), writes a segment under a lock it may
// also never get, and removes a segment a newer one has covered for the grace period. A load with nothing to write takes
// the lock for that removal alone. A process can die while
// writing. Text is a number: 1 for blob "a", 2 for blob "b", 0 for a file that is gone or incomplete.
type Place = "none" | "heap" | "old" | "new"
type Phase = "listed" | "writing" | "written" | "cleaning"
type File = "absent" | "temp" | "published" | "removed"

let head = 1
let oldFile: File = "absent"
let newFile: File = "absent"
let oldHolds = 0
let newHolds = 0
let newSettled = false
let lock = 0
let phase: Phase = "listed"
let revision1 = 0
let revision2 = 0
let place1: Place = "none"
let place2: Place = "none"
let answer1 = 0
let answer2 = 0
let lost1 = false
let lost2 = false
let wrote1 = false
let wrote2 = false
let deaths = 0
let heldAfterWrite = false

// What a read gets: whatever the complete file holds, or nothing.
function served(place: Place, revision: number): number {
  if (place === "old") return oldFile === "published" ? oldHolds : 0
  if (place === "new") return newFile === "published" ? newHolds : 0
  return place === "heap" ? revision : 0
}

function find(revision: number): Place {
  if (newFile === "published" && newHolds === revision) return "new"
  if (oldFile === "published" && oldHolds === revision) return "old"
  return "heap"
}

export function commit() {
  if (head === 2) return
  head = 2
}

// The loads of one process run one after another: a load that overlaps the write of the load before it leaves that
// write's notes behind.
export function load(second: boolean) {
  if (lock === (second ? 2 : 1)) return
  if (second) {
    if (revision2 === head && !lost2) return
    revision2 = head
    lost2 = false
    place2 = find(head)
    answer2 = 0
  } else {
    if (revision1 === head && !lost1) return
    revision1 = head
    lost1 = false
    place1 = find(head)
    answer1 = 0
  }
}

// Ranking reads the text. A file that went away is reported and the next load reads git again.
export function read(second: boolean) {
  const place = second ? place2 : place1
  const revision = second ? revision2 : revision1
  if (place === "none" || revision === 0) return
  const text = served(place, revision)
  if (second) {
    if (text === 0) lost2 = true
    else answer2 = text
  } else {
    if (text === 0) lost1 = true
    else answer1 = text
  }
}

export function acquire(second: boolean) {
  const place = second ? place2 : place1
  if (place !== "heap" || lock !== 0) return
  if (second ? wrote2 : wrote1) return
  lock = second ? 2 : 1
  phase = "listed"
}

function oldCovered(): boolean {
  return oldFile === "published" && (oldHolds !== head || (newSettled && newHolds === head))
}

// The check runs before the lock is taken, so removeOld makes it again.
export function acquireToClean(second: boolean) {
  if (lock !== 0 || (second ? revision2 : revision1) === 0 || !oldCovered()) return
  lock = second ? 2 : 1
  phase = "cleaning"
}

// Under the lock the segments are listed again: another process may have written this blob meanwhile.
export function beginWrite(second: boolean) {
  if (lock !== (second ? 2 : 1) || phase !== "listed") return
  const revision = second ? revision2 : revision1
  if (find(revision) !== "heap") return
  if (oldFile === "absent") {
    oldFile = "temp"
    oldHolds = revision
  } else if (newFile === "absent") {
    newFile = "temp"
    newHolds = revision
  } else return
  phase = "writing"
}

// The rename makes the whole file visible at once.
export function publish(second: boolean) {
  if (lock !== (second ? 2 : 1) || phase !== "writing") return
  if (oldFile === "temp") oldFile = "published"
  else newFile = "published"
  phase = "written"
  if (second) wrote2 = true
  else wrote1 = true
}

// After the write the notes in the heap move to the segment that holds their blob.
export function release(second: boolean) {
  if (lock !== (second ? 2 : 1) || phase === "writing") return
  lock = 0
  if (second) {
    if (place2 === "heap") place2 = find(revision2)
    if (phase === "written" && place2 === "heap") heldAfterWrite = true
  } else {
    if (place1 === "heap") place1 = find(revision1)
    if (phase === "written" && place1 === "heap") heldAfterWrite = true
  }
}

// A writer dies before its rename: its temp file is never read, and a contender takes the lock over.
export function die(second: boolean) {
  if (deaths === 1 || lock !== (second ? 2 : 1) || phase !== "writing") return
  deaths = 1
  if (oldFile === "temp") oldFile = "absent"
  else newFile = "absent"
  lock = 0
  if (second) {
    revision2 = 0
    place2 = "none"
    answer2 = 0
  } else {
    revision1 = 0
    place1 = "none"
    answer1 = 0
  }
}

export function gracePasses() {
  if (newFile !== "published" || newSettled) return
  newSettled = true
}

export function removeOld(second: boolean) {
  if (lock !== (second ? 2 : 1) || (phase !== "listed" && phase !== "cleaning") || oldFile !== "published") return
  const covered = oldCovered()
  if (!covered) return
  oldFile = "removed"
}

/** A ranking uses the text of the revision its process loaded, or none. */
export const answersAreExact = () =>
  (answer1 === 0 || answer1 === revision1) && (answer2 === 0 || answer2 === revision2)
/** No process ever adopts a file whose write has not finished. */
export const adoptedFilesAreComplete = () =>
  (place1 !== "old" && place2 !== "old") || oldFile === "published" || oldFile === "removed"
/** Two processes that load the same blob never both write it. */
export const blobWrittenOnce = () => oldFile !== "published" || newFile !== "published" || oldHolds !== newHolds
/** The only text of the current HEAD is not removed. */
export const liveTextKept = () => !(oldFile === "removed" && oldHolds === head && newFile !== "published")
/** A process that finished its own write holds none of the notes it loaded in its heap. */
export const writeEmptiesHeap = () => !heldAfterWrite
