let rowState = "admitted_held"
let claimantAlive = true
let reloadedSameProc = false
let inTranscript = false
let inEmitted = false
let inPending = true
let ttlExpired = false
let deliveries = 0

export function expireTtl() {
  if (ttlExpired) return
  ttlExpired = true
}

export function reloadSameProcess() {
  if (!claimantAlive || reloadedSameProc) return
  reloadedSameProc = true
  inPending = false
  inEmitted = false
}

export function resumeWrite() {
  if (!claimantAlive || inTranscript || rowState !== "admitted_held") return
  inTranscript = true
  inEmitted = true
  inPending = false
  deliveries++
}

export function crash() {
  if (!claimantAlive) return
  claimantAlive = false
  reloadedSameProc = false
  inPending = false
  inEmitted = false
}

export function carrierSweep() {
  if (rowState !== "admitted_held") return
  if (!claimantAlive && inTranscript) {
    rowState = "applied"
    return
  }
  const held = rowState === "admitted_held"
  if (ttlExpired && !held) {
    rowState = "expired"
  }
}

export function reconcileSameProcess() {
  if (!claimantAlive || !reloadedSameProc || rowState !== "admitted_held") return
  if (inEmitted || inTranscript) {
    rowState = "applied"
  } else if (!inPending) {
    rowState = "queued"
  }
}

export function reopenAfterCrash() {
  if (claimantAlive || rowState !== "admitted_held") return
  if (inTranscript) {
    rowState = "applied"
  } else {
    rowState = "queued"
  }
}

export function deliverQueued() {
  if (rowState !== "queued") return
  rowState = "applied"
  inTranscript = true
  deliveries++
}

export const heldNeverExpires = () => rowState !== "expired"
export const atMostOnceDelivery = () => deliveries <= 1
