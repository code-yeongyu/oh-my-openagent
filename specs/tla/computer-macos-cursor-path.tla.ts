// The agent's cursor and a lease's border share one overlay helper on macOS. A path starts the helper,
// offers it samples and sends the input when the path ends; it never waits for the helper. A border
// waits for the sample before it, and at the end of a lease a helper that still owes an answer is
// killed at the border's limit. The helper can be slow or die at any time. A lease whose border is gone
// has to end, so a path may not put another overlay in its place.
type Helper = "none" | "starting" | "up" | "gone"
type Path = "idle" | "running"

let helper: Helper = "none"
let owed = 0
let path: Path = "idle"
let paths = 0
let leaseHeld = false
let borderShown = false

/** @fair */
export function beginPath() {
  if (path !== "idle" || paths === 2) return
  path = "running"
  paths += 1
  if (leaseHeld) return
  if (helper === "none" || helper === "gone") helper = "starting"
}

export function offerSample() {
  if (path !== "running" || helper !== "up") return
  if (owed > 0) return
  owed += 1
}

export function helperAnswers() {
  if (helper === "starting") helper = "up"
  else owed = 0
}

export function helperDies() {
  if (helper !== "starting" && helper !== "up") return
  helper = "gone"
  owed = 0
  borderShown = false
}

/** @fair */
export function sendInput() {
  if (path !== "running") return
  path = "idle"
}

export function takeLease() {
  if (leaseHeld || helper !== "up" || owed > 0) return
  leaseHeld = true
  borderShown = true
}

/** @fair */
export function endLease() {
  if (!leaseHeld) return
  if (owed > 0) helper = "gone"
  owed = 0
  leaseHeld = false
  borderShown = false
}

export const aLostBorderIsNeverHidden = () => !leaseHeld || borderShown || helper === "gone"

export const theBorderGoesWithItsLease = () => leaseHeld || !borderShown

export const theHelperOwesOneAnswerAtMost = () => owed <= 1

const _sent = () => path === "idle"

/** @leadsTo _sent */
export const theInputGoesOutWhateverTheHelperDoes = () => path === "running"

const _free = () => !leaseHeld

/** @leadsTo _free */
export const anUnansweredSampleDoesNotKeepTheLease = () => leaseHeld
