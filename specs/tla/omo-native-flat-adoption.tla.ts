// #17451: agent-dir.js, two calls by one writer. No concurrent edits or I/O errors.
// #17542 re-check: runLauncher still calls reportLegacyFlatAdoption before any route dispatch, so lazy handlers do not reorder adoption.
// One shared key with different values, one possibly missing key and one other allowlisted file.
type Profile = "default" | "relocated" | "samePin" | "override" | "noFlat" | "marked" | "emptyAgent"
type Source = "absent" | "invalid" | "valid"
type Current = "absent" | "invalid" | "partial" | "complete"
type Settings = Current | "copied" | "merged"
type Companion = "absent" | "existing" | "copied"
type Phase = "start" | "inspect" | "settings" | "merge" | "companion" | "mark" | "between" | "done"

let phase: Phase = "start"
let profile: Profile = "default"
let second = false
let source: Source = "absent"
let settings: Settings = "absent"
let hasCompanion = false
let companion: Companion = "absent"
let directory = false
let marker = false
let beforeSettings: Settings = "absent"
let beforeCompanion: Companion = "absent"
let alreadyMarked = false
let failed = false
let retry = false
let backup = false
let adopted = false
let selected: "none" | "default" | "relocated" = "none"

/** @fair */
export function start(home: Profile, legacy: Source, current: Current, other: "none" | "flat" | "both") {
  if (phase !== "start") return
  profile = home
  if (home !== "noFlat") {
    source = legacy
    settings = current
    hasCompanion = other !== "none"
    if (other === "both") companion = "existing"
    marker = home === "marked"
    directory = marker || home === "emptyAgent" || current !== "absent" || other === "both"
  }
  phase = "inspect"
}

function finish() {
  phase = second ? "done" : "between"
}

/** @fair */
export function inspect() {
  if (phase !== "inspect") return
  beforeSettings = settings
  beforeCompanion = companion
  alreadyMarked = marker
  if (profile === "override" || profile === "noFlat" || marker) {
    finish()
    return
  }
  selected = profile === "relocated" ? "relocated" : "default"
  phase = "settings"
}

/** @fair */
export function readSettings() {
  if (phase !== "settings") return
  phase = "companion"
  if (source === "absent") return
  if (source === "invalid" || settings === "invalid") failed = true
  else if (settings === "absent") {
    directory = true
    settings = "copied"
  } else if (settings === "partial") {
    backup = true
    phase = "merge"
  }
}

/** @fair */
export function backfill() {
  if (phase !== "merge") return
  settings = "merged"
  phase = "companion"
}

/** @fair */
export function copyOther() {
  if (phase !== "companion") return
  if (hasCompanion && companion === "absent") {
    directory = true
    companion = "copied"
  }
  phase = "mark"
}

/** @fair */
export function complete() {
  if (phase !== "mark") return
  adopted = settings !== beforeSettings || companion !== beforeCompanion
  if (!failed && (adopted || directory)) marker = true
  finish()
}

// The marker survives deletion of individual files, not deletion of the directory.
/** @fair */
export function relaunch(edit: "none" | "repair" | "delete") {
  if (phase !== "between") return
  retry = failed && edit === "repair"
  if (edit === "repair") {
    if (source === "invalid") source = "valid"
    if (settings === "invalid") settings = "partial"
  } else if (edit === "delete") {
    settings = "absent"
    companion = "absent"
  }
  second = true
  selected = "none"
  failed = false
  adopted = false
  backup = false
  phase = "inspect"
}

function finished() {
  return phase === "between" || phase === "done"
}

function malformed() {
  return source === "invalid" || (source === "valid" && beforeSettings === "invalid")
}

export const pinnedOrMarkedSkips = () =>
  selected === "none" || (profile !== "override" && profile !== "noFlat" && !alreadyMarked)
export const correctHome = () => selected === "none" || (selected === "relocated") === (profile === "relocated")
export const backupFirst = () => phase !== "merge" || (backup && settings === "partial")
export const markerLast = () => selected === "none" || !marker || finished()
export const unchangedOnBadInput = () =>
  selected === "none" || !malformed() || (settings === beforeSettings && !marker && !backup)
export const preservesKeys = () =>
  selected === "none" ||
  settings === beforeSettings ||
  (beforeSettings === "absent" && settings === "copied") ||
  (beforeSettings === "partial" && settings === "merged" && backup)
export const preservesCompanion = () =>
  selected === "none" || beforeCompanion === "absent" || companion === beforeCompanion
export const repairedOnSecondLaunch = () =>
  phase !== "done" || !retry || (marker && settings !== "invalid" && settings !== "absent")
export const appliesValidSettings = () =>
  !finished() ||
  selected === "none" ||
  source !== "valid" ||
  ((beforeSettings !== "absent" || settings === "copied") && (beforeSettings !== "partial" || settings === "merged"))
export const independentCopy = () => !finished() || selected === "none" || !hasCompanion || companion !== "absent"
export const recordsCompletion = () => !finished() || selected === "none" || marker === (directory && !malformed())
export const scansUnmarkedHome = () =>
  !finished() || alreadyMarked || profile === "override" || profile === "noFlat" || selected !== "none"
export const leavesSkippedStateAlone = () =>
  !finished() ||
  selected !== "none" ||
  (marker === alreadyMarked && settings === beforeSettings && companion === beforeCompanion && !backup)
export const reportsWork = () =>
  !finished() || adopted === (settings !== beforeSettings || companion !== beforeCompanion)
/** @eventually */
export const twoLaunches = () => phase === "done"
