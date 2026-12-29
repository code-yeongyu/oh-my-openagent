// #17506. A lock record is prepared privately, then published with one hard-link.
// No contender can observe an empty visible lock path during publication.
let visible = "absent"
let p1Pending = false
let p1Held = false
let p2Held = false

export function p1PrepareRecord() {
  if (p1Pending || p1Held || p2Held) return
  p1Pending = true
}

export function p2Acquire() {
  if (visible !== "absent" || p2Held) return
  visible = "complete-p2"
  p2Held = true
}

export function p1PublishRecord() {
  if (!p1Pending || visible !== "absent") return
  visible = "complete-p1"
  p1Pending = false
  p1Held = true
}

export function p1Release() {
  if (!p1Held) return
  p1Held = false
  if (visible === "complete-p1") visible = "absent"
}

export function p2Release() {
  if (!p2Held) return
  p2Held = false
  if (visible === "complete-p2") visible = "absent"
}

export const atMostOneMailboxConsumer = () => !(p1Held && p2Held)
export const preparedRecordIsPrivate = () => !p1Pending || visible !== "empty"
/** @eventually */
export const bothConsumersCanFinish = () => !p1Held && !p2Held
