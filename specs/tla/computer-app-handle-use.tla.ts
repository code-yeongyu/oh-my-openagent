// Computer Use app handle: what is checked before it is used. An app is opened and gets a handle, and inputs go through
// it, while the app behind the window and the user's consent can change at any moment.
// Models crates/omo-computer-session/src/apps/ and mutate/funnel/. Who has the handle is in computer-app-handle.tla.ts.
//
// Every check is a step of its own, so the world can change between a check and what it allows. The engine waits between
// its first check and its last one (a pause, the interaction lock) and not after the last one. A change after the last
// check cannot be seen by anybody; the properties are about every change before it.
//
// Names starting with `truth` are what really happened. No guard reads them.
//
// Bounds: one other process behind the same window ID, and a consent that changes four times.

/** 0 not running, 1 past the first check and waiting, 2 past the last check. */
type Act = 0 | 1 | 2

let app: 1 | 2 = 1
let consent = true
let revision: 0 | 1 | 2 | 3 | 4 = 0

let opening: Act = 0
let isOpen = false

let handle: "none" | "given" | "refused" = "none"
let boundApp: 1 | 2 = 1
let boundRevision: 0 | 1 | 2 | 3 | 4 = 0
let input: Act = 0

let truthNoConsent = false
let truthHandleChanged = false
let truthInputChanged = false
let openedWithoutConsent = false
let sentOnChangedHandle = false

/** Reaches an act only until its last check. */
function handleChanges(): void {
  if (handle !== "none") truthHandleChanged = true
  if (input === 1) truthInputChanged = true
}

export function appReplaced(): void {
  if (app === 2 || !isOpen) return
  app = 2
  handleChanges()
}

/** The system may hand the same window out again. */
export function appReturns(): void {
  if (app === 1 || handle !== "refused") return
  app = 1
}

export function consentChanges(): void {
  if (revision === 4) return
  consent = !consent
  revision = revision === 0 ? 1 : revision === 1 ? 2 : revision === 2 ? 3 : 4
  if (opening === 1) truthNoConsent = !consent
  handleChanges()
}

export function startOpening(): void {
  if (isOpen || opening !== 0 || !consent) return
  opening = 1
  truthNoConsent = false
}

export function checkOpeningAgain(): void {
  if (opening !== 1) return
  opening = consent ? 2 : 0
}

export function open(): void {
  if (opening !== 2) return
  if (truthNoConsent) openedWithoutConsent = true
  opening = 0
  isOpen = true
}

export function giveHandle(): void {
  if (!isOpen || handle !== "none" || !consent) return
  handle = "given"
  boundApp = app
  boundRevision = revision
}

function fits(): boolean {
  return app === boundApp && revision === boundRevision
}

export function startInput(): void {
  if (handle !== "given" || input !== 0) return
  if (!fits()) {
    handle = "refused"
    return
  }
  input = 1
  truthInputChanged = truthHandleChanged
}

export function checkInputAgain(): void {
  if (input !== 1) return
  if (!fits()) {
    handle = "refused"
    input = 0
    return
  }
  input = 2
}

export function send(): void {
  if (input !== 2) return
  if (truthInputChanged) sentOnChangedHandle = true
  input = 0
}

export function nothingOpensWithoutConsentAtTheLastCheck(): boolean {
  return !openedWithoutConsent
}

export function noInputGoesOutOnAHandleChangedBeforeTheLastCheck(): boolean {
  return !sentOnChangedHandle
}
