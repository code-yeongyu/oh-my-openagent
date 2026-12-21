let started = false
let awaitingStatus = false
let epoch = 0
let capturedEpoch = -1
let pending = false
let delivered = false
let staleDelivery = false

export function startAgentEnd() {
  if (started) return
  started = true
  capturedEpoch = epoch
  awaitingStatus = true
}

export function userInput() {
  if (!awaitingStatus || epoch === 1) return
  epoch = 1
  pending = false
}

export function abort() {
  if (!awaitingStatus || epoch === 1) return
  epoch = 1
  pending = false
}

export function resolveStatus() {
  if (!awaitingStatus) return
  awaitingStatus = false
  if (capturedEpoch === epoch) pending = true
}

export function settle() {
  if (awaitingStatus) return
  if (pending) {
    delivered = true
    if (epoch !== capturedEpoch) staleDelivery = true
  }
  pending = false
}

export const noStaleContinuation = () => !staleDelivery
export const inputCancelsPending = () => epoch === 0 || !delivered
export const epochIsMonotonic = () => epoch >= capturedEpoch || capturedEpoch === -1
