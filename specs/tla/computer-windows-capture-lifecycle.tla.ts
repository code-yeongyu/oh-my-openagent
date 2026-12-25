// One WGC still at a time over a Direct3D device that is kept between captures (crates/omo-computer-backend-win32,
// capture/device.rs and capture/os/wgc.rs). The GPU can go away at any moment, and a capture only learns of it as a
// fault: no item, no pixels or a missed deadline. A capture that follows a fault must not start on the same device.
type Device = "none" | "live" | "lost"

// What the slot keeps between captures, and what the running capture took out of it.
let slot: Device = "none"
let held: Device = "none"
let phase: "idle" | "waiting" = "idle"
// Windows draws a capture border for as long as a session is open.
let sessionOpen = false
let lastFaulted = false
let reusedAfterFault = false
let losses: 0 | 1 | 2 = 0

export function start() {
  if (phase !== "idle") return
  reusedAfterFault = lastFaulted && slot !== "none"
  held = slot === "none" ? "live" : slot
  slot = "none"
  sessionOpen = true
  phase = "waiting"
}

export function loseGpu() {
  if (losses === 2) return
  if (slot !== "live" && held !== "live") return
  losses = losses === 0 ? 1 : 2
  if (slot === "live") slot = "lost"
  if (held === "live") held = "lost"
}

// Only a live device delivers a frame.
export function serve() {
  if (phase !== "waiting" || held !== "live") return
  slot = held
  held = "none"
  sessionOpen = false
  lastFaulted = false
  phase = "idle"
}

// A live device can fault too: the window closed, or its frame was late.
export function fault() {
  if (phase !== "waiting") return
  slot = "none"
  held = "none"
  sessionOpen = false
  lastFaulted = true
  phase = "idle"
}

export const aFaultedDeviceIsNeverReused = () => !reusedAfterFault
export const noSessionOutlivesItsCapture = () => sessionOpen === (phase === "waiting")
export const oneOwnerOfTheDevice = () => slot === "none" || held === "none"
