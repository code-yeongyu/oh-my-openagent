// #17382: packages/omo-native/bin/lib/bun-runtime.js. A failed version probe counts as
// old (< 1.4.0), not missing. The Bun on PATH need not be the running executable.
type Runtime = "node" | "old-bun" | "current-bun"
type Choice = "auto" | "node" | "bun"
type Probe = "missing" | "old" | "current"
type NodePath = "missing" | "shim" | "real"

let origin: Runtime = "node"
let request: Choice = "auto"
let globalInstall = false
let probe: Probe = "missing"
let nodePath: NodePath = "missing"
let outcome: "idle" | "stay" | "refuse" | "run-bun" | "run-node" = "idle"
let pinnedNode = false
let child = false
let landedOnOldBun = false
let handoffs = 0

function decideNode(choice: Choice) {
  if (choice === "node" || probe === "missing") {
    outcome = "stay"
  } else if (probe === "current") {
    outcome = "run-bun"
    handoffs++
  } else if (choice === "bun" || globalInstall) {
    outcome = "refuse"
  } else {
    outcome = "stay"
  }
}

function decideBun(current: boolean, choice: Choice) {
  if (current) {
    outcome = "stay"
  } else if (choice !== "auto" || globalInstall || nodePath !== "real") {
    outcome = "refuse"
  } else {
    outcome = "run-node"
    pinnedNode = true
    handoffs++
  }
}

/** @fair */
export function launch(runtime: Runtime, choice: Choice, globalTree: boolean, detected: Probe, node: NodePath) {
  if (outcome !== "idle") return
  origin = runtime
  request = choice
  globalInstall = globalTree
  probe = detected
  nodePath = node
  if (runtime === "node") decideNode(choice)
  else decideBun(runtime === "current-bun", choice)
}

// Re-enter the same decision with the child's environment. Even if the Node target
// unexpectedly lands on the old Bun, the pin must turn that into refusal, not a loop.
/** @fair */
export function enterChild(nodeRunsOldBun: boolean) {
  if (outcome !== "run-node" && outcome !== "run-bun") return
  child = true
  if (outcome === "run-bun") {
    decideBun(true, request)
    return
  }
  landedOnOldBun = nodeRunsOldBun
  const choice = pinnedNode ? "node" : request
  if (nodeRunsOldBun) decideBun(false, choice)
  else decideNode(choice)
}

export const noBounce = () => handoffs <= 1
export const onlyFallbackPinsNode = () => !pinnedNode || (origin === "old-bun" && handoffs === 1)
export const nodeOverrideOrMissingStays = () =>
  outcome === "idle" ||
  origin !== "node" ||
  (request !== "node" && probe !== "missing") ||
  (outcome === "stay" && handoffs === 0)
export const compatibleBunTakesOver = () =>
  origin !== "node" || probe !== "current" || request === "node" || (handoffs === 1 && (child || outcome === "run-bun"))
export const selectedOldProbeRefuses = () =>
  origin !== "node" ||
  probe !== "old" ||
  request === "node" ||
  (request === "auto" && !globalInstall) ||
  (outcome === "refuse" && handoffs === 0)
export const unchosenOldProbeStays = () =>
  origin !== "node" || probe !== "old" || request !== "auto" || globalInstall || (outcome === "stay" && handoffs === 0)
export const currentBunStays = () => origin !== "current-bun" || (outcome === "stay" && handoffs === 0)
export const unsafeFallbackRefuses = () =>
  origin !== "old-bun" ||
  (request === "auto" && !globalInstall && nodePath === "real") ||
  (outcome === "refuse" && handoffs === 0)
export const realNodeTakesOver = () =>
  origin !== "old-bun" ||
  request !== "auto" ||
  globalInstall ||
  nodePath !== "real" ||
  (handoffs === 1 && pinnedNode && (child || outcome === "run-node"))
export const childSettles = () => !child || (landedOnOldBun ? outcome === "refuse" : outcome === "stay")
/** @eventually */
export const launchSettles = () => outcome === "stay" || outcome === "refuse"
