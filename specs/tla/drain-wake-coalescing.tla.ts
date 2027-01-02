// Run with npx tla@0.0.24 drain-wake-coalescing.tla.ts -noTE
// One session, at most three messages, one drain pass at a time.
// Excludes lock timeouts, a second process on the store and messages a pass leaves open on purpose.
let arrived = 0
let open = 0
let waiting = 0
let running = false
let taken = 0

export const messageWakes = () => {
  if (arrived >= 3) return
  arrived += 1
  open += 1
  if (waiting > 0) return
  waiting += 1
}

export const passBegins = () => {
  if (running || waiting === 0) return
  waiting -= 1
  running = true
  taken = open
}

export const passEnds = () => {
  if (!running) return
  open -= taken
  taken = 0
  running = false
}

export const wakesShareOnePass = () => waiting <= 1
export const noMessageIsForgotten = () => open === 0 || waiting > 0 || (running && taken === open)
