// #18326. When a lookup may say that there is one transcript of a session, or several. A session has one transcript or two
// copies of it, in two folders. A copy may be renamed into the other folder, or be written again in place, which shows
// half of it for a while, in any await gap. A folder is marked when a name in it comes or goes, a file when it is written.
// Left out: links, and a third copy.
type Seen = "no" | "whole" | "half"
type Step = "listA1" | "listB1" | "readA" | "readB" | "listA2" | "listB2" | "againA" | "againB" | "done"
let first: "a" | "b" = "a" // where the first copy lies
let second: "none" | "a" | "b" = "none" // the second copy, under a name of its own
let firstWhole = true
let secondWhole = true
let markA = 0
let markB = 0
let written = 0
let changes = 0 // bounded by the environment

let step: Step = "listA1"
let looks = 0
let seenA = 0 // the marks of the first listing
let seenB = 0
let seenWritten = 0
let listedFirst: "no" | "a" | "b" = "no"
let listedSecond: "no" | "a" | "b" = "no"
let gotFirst: Seen = "no"
let gotSecond: Seen = "no"
let moving = false
let answer: "none" | "one" | "several" | "absent" | "cannot_say" = "none"

export function secondCopy(at: "a" | "b") {
  if (step === "listA1" && looks === 0 && second === "none" && changes === 0) second = at
}
export function firstMoves() {
  if (changes >= 4) return
  changes++
  first = first === "a" ? "b" : "a"
  markA++
  markB++
}
export function secondMoves() {
  if (changes >= 4 || second === "none") return
  changes++
  second = second === "a" ? "b" : "a"
  markA++
  markB++
}
export function secondIsWritten() {
  if (changes >= 4 || second === "none" || !secondWhole) return
  changes++
  written++
  secondWhole = false
}
export function secondIsWhole() {
  if (secondWhole) return
  written++
  secondWhole = true
}

export function lists() {
  if (step === "listA1") {
    seenA = markA
    seenWritten = written
    listedFirst = first === "a" ? "a" : "no"
    listedSecond = second === "a" ? "a" : "no"
    step = "listB1"
  } else if (step === "listB1") {
    seenB = markB
    if (first === "b") listedFirst = "b"
    if (second === "b") listedSecond = "b"
    step = "readA"
  }
}
// Opens each listed name. One that is not there any more, or that is half written, is moving.
export function reads() {
  if (step !== "readA" && step !== "readB") return
  if (step === "readA") {
    if (listedFirst !== "no") {
      if (first === listedFirst && firstWhole) gotFirst = "whole"
      else moving = true
    }
    step = "readB"
    return
  }
  if (listedSecond !== "no") {
    if (second === listedSecond && secondWhole) gotSecond = "whole"
    else moving = true
  }
  step = "listA2"
}
export function listsAgain() {
  if (step === "listA2") {
    if (markA !== seenA) moving = true
    step = "listB2"
  } else if (step === "listB2") {
    if (markB !== seenB) moving = true
    step = "againA"
  }
}
// A file that was written meanwhile is read once more.
export function readsAgain() {
  if (step !== "againA") return
  if (written !== seenWritten && listedSecond !== "no") {
    if (second === listedSecond && secondWhole) gotSecond = "whole"
    else moving = true
  }
  step = "againB"
}
export function decides() {
  if (step !== "againB") return
  if (moving) {
    looks++
    if (looks >= 2) {
      answer = "cannot_say"
      step = "done"
      return
    }
    moving = false
    gotFirst = "no"
    gotSecond = "no"
    step = "listA1"
    return
  }
  const count = (gotFirst === "whole" ? 1 : 0) + (gotSecond === "whole" ? 1 : 0)
  answer = count === 0 ? "absent" : count === 1 ? "one" : "several"
  step = "done"
}

export const oneIsNeverSeveral = () => second !== "none" || answer !== "several"
export const severalAreNeverOne = () => second === "none" || answer !== "one"
export const neverAbsent = () => answer !== "absent"
export const anAnswerEndsIt = () => (answer === "none") === (step !== "done")
