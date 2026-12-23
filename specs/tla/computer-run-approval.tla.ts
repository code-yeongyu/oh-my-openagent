// The user's answer to one question of computer use ("until this task ends"), over two runs and two calls that may wait
// for it together.
// Models packages/omo-senpi/src/components/computer-use/run-question.ts and the ends in run-approvals.ts. For the
// foreground the yes also goes to the engine (foreground-approval.ts), which holds it until the release.
//
// `yes` is the truth: the user allowed it in this run and has not stopped the agent since. `answer` is what the host
// believes. A question taken off the screen can still be answered, because the click may already be on its way: `late`.
//
// The engine keeps a stop until it gets a message (`control.userMessage`). The host passes one on only between calls: it
// cannot tell whether a stop in the running call came before the message or after it. So a message can be lost, and then
// the next refusal has to tell the user (user-stop.ts). `knows` is the truth, `isNoticed` what the host remembers.

type Answer = "none" | "approved" | "declined" | "stopped"

let run: 1 | 2 = 1
let answer: Answer = "none"
let isAsked = false
let first = false
let second = false
let late = false
/** The yes for the foreground: with the host, on its way to the engine, or held there. */
let grant: "none" | "sending" | "held" = "none"

let isCalling = false
let isStopped = false
let isNoticed = false
/** The user has read since their last message that the stop holds until a new one. */
let knows = false
let wroteDuringCall = false
let isStopLast = false

let yes = false
let isSilenced = false

let sentWithoutAYes = false
let usedScreenWithoutAYes = false
let askedAfterAStop = false
let refusedInSilence = false
let liftedByAnEarlierMessage = false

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
  grant = "none"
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

function lift(): void {
  if (isStopLast) liftedByAnEarlierMessage = true
  isStopped = false
}

export function callStarts(): void {
  if (isCalling) return
  isCalling = true
  wroteDuringCall = false
}

/** A stopped engine answers with a refusal. */
export function callEnds(): void {
  if (!isCalling) return
  isCalling = false
  if (!isStopped) return
  if (!isNoticed) knows = true
  isNoticed = true
  if (!knows) refusedInSilence = true
  forget()
  answer = "stopped"
}

export function sendInput(): void {
  if (answer !== "approved") return
  if (!yes) sentWithoutAYes = true
}

export function sendGrant(): void {
  if (answer !== "approved" || grant !== "none") return
  grant = "sending"
}

export function engineTakesGrant(): void {
  if (grant !== "sending") return
  grant = "held"
}

/** The engine lets input into the foreground by what it holds, whatever the host believes. */
export function useScreen(): void {
  if (grant !== "held") return
  if (!yes) usedScreenWithoutAYes = true
}

/** The run's end. A stop outlives it: only a message ends one. */
export function runEnds(): void {
  if (run === 2) return
  run = 2
  const wasStopped = answer === "stopped"
  forget()
  if (wasStopped) answer = "stopped"
  isNoticed = false
}

/** The user who interrupts while a question is open has answered it, and wants no other. */
export function userInterrupts(): void {
  if (answer === "stopped") return
  const wasAsked = isAsked
  forget()
  if (!wasAsked) return
  isSilenced = true
  answer = "stopped"
}

/** Escape, or the stop of one app. The stop key does the same, and no message lifts it. */
export function userStops(): void {
  forget()
  answer = "stopped"
  isSilenced = true
  isStopped = true
  isStopLast = true
}

export function userWrites(): void {
  if (answer !== "approved") answer = "none"
  isSilenced = false
  isNoticed = false
  knows = false
  isStopLast = false
  if (isCalling) wroteDuringCall = true
  else lift()
}

export const noInputWithoutAYesInThisRun = () => !sentWithoutAYes

export const theScreenIsNotUsedWithoutAYesInThisRun = () => !usedScreenWithoutAYes

export const nothingIsAskedAfterAStop = () => !askedAfterAStop

export const everyRefusalAfterAStopIsExplained = () => !refusedInSilence

export const aStopOutlivesAnEarlierMessage = () => !liftedByAnEarlierMessage

export const aQuestionHasACaller = () => !isAsked || first || second

export const nobodyWaitsWithoutAQuestion = () => isAsked || (!first && !second)
