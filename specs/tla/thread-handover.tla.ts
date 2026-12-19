// #17150. Concurrent replica handovers contend for one child.
// Requests A and B from the same original author. 0=missing, 1=original,
// 2=alpha, 3=beta. The replica replay fast path can finish on read. Every other decision is made inside the transaction.
let owner: 0 | 1 | 2 | 3 = 0
let phase = [0, 0]
let targets: (0 | 2 | 3)[] = [0, 0]
let observed = [0, 0]
let accepted = [false, false]
let refused = [false, false]

export function seed() {
  if (phase[0] !== 0 || phase[1] !== 0 || owner !== 0) return
  owner = 1
}

function decide(i: 0 | 1, success: boolean) {
  phase = i === 0 ? [2, phase[1]] : [phase[0], 2]
  if (success) accepted = i === 0 ? [true, accepted[1]] : [accepted[0], true]
  else refused = i === 0 ? [true, refused[1]] : [refused[0], true]
}

export function read(i: 0 | 1, to: 2 | 3) {
  if (phase[i] !== 0) return
  observed = i === 0 ? [owner, observed[1]] : [observed[0], owner]
  targets = i === 0 ? [to, targets[1]] : [targets[0], to]
  if (observed[i] === to) {
    decide(i, true)
  } else {
    phase = i === 0 ? [1, phase[1]] : [phase[0], 1]
  }
}

export function apply(i: 0 | 1) {
  if (phase[i] !== 1) return
  // handOverThread re-reads the opener under the writer lock. The
  // replica already naming this target is an idempotent replay.
  if (owner === targets[i]) {
    decide(i, true)
  } else if (owner === 0 || owner === 1) {
    owner = targets[i]
    decide(i, true)
  } else {
    decide(i, false)
  }
}

export const onlyCommittedTargetSucceeds = () =>
  (!accepted[0] || owner === targets[0]) && (!accepted[1] || owner === targets[1])
export const idempotentReplay = () => (!refused[0] || owner !== targets[0]) && (!refused[1] || owner !== targets[1])
export const oneDecision = () =>
  (phase[0] === 2) === (accepted[0] !== refused[0]) && (phase[1] === 2) === (accepted[1] !== refused[1])
