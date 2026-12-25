// #17918. The recall watcher remembers bounded facts of the session branch instead of reading the
// whole branch on every hook. This model checks the incremental read against the full fold.
// Entry codes: 0 user, 1 assistant, 2 assistant grown in place while streaming, 3 compaction.
// Ids are entry creation order (a new entry takes count + 1), so a position is the leaf id and the
// entry count and a branch is at most two entries long: append stops at two and a compaction keeps
// the last entry plus the compaction entry. The bounded facts are the head of the settled entries
// (at most one) and the newest tail entry; views derive cursor, newest assistant and newest user.
// A hook read splits into hookReadStart (the answer computed from the state it saw) and hookReadFinish
// (commit when the session did not move, otherwise start over), so appends, branch switches and
// compactions during a read can overtake it. Reload forgets are covered by the hook tests.
type Code = 0 | 1 | 2 | 3
type Id = 0 | 1 | 2 | 3
type EntryCode = -1 | 0 | 1 | 2 | 3

let branch: Code[] = []
let ids: Id[] = []
let count: Id = 0
let known = false
let knownLeaf: Id = 0
let knownCount: Id = 0
let knownHead: EntryCode = -1
let knownTail: EntryCode = -1
let reading = false
let readLeaf: Id = 0
let readCount: Id = 0
let readHead: EntryCode = -1
let readTail: EntryCode = -1
let observing = false

function presentLeaf(): Id {
  if (ids.length === 0) return 0
  return ids[ids.length - 1] as Id
}

function codeAt(index: number): EntryCode {
  if (index < 0 || index >= branch.length) return -1
  return branch[index] as Code
}

function idAt(index: number): Id {
  if (index < 0 || index >= ids.length) return 0
  return ids[index] as Id
}

function viewCursor(head: EntryCode, tail: EntryCode): number {
  return (head >= 0 ? 1 : 0) + (tail >= 0 ? 1 : 0)
}

function viewNewest(head: EntryCode, tail: EntryCode): number {
  const tailIndex = head >= 0 ? 1 : 0
  if (tail === 1) return tailIndex
  if (tail === 2) return 3 + tailIndex
  if (head === 1) return 0
  if (head === 2) return 3
  return -1
}

function viewUsers(head: EntryCode, tail: EntryCode): number {
  if (tail === 0) return head >= 0 ? 1 : 0
  if (head === 0) return 0
  return -1
}

function foldNewest(): number {
  if (branch.length === 2) {
    const tail = codeAt(1)
    if (tail === 1) return 1
    if (tail === 2) return 4
    const head = codeAt(0)
    if (head === 1) return 0
    if (head === 2) return 3
    return -1
  }
  if (branch.length === 1) {
    const only = codeAt(0)
    if (only === 1) return 0
    if (only === 2) return 3
  }
  return -1
}

function foldUsers(): number {
  if (branch.length === 2) {
    if (codeAt(1) === 0) return 1
    if (codeAt(0) === 0) return 0
    return -1
  }
  if (branch.length === 1 && codeAt(0) === 0) return 0
  return -1
}

function expectedHead(): EntryCode {
  return branch.length === 2 ? codeAt(0) : -1
}

function expectedTail(): EntryCode {
  return branch.length === 0 ? -1 : codeAt(branch.length - 1)
}

// The real algorithm walks parent ids from the new leaf back the added count. With ids in creation
// order, that is the ancestor at branch length - added - 1, which must be the remembered leaf.
function appendedSince(leaf: Id, rememberedCount: Id): number {
  const added = count - rememberedCount
  if (added < 0) return -1
  if (added === 0) {
    if (presentLeaf() !== leaf) return -1
    return 0
  }
  const length = ids.length
  if (added > length) return -1
  const ancestorIndex = length - added - 1
  if (leaf === 0) {
    if (ancestorIndex !== -1) return -1
  } else if (ancestorIndex < 0 || idAt(ancestorIndex) !== leaf) return -1
  if (added === 1 && codeAt(length - 1) === 3) return -1
  if (added === 2 && (codeAt(length - 2) === 3 || codeAt(length - 1) === 3)) return -1
  return added
}

export function append(code: 0 | 1) {
  if (branch.length >= 2 || count >= 3) return
  const nextId = (count + 1) as Id
  branch = [...branch, code]
  ids = [...ids, nextId]
  count = nextId
  observing = false
}

export function stream() {
  if (reading || branch.length === 0) return
  if (codeAt(branch.length - 1) !== 1) return
  if (branch.length === 2) branch = [codeAt(0) as Code, 2]
  else branch = [2]
  observing = false
}

export function branchSwitch() {
  if (branch.length === 0) return
  if (branch.length === 2) {
    branch = [codeAt(0) as Code]
    ids = [idAt(0)]
  } else {
    branch = []
    ids = []
  }
  observing = false
}

export function compact() {
  if (branch.length === 0 || count >= 3) return
  const lastCode = codeAt(branch.length - 1)
  if (lastCode < 0) return
  const nextId = (count + 1) as Id
  branch = [lastCode as Code, 3]
  ids = [presentLeaf(), nextId]
  count = nextId
  observing = false
}

export function hookReadStart() {
  if (reading) return
  reading = true
  readLeaf = presentLeaf()
  readCount = count
  const appended = known ? appendedSince(knownLeaf, knownCount) : -1
  if (known && appended >= 0) {
    if (appended === 0) {
      // same position: the newest leaf may still be streaming and is re-read
      readHead = knownHead
      readTail = expectedTail()
    } else {
      // appended entries: the old tail is re-read before it settles, then the new entries fold in
      let settledHead = knownHead
      if (branch.length === 2) {
        if (knownTail >= 0) {
          const knownLength = (knownHead >= 0 ? 1 : 0) + 1
          settledHead = codeAt(knownLength - 1)
        } else {
          settledHead = codeAt(0)
        }
      }
      readHead = settledHead
      readTail = expectedTail()
    }
  } else {
    // no usable remembered position: read the whole branch once from scratch
    readHead = expectedHead()
    readTail = expectedTail()
  }
  observing = false
}

export function hookReadFinish() {
  if (!reading) return
  if (readLeaf !== presentLeaf() || readCount !== count) {
    // the session moved while this read was in flight: start over from the present position
    reading = false
    hookReadStart()
    return
  }
  known = true
  knownLeaf = readLeaf
  knownCount = readCount
  knownHead = readHead
  knownTail = readTail
  observing = true
  reading = false
}

/** Whenever a hook uses the facts, they equal the full fold of the present branch. */
export const factsMatchPresent = () =>
  !observing ||
  (viewCursor(knownHead, knownTail) === branch.length &&
    viewNewest(knownHead, knownTail) === foldNewest() &&
    viewUsers(knownHead, knownTail) === foldUsers() &&
    knownHead === expectedHead() &&
    knownTail === expectedTail())
