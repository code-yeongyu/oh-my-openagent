// One send starts at epoch 0. A reattach advances the epoch inside
// the run. A terminal revival starts a new run. Legacy records have
// no run_start_epoch and require an exact match. Admission is the
// durable write in enqueuePending. Already accepted work can drain
// after reattachment. One later message can join that FIFO.
let step = "start"
let fenced = false
let legacy = false
let detached = false
let epoch = 0
let runStart = 0
let acceptedAt = -1
let parkedAt = -1
let destroyedAt = -1
let cancelled = false
let queue = ""
let delivered = ""
let joined = false

export function lookup(byHandle: boolean, oldRecord: boolean) {
  if (step !== "start") return
  fenced = byHandle
  legacy = oldRecord
  step = "sending"
}

export function refuse(lostHost: boolean) {
  if (step !== "sending") return
  detached = lostHost
  step = "refused"
}

export function reattach() {
  if (step === "start" || epoch !== 0 || cancelled) return
  epoch = 1
}

export function revive() {
  if (step !== "sending" && step !== "refused") return
  if (cancelled || runStart !== 0) return
  epoch++
  runStart = epoch
  legacy = false
}

export function cancel() {
  if (step === "sending" || step === "refused") cancelled = true
}

export function persist() {
  if (step !== "refused") return
  const live = legacy ? epoch === 0 : runStart === 0
  if ((fenced && !live) || (detached && epoch !== 0)) {
    step = "stale"
    return
  }
  if (cancelled) {
    step = "stopped"
    return
  }
  acceptedAt = epoch
  queue = "a"
  if (detached) parkedAt = epoch
  step = detached ? "parked" : "accepted"
}

export function releaseHost() {
  if (step !== "parked") return
  if (epoch === 0) destroyedAt = epoch
  step = "accepted"
}

export function enqueueLater() {
  if (queue !== "a" || joined) return
  queue = "ab"
  joined = true
}

export function drain() {
  if (step !== "accepted" || parkedAt === epoch || queue === "") return
  if (queue === "b") {
    delivered = delivered + "b"
    queue = ""
  } else {
    delivered = delivered + "a"
    queue = queue === "ab" ? "b" : ""
  }
}

export const admissionTargetsRun = () => acceptedAt < 0 || !fenced || (runStart === 0 && (!legacy || acceptedAt === 0))
export const detachTargetsHost = () => parkedAt <= 0 && destroyedAt <= 0 && (parkedAt < 0 || parkedAt === acceptedAt)
export const refusalIsClean = () => (step !== "stale" && !cancelled) || (queue === "" && acceptedAt < 0 && parkedAt < 0)
export const preserveLiveSend = () =>
  step !== "stale" || (detached && epoch > 0) || (fenced && (legacy || runStart > 0))
export const onceInOrder = () => delivered === "" || delivered === "a" || (joined && delivered === "ab")
export const noLoss = () => acceptedAt < 0 || delivered + queue === (joined ? "ab" : "a")
