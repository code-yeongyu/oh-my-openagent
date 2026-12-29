// First-request startup gate: work is queued at session start; submitted input restarts the quiet wait, typing does
// not; the request leaving opens the gate (the engine's closest edge, one macrotask after before_provider_request);
// an answer never opens it; a quiet wait and a hard ceiling open it even without a request or answer; shutdown
// cancels pending work. Time is discrete: quietProgress restarts on input and reaches 2, maxProgress never restarts
// and reaches 4.
let gate: "shut" | "open" = "shut"
let openedBy: "none" | "input" | "answer" | "request" | "quiet" | "limit" = "none"
let opens = 0
let queued = true
let ran = 0
let ranAtShutdown = 0
let shutdown = false
let typed = false
let inputSeen = false
let requestLeftSeen = false
let answerSeen = false
let quietProgress = 0
let maxProgress = 0

function runQueued() {
  if (queued) {
    queued = false
    ran += 1
  }
}

// The single owner of opening: every edge and clock funnels here.
function openBy(by: "input" | "answer" | "request" | "quiet" | "limit") {
  if (gate === "open") return
  gate = "open"
  openedBy = by
  opens += 1
  runQueued()
}

function advance() {
  if (quietProgress < 2) quietProgress += 1
  if (maxProgress < 4) maxProgress += 1
  if (!shutdown) {
    if (quietProgress >= 2) openBy("quiet")
    if (maxProgress >= 4) openBy("limit")
  }
}

// A keypress: time passes, no input event arrives, and the quiet wait is not restarted.
export function typing() {
  typed = true
  advance()
}

// A submitted prompt: input only restarts the quiet wait.
export function input() {
  inputSeen = true
  quietProgress = 0
}

// The request has left: the engine's before_provider_request edge, handed off by one macrotask.
export function requestLeft() {
  requestLeftSeen = true
  if (!shutdown) openBy("request")
}

// The answer arriving (after_provider_response) opens nothing by itself.
export function answer() {
  answerSeen = true
}

// Time passes with no request, no input and no answer.
export function timePasses() {
  advance()
}

// Session shutdown: pending queued work is dropped and cannot run later.
export function stop() {
  if (shutdown) return
  shutdown = true
  queued = false
  ranAtShutdown = ran
}

export const inputDoesNotOpenGate = () => openedBy !== "input"
export const answerIsNotTheGate = () => openedBy !== "answer"
export const requestLeftOpensGate = () => !requestLeftSeen || shutdown || gate === "open"
export const quietElapsedOpensGate = () => quietProgress < 2 || shutdown || gate === "open"
export const limitOpensGate = () => maxProgress < 4 || shutdown || gate === "open"
export const typingWithoutInputOpensOnQuiet = () => !typed || inputSeen || shutdown || openedBy !== "limit"
export const openedAtMostOnce = () => opens <= 1
export const workRunsAtMostOnce = () => ran <= 1
export const noWorkAfterShutdown = () => !shutdown || ran === ranAtShutdown
export const shutdownDropsQueued = () => !shutdown || !queued
