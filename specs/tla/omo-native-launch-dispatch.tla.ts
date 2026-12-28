// #17542: packages/omo-native/bin/lib/launcher.js. Command-only handlers are loaded only after
// dispatch identifies their route; the ordinary interactive path and the one-shot engine path
// never evaluate them.
type Route = "interactive" | "thread" | "daemon" | "doctor" | "host-status" | "engine" | "self-update"
type Loader = "none" | "thread" | "daemon" | "doctor" | "host-status" | "self-update"

let route: Route = "interactive"
let loader: Loader = "none"
let settled = false

/** @fair */
export function dispatch(next: Route) {
  if (settled) return
  route = next
  if (next === "interactive") loader = "none"
  else if (next === "engine") loader = "none"
  else if (next === "thread") loader = "thread"
  else if (next === "daemon") loader = "daemon"
  else if (next === "doctor") loader = "doctor"
  else if (next === "host-status") loader = "host-status"
  else loader = "self-update"
  settled = true
}

export const interactiveHasNoCommandLoader = () => route !== "interactive" || loader === "none"
export const selectedRouteLoadsOnlyItsHandler = () =>
  route === "interactive" || (route === "engine" ? loader === "none" : loader === route)
/** @eventually */
export const dispatchSettles = () => settled
