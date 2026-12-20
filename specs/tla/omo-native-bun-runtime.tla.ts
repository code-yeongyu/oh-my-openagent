// OmO Native launcher runtime policy (#17382).
// The model keeps the launcher on Node unless a compatible Bun is selected, rejects an
// explicitly selected old Bun, and pins a Node fallback so the next launch cannot bounce back.
type Runtime = "node" | "bun"
type Bun = "none" | "old" | "current"
type Choice = "none" | "node" | "bun"

let runtime: Runtime = "node"
let bun: Bun = "none"
let choice: Choice = "none"
let globalInstall = false
let pinnedNode = false
let reexecs = 0
let refused = false
let bounced = false
let launched = false

export function configure(nextChoice: Choice, nextBun: Bun, isGlobal: boolean) {
  if (launched || pinnedNode) return
  choice = nextChoice
  bun = nextBun
  globalInstall = isGlobal
}

export function launch() {
  if (launched || runtime !== "node" || pinnedNode) return
  launched = true
  if (choice === "node" || bun === "none") return
  if (bun === "current") {
    runtime = "bun"
    reexecs += 1
    return
  }
  if (choice === "bun" || globalInstall) {
    refused = true
    return
  }
  runtime = "node"
  pinnedNode = true
  reexecs += 1
}

// A fallback launch reaches the same entry again. OMO_RUNTIME=node must make this a terminal
// Node decision rather than probing the old Bun a second time.
export function relaunch() {
  if (!launched || refused || runtime !== "node") return
  launched = false
  if (!pinnedNode && bun === "old" && choice === "none" && !globalInstall) bounced = true
}

export function bunGuard() {
  if (runtime !== "bun" || !launched) return
  if (bun === "current") return
  if (choice === "bun" || globalInstall || pinnedNode) {
    refused = true
    return
  }
  runtime = "node"
  pinnedNode = true
  reexecs += 1
}

export const explicitNodeStaysNode = () => choice !== "node" || runtime === "node"
export const explicitOldBunRefuses = () => !launched || choice !== "bun" || bun !== "old" || refused
export const globalOldBunRefuses = () => !launched || !globalInstall || bun !== "old" || choice === "node" || refused
export const currentBunSelected = () => !launched || bun !== "current" || runtime === "bun" || choice === "node"
export const fallbackIsPinned = () => !bounced
export const oneWayFallback = () => !pinnedNode || runtime === "node"
export const noNodeBunBounce = () => !bounced
export const terminalAfterLaunch = () => !launched || refused || runtime === "bun" || pinnedNode || choice === "node" || bun === "none"
