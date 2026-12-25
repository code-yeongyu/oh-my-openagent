// The Wayland stop chord across restarts of the desktop portal (crates/omo-computer-backend-wayland).
// The portal's process may end and be started again between any two steps of an arming, by this
// engine's own call or by another program's. The bus tells the portal's reader of each change in
// order but at its own pace (portal/reader.rs), while an arming asks the bus itself who the portal is
// (portal/mod.rs, `offers` and `meet`). One engine of a user has the chord at a time
// (portal/identity.rs): the desktop has one set of shortcuts and tells nobody who replaces it.
// No call is waited for longer than a limit. What was sent still arrives after the engine gave up.
type Step = "idle" | "look" | "start" | "register" | "meet" | "open" | "bind" | "answer"

// The portal's name over time: odd numbers are processes, even ones the gaps between them.
let now = 1
// How far the reader got, and the owner it goes by. 0 before anything was told.
let seen = 1
let heard = 0

// The process that has the engine's app id, and the one an unanswered introduction is still on its way to.
let registered = 0
let late = 0
// What the engine knows: the process it found, the one it introduced itself to without an answer,
// the one that took the app id, and the one it goes on with.
let found = 0
let asked = 0
let named = 0
let met = 0

let step: Step = "idle"
let answerAt = 0
// What the engine says, and the process that really listens for its chord.
let chord = false
let held = 0
// The name on the session bus that keeps other engines from the chord.
let ours = false
let rival = false

let arms = 0
// Something other than the engine got in the way of this arming.
let disturbed = false
let failed = false

function give_up() {
  step = "idle"
  failed = failed || !disturbed
  chord = false
  held = 0
  ours = false
}

export function portalEnds() {
  if (now % 2 === 0 || now >= 5) return
  now += 1
  held = 0
  disturbed = true
}

// Any program's call to the name starts it.
export function portalStarts() {
  if (now % 2 === 1) return
  now += 1
  disturbed = true
}

export function hear() {
  // The answer to the list came before this change, on the same connection.
  if (seen >= now || (step === "answer" && seen === answerAt)) return
  seen += 1
  heard = seen
  chord = false
}

export function arm() {
  if (step !== "idle" || arms >= 3) return
  arms += 1
  chord = false
  held = 0
  ours = false
  disturbed = false
  step = "look"
}

export function look() {
  if (step !== "look") return
  found = now
  step = met === now ? "open" : now % 2 === 0 ? "start" : "register"
}

// The bus is told to start the portal, and nothing is sent to the portal itself yet.
export function start() {
  if (step !== "start") return
  if (now % 2 === 0) now += 1
  step = "look"
}

// The portal needs longer than the limit. It goes on starting: `portalStarts`.
export function startTakesTooLong() {
  if (step !== "start") return
  // Nothing is left behind.
  disturbed = true
  give_up()
}

export function introductionArrives() {
  if (late !== now) return
  registered = now
  late = 0
}

export function register() {
  // A process reads its calls in order.
  if (step !== "register" || late === now) return
  if (named !== found) {
    if (found !== now) return give_up()
    // A process takes the name of a connection once: that it has one is the late answer.
    if (registered === now && asked !== now) return give_up()
    registered = now
    named = now
  }
  step = "meet"
}

export function registerTakesTooLong() {
  if (step !== "register" || named === found) return
  if (found === now) late = now
  asked = found
  disturbed = true
  give_up()
}

export function meet() {
  if (step !== "meet") return
  if (heard === 0) heard = named
  if (heard === named) {
    met = named
    step = "open"
  } else if (seen >= named) {
    give_up()
  }
}

export function readingTheOffersTakesTooLong() {
  if (step !== "meet") return
  disturbed = true
  give_up()
}

export function open() {
  if (step !== "open") return
  if (rival) {
    disturbed = true
    return give_up()
  }
  ours = true
  if (met !== now) return give_up()
  step = "bind"
}

export function bind() {
  if (step !== "bind") return
  if (met !== now) return give_up()
  held = now
  answerAt = now
  step = "answer"
}

export function answer() {
  if (step !== "answer" || seen < answerAt) return
  chord = true
  step = "idle"
}

export function disarm() {
  if (step !== "idle" || !ours) return
  chord = false
  held = 0
  ours = false
}

export function rivalArms() {
  if (ours || rival) return
  rival = true
  held = 0
}

export function rivalEnds() {
  rival = false
}

export const anArmedChordIsListenedFor = () => !chord || seen < now || held === now
export const armingAtAPortalThatStaysWorks = () => !failed
