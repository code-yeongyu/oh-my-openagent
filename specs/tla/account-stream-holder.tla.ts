// Run with npx tla@0.0.24 account-stream-holder.tla.ts -noTE
// Two omo processes with one memory each on one device and account, at most two changes on the service.
// Waking every memory is one step. Excludes the fallback poll, refusals and an older omo beside a newer one.
type Owner = "none" | "a" | "b"
type Proc = "a" | "b"
let holder: Owner = "none"
let aliveA = true
let aliveB = true
let streams = 0
let server = 0
let seenA = 0
let seenB = 0

export const takeOver = (proc: Proc) => {
  if (proc === "a" ? !aliveA : !aliveB) return
  if (holder !== "none") return
  holder = proc
  streams += 1
  seenA = server
  seenB = server
}

export const exit = (proc: Proc) => {
  if (proc === "a" ? !aliveA : !aliveB) return
  if (proc === "a") aliveA = false
  else aliveB = false
  if (holder !== proc) return
  holder = "none"
  streams -= 1
}

export const changeArrives = () => {
  if (server >= 2) return
  server += 1
  if (holder === "none") return
  seenA = server
  seenB = server
}

export const oneStreamPerDevice = () => streams <= 1
export const nobodyMissesWhileHeld = () =>
  holder === "none" || ((!aliveA || seenA === server) && (!aliveB || seenB === server))
