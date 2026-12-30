// #17370: the P2 pid-route row verdict (decidePidRow). CONFIRMS needs a reaching
// global-click control, proven off-Space placement when the row is off-Space, a
// complete measured matrix and at least one tagged echo. An incomplete matrix is
// always UNMEASURED, even when another cell echoed.
let control = 0 // 0 = control missed, 1 = global click reached the fixture
let placement = 0 // 0 = on-Space row, 1 = off-Space proven, 2 = off-Space unproven
let cells = 0 // 0..3 matrix cells
let measured = 0 // measured <= cells
let echoes = 0 // tagged press/release echoes <= measured
let verdict = "NONE" // NONE until decide(), then UNMEASURED, CONFIRMS or CONTRADICTS

export function reachControl() {
  if (verdict !== "NONE" || control === 1) return
  control = 1
}

export function proveOffSpace() {
  if (verdict !== "NONE" || placement !== 0) return
  placement = 1
}

export function leaveOffSpaceUnproven() {
  if (verdict !== "NONE" || placement !== 0) return
  placement = 2
}

export function addUnmeasuredCell() {
  if (verdict !== "NONE" || cells >= 3) return
  cells = cells + 1
}

export function addMeasuredCell() {
  if (verdict !== "NONE" || cells >= 3) return
  cells = cells + 1
  measured = measured + 1
}

export function addEchoCell() {
  if (verdict !== "NONE" || cells >= 3) return
  cells = cells + 1
  measured = measured + 1
  echoes = echoes + 1
}

export function decide() {
  if (verdict !== "NONE") return
  if (control === 0) {
    verdict = "UNMEASURED"
    return
  }
  if (placement === 2) {
    verdict = "UNMEASURED"
    return
  }
  if (cells === 0 || measured !== cells) {
    verdict = "UNMEASURED"
    return
  }
  if (echoes > 0) {
    verdict = "CONFIRMS"
    return
  }
  verdict = "CONTRADICTS"
}

const complete = () => cells > 0 && measured === cells

export const confirmsNeedsReachedControl = () => verdict !== "CONFIRMS" || control === 1
export const confirmsNeedsProvenOffSpace = () => verdict !== "CONFIRMS" || placement !== 2
export const confirmsNeedsEcho = () => verdict !== "CONFIRMS" || echoes > 0
export const incompleteMatrixNeverConfirms = () => verdict !== "CONFIRMS" || complete()
export const contradictsNeedsCompleteMatrix = () =>
  verdict !== "CONTRADICTS" || (control === 1 && placement !== 2 && complete() && echoes === 0)
export const unmeasuredWhenBlocked = () => verdict !== "UNMEASURED" || control === 0 || placement === 2 || !complete()
