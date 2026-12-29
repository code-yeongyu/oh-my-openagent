// #17391. One session JSONL and two pending team message IDs.
// The scanner keeps a per-file cursor: inode, last verified newline-terminated line
// offset and known envelope messageId values. Appends, unterminated tails, truncation
// (size shrink) and rotation (new inode with the same line count) bound the graph.
// A truncation is observed by the next scan before new lines are appended, matching
// a reset decided only from the size and inode seen at scan time.
type PartialId = 0 | 1 | 2

let inode = 0
let lines = 0
let lineAAt = 0
let lineBAt = 0
let partial: PartialId = 0
let cursorInode = -1
let cursor = 0
let knownA = false
let knownB = false
let pendingA = true
let pendingB = true
let deliveredA = false
let deliveredB = false
let validDeliveryA = false
let validDeliveryB = false
let missedA = false
let missedB = false
let answeredA = false
let answerA = false
let answerLineA = 0
let answeredB = false
let answerB = false
let answerLineB = 0
let events = 0
let shrunk = false

function resetCursor() {
  cursorInode = inode
  cursor = 0
  knownA = false
  knownB = false
}

function scanNewLines() {
  if (cursorInode !== inode) resetCursor()
  if (lines < cursor) resetCursor()
  if (lineAAt > cursor) knownA = true
  if (lineBAt > cursor) knownB = true
  cursor = lines
  shrunk = false
}

export function appendCompleteA() {
  if (lineAAt !== 0 || partial !== 0 || events === 4 || shrunk) return
  lineAAt = lines + 1
  lines = lines + 1
  events = events + 1
}

export function appendCompleteB() {
  if (lineBAt !== 0 || partial !== 0 || events === 4 || shrunk) return
  lineBAt = lines + 1
  lines = lines + 1
  events = events + 1
}

export function appendPartialA() {
  if (partial !== 0 || events === 4 || shrunk) return
  partial = 1
  events = events + 1
}

export function appendPartialB() {
  if (partial !== 0 || events === 4 || shrunk) return
  partial = 2
  events = events + 1
}

export function finishPartial() {
  if (partial === 0 || events === 4 || shrunk) return
  if (partial === 1) {
    if (lineAAt !== 0) return
    lineAAt = lines + 1
  } else {
    if (lineBAt !== 0) return
    lineBAt = lines + 1
  }
  lines = lines + 1
  partial = 0
  events = events + 1
}

export function truncate() {
  if (events === 4 || (lines === 0 && partial === 0)) return
  lines = 0
  lineAAt = 0
  lineBAt = 0
  partial = 0
  shrunk = true
  events = events + 1
}

export function rotateSameLines() {
  if (inode === 1 || events === 4 || lines === 0 || shrunk) return
  inode = 1
  lineAAt = 0
  lineBAt = 0
  partial = 0
  events = events + 1
}

export function lookupA() {
  scanNewLines()
  answeredA = true
  answerA = knownA
  answerLineA = lineAAt
}

export function lookupB() {
  scanNewLines()
  answeredB = true
  answerB = knownB
  answerLineB = lineBAt
}

export function checkAcks() {
  scanNewLines()
  if (pendingA && knownA) {
    if (lineAAt > 0) validDeliveryA = true
    pendingA = false
    deliveredA = true
  }
  if (pendingB && knownB) {
    if (lineBAt > 0) validDeliveryB = true
    pendingB = false
    deliveredB = true
  }
  if (pendingA && lineAAt > 0) missedA = true
  if (pendingB && lineBAt > 0) missedB = true
}

export const lookupMatchesFile = () =>
  (!answeredA || ((!answerA || answerLineA > 0) && (answerA || answerLineA === 0))) &&
  (!answeredB || ((!answerB || answerLineB > 0) && (answerB || answerLineB === 0)))
export const durablePendingDelivered = () => !missedA && !missedB
export const deliveredOnlyWhenPresent = () => (!deliveredA || validDeliveryA) && (!deliveredB || validDeliveryB)
