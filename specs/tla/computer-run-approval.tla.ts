// The user's answer to one question of computer use ("until this task ends"), over two runs and two calls that may wait
// for it together.
// Models packages/omo-senpi/src/components/computer-use/run-question.ts and the ends in run-approvals.ts.
//
// `yes` is the truth: the user allowed it in this run and has not stopped the agent since. `answer` is what the host
// believes. A question taken off the screen can still be answered, because the click may already be on its way: `late`.

type Answer = "none" | "approved" | "declined" | "stopped"

let run: 1 | 2 = 1
let answer: Answer = "none"
let isAsked = false
let first = false
let second = false
let late = false

let yes = false
let isSilenced = false

let sentWithoutAYes = false
let askedAfterAStop = false

function ask(): void {
  if (isAsked) return
  if (isSilenced) askedAfterAStop = true
  isAsked = true
}

function withdraw(): void {
  if (isAsked) late = true
  isAsked = false
}

/** The answer of the run is gone. Whoever waits is cancelled. */
function forget(): void {
  withdraw()
  first = false
  second = false
  answer = "none"
  yes = false
}

export function firstCalls(): void {
  if (first || answer !== "none") return
  ask()
  first = true
}

export function secondCalls(): void {
  if (second || answer !== "none") return
  ask()
  second = true
}

export function firstGivesUp(): void {
  if (!first) return
  first = false
  if (!first && !second) withdraw()
}

export function secondGivesUp(): void {
  if (!second) return
  second = false
  if (!first && !second) withdraw()
}

export function userAllows(): void {
  if (!isAsked) return
  isAsked = false
  first = false
  second = false
  answer = "approved"
  yes = true
}

/** Also what no answer in time, a dialog that fails and a host without a screen come to. */
export function userDeclines(): void {
  if (!isAsked) return
  isAsked = false
  first = false
  second = false
  answer = "declined"
}

export function lateAnswerArrives(): void {
  if (!late) return
  late = false
}

export function sendInput(): void {
  if (answer !== "approved") return
  if (!yes) sentWithoutAYes = true
}

/** The run's end, an interrupt, a changed rule and the end of the session. */
export function runEnds(): void {
  if (run === 2) return
  run = 2
  forget()
  isSilenced = false
}

/** Escape, or the stop of one app. */
export function userStops(): void {
  forget()
  answer = "stopped"
  isSilenced = true
}

export function userWrites(): void {
  if (answer !== "approved") answer = "none"
  isSilenced = false
}

export const noInputWithoutAYesInThisRun = () => !sentWithoutAYes

export const nothingIsAskedAfterAStop = () => !askedAfterAStop

export const aQuestionHasACaller = () => !isAsked || first || second

export const nobodyWaitsWithoutAQuestion = () => isAsked || (!first && !second)
