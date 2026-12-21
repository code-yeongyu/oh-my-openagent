// #17503. The model includes both the fixed protocol and the exact empty-lock fault.
type LockState = "absent" | "empty" | "complete" | "tombstone"
const FIXED_PROTOCOL = true
let lock: LockState = "absent"
let nonce: "none" | "A" | "B" = "none"
let stagedA = false
let ownerA = false
let ownerB = false
let deadA = false
let emptyAReaped = false

export function aStageCompleteRecord() {
  if (lock !== "absent" || stagedA) return
  stagedA = true
}

export function aPublishWithLink() {
  if (!stagedA || lock !== "absent") return
  stagedA = false
  lock = "complete"
  nonce = "A"
  ownerA = true
}

export function bAcquireWhenPublished() {
  if (lock !== "absent") return
  lock = "complete"
  nonce = "B"
  ownerB = true
}

export function aReleaseByNonce() {
  if (!ownerA || lock !== "complete" || nonce !== "A") return
  lock = "absent"
  nonce = "none"
  ownerA = false
}

export function markADead() {
  if (!ownerA) return
  deadA = true
}

export function reapAByRename() {
  if (lock !== "complete" || nonce !== "A" || !deadA) return
  lock = "tombstone"
  ownerA = false
  nonce = "A"
}

export function bAcquiresDuringTombstone() {
  if (lock !== "tombstone") return
  lock = "complete"
  nonce = "B"
  ownerB = true
}

export function restoreTombstoneWithoutOverwrite() {
  if (lock !== "tombstone" || nonce !== "A") return
  // linkSync(tombstone, lockPath) refuses when B already published the path.
  nonce = "none"
  lock = "absent"
}

// Mutation-only actions model the original open(wx) -> writeSync window.
export function buggyCreateEmptyLock() {
  if (FIXED_PROTOCOL || lock !== "absent") return
  lock = "empty"
  nonce = "none"
}

export function buggyReapEmptyLock() {
  if (FIXED_PROTOCOL || lock !== "empty") return
  lock = "absent"
  emptyAReaped = true
}

export function buggyWriteAAfterReap() {
  if (FIXED_PROTOCOL || !emptyAReaped || lock !== "complete") return
  ownerA = true
  nonce = "A"
  ownerA = true
}

export function buggyBPublishesAfterReap() {
  if (FIXED_PROTOCOL || lock !== "absent") return
  lock = "complete"
  nonce = "B"
  ownerB = true
}

export const atMostOneDaemonOwner = () => !(ownerA && ownerB)
export const completeRecordsHaveOwners = () => lock !== "complete" || ownerA || ownerB
export const liveNonceIsUnique = () => !ownerA || nonce === "A"
