// #17738. Antivirus software can take bash.exe at any time, also after omo has started and before the first command.
// Joins provisionBundledShell, which looks once per start, with the engine's locateBundledShell, which looks at every
// command. One file stands for all shell files. How the launcher writes them, and what two starts do to each other, is
// in omo-native-bundled-shell. Left out: a file changed without changing its size, which only the engine notices, by
// its content, and one that is present but refused by the operating system.
type File = "whole" | "missing" | "changed"

let file: File = "whole"
let restored = false // .restored
let reported = false // .reported
let phase: "off" | "judge" | "print" | "record" | "ready" = "off"
let foundAtStart: File = "whole"
let otherShell = false // Git Bash or a WSL distribution, which the engine prefers
let answer: "none" | "ran" | "named" | "silent" = "none" // to the last command

// What happened, for the properties only.
let copies: 0 | 1 | 2 = 0 // put back since the folder was last unpacked
let printed = false
let repeated = false

export function takeAway(left: "missing" | "changed") {
  file = left
}

export function installOtherShell(present: boolean) {
  otherShell = present
}

export function start() {
  if (phase !== "off") return
  phase = "judge"
}

export function judge() {
  if (phase !== "judge") return
  foundAtStart = file
  if (file === "whole") phase = "ready"
  else if (!restored) {
    restored = true
    file = "whole"
    foundAtStart = "whole"
    if (copies < 2) copies++
    phase = "ready"
  } else phase = reported ? "ready" : "print"
}

export function printNotice() {
  if (phase !== "print") return
  if (reported) repeated = true
  printed = true
  phase = "record"
}

export function recordNotice(ok: boolean) {
  if (phase !== "record") return
  if (ok) reported = true
  phase = "ready"
}

// A size check of every file comes before each command. Without it the command fails with a bare spawn error.
export function runCommand() {
  if (phase !== "ready") return
  const seen = file
  if (otherShell || file === "whole") answer = "ran"
  else answer = seen === "whole" ? "silent" : "named"
}

// A normal exit, or a kill at any point.
export function exit() {
  phase = "off"
  answer = "none"
}

// The remedy that both messages name. The next start unpacks a fresh copy.
export function deleteFolder() {
  if (phase !== "off") return
  file = "whole"
  restored = false
  reported = false
  copies = 0
  printed = false
}

export const lossIsNamedNotSilent = () => answer !== "silent"
export const fileIsPutBackOnce = () => copies <= 1
export const recordedNoticeWasPrinted = () => !reported || printed
export const recordedNoticeIsNotRepeated = () => !repeated
