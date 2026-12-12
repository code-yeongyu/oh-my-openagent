// Verdicts for the four hosted-Windows questions behind the foreground lease (foreground-acquire, ll-hooks,
// capture-exclusion, virtual-desktop), derived from the raw facts script/qa/computer/probes/hosted-windows-live.ps1
// prints one JSON line per leg and run. Same rules as the full tier: a finding needs its positive control in the same
// run, an errored leg or a failed read is UNMEASURED, never a negative.

import { errored, type Facts, field, list, num, type Reading, reading, str, yes } from "./windows-full-verdicts.ts"

/** WDA_EXCLUDEFROMCAPTURE, read back with GetWindowDisplayAffinity. */
const WDA_EXCLUDEFROMCAPTURE = 0x11
/** A window is in a frame when this share of its rectangle carries its colour, and absent below the floor. */
const PRESENT = 0.8
const ABSENT = 0.02
/** The lease puts the pointer back within this many pixels of its origin. */
const POINTER_SLACK_PX = 1

// The ARM64 row must come from a native ARM64 probe: an emulated x64 PowerShell would measure the emulator.
function emulated(f: Facts): Reading | null {
  const runner = str(f, "runner") ?? ""
  const proc = str(f, "processArch")
  if (runner.includes("arm") && proc !== "Arm64" && proc !== "ARM64")
    return reading("UNMEASURED", `probe ran as ${proc} on ${runner}, not native ARM64`)
  return null
}

const gate = (f: Facts): Reading | null => errored(f) ?? emulated(f)

export function verdictForegroundAcquire(f: Facts): Reading {
  const g = gate(f)
  if (g) return g
  if (!yes(f, "originSet")) return reading("UNMEASURED", "the origin window never became foreground (control failed)")
  const methods = list(f, "methods")
  const tried = methods.map((m) => `${str(m, "name")}=${yes(m, "landed") ? `${num(m, "ms")}ms` : "refused"}`).join(",")
  const won = methods.find((m) => yes(m, "landed"))
  if (!won) return reading("CONTRADICTS", `foreground lock refused every method [${tried}]`)
  const r = field(f, "restore")
  const delta = num(r, "pointerDeltaPx")
  const back = `origin foreground=${yes(r, "foregroundIsOrigin")} pointer delta=${delta}px`
  if (!yes(r, "foregroundIsOrigin") || delta === null || delta > POINTER_SLACK_PX)
    return reading("CONTRADICTS", `acquired via ${str(won, "name")} but not restored: ${back} [${tried}]`)
  return reading("CONFIRMS", `acquired via ${str(won, "name")} and restored: ${back} [${tried}]`)
}

export function verdictLlHooks(f: Facts): Reading {
  const g = gate(f)
  if (g) return g
  const hooks = field(f, "hooks")
  if (!yes(hooks, "keyboard") || !yes(hooks, "mouse"))
    return reading("UNMEASURED", `hooks not installed: keyboard=${yes(hooks, "keyboard")} mouse=${yes(hooks, "mouse")}`)
  const tagged = field(f, "tagged")
  if (!yes(tagged, "hookSeen") || !yes(tagged, "fixtureGot"))
    return reading(
      "UNMEASURED",
      `tagged control not delivered: hookSeen=${yes(tagged, "hookSeen")} fixtureGot=${yes(tagged, "fixtureGot")}`,
    )
  const p = field(f, "person")
  const m = field(f, "mouse")
  const seen = `person key hookSeen=${yes(p, "hookSeen")} extraInfo=${num(p, "extraInfo")} dropped=${yes(p, "swallowed")} fixtureGot=${yes(p, "fixtureGot")}; person move hookSeen=${yes(m, "hookSeen")} dropped=${yes(m, "swallowed")} pointerMoved=${yes(m, "pointerMoved")}; tagged key passed`
  if (!yes(p, "fixtureForeground"))
    return reading(
      "UNMEASURED",
      `fixture was not foreground when the person typed, a missed key proves nothing; ${seen}`,
    )
  if (!yes(p, "hookSeen") || !yes(m, "hookSeen"))
    return reading("CONTRADICTS", `hook blind to second-process input; ${seen}`)
  if (yes(p, "fixtureGot") || yes(m, "pointerMoved"))
    return reading("CONTRADICTS", `dropped input still took effect; ${seen}`)
  return reading("CONFIRMS", seen)
}

export function verdictCaptureExclusion(f: Facts): Reading {
  const g = gate(f)
  if (g) return g
  const a = field(f, "affinity")
  const flag = `affinity set=${yes(a, "setOk")} error=${num(a, "error")} readback=0x${(num(a, "readback") ?? 0).toString(16)}`
  const routes = list(f, "routes")
  if (routes.length === 0) return reading("UNMEASURED", `no capture route read; ${flag}`)
  const shown = routes
    .map((r) => {
      const e = str(r, "error")
      return e
        ? `${str(r, "route")} error=${e}`
        : `${str(r, "route")} flagged=${num(r, "flagged")} control=${num(r, "control")}`
    })
    .join("; ")
  const ran = routes.filter((r) => str(r, "error") === null)
  if (ran.length === 0 || ran.some((r) => (num(r, "control") ?? 0) < PRESENT))
    return reading(
      "UNMEASURED",
      `control window missing or route errored, an empty frame proves nothing [${shown}]; ${flag}`,
    )
  if (!yes(a, "setOk") || num(a, "readback") !== WDA_EXCLUDEFROMCAPTURE)
    return reading("CONTRADICTS", `WDA_EXCLUDEFROMCAPTURE not applied while capture works [${shown}]; ${flag}`)
  const leaked = ran.filter((r) => (num(r, "flagged") ?? 1) > ABSENT).map((r) => str(r, "route"))
  if (leaked.length > 0)
    return reading("CONTRADICTS", `flagged window visible on ${leaked.join(",")} [${shown}]; ${flag}`)
  return reading("CONFIRMS", `flagged window absent, control present on every route that ran [${shown}]; ${flag}`)
}

export function verdictVirtualDesktop(f: Facts): Reading {
  const g = gate(f)
  if (g) return g
  const before = field(f, "before")
  const enter = field(f, "enter")
  const restore = field(f, "restore")
  const origin = str(f, "originDesktop")
  const target = str(f, "targetDesktop")
  const seen = `origin=${origin} target=${target}; before targetOnCurrent=${yes(before, "targetOnCurrent")}; enter foreground=${yes(enter, "foregroundIsTarget")} targetOnCurrent=${yes(enter, "targetOnCurrent")}; restore foreground=${yes(restore, "foregroundIsOrigin")} originOnCurrent=${yes(restore, "originOnCurrent")}`
  if (origin === null || target === null || origin === target || yes(before, "targetOnCurrent"))
    return reading("UNMEASURED", `no_second_desktop: the target is not on another desktop; ${seen}`)
  if (!yes(before, "originOnCurrent")) return reading("UNMEASURED", `origin not on the current desktop; ${seen}`)
  if (!yes(enter, "foregroundIsTarget") || !yes(enter, "targetOnCurrent"))
    return reading("CONTRADICTS", `activation did not visit the target's desktop; ${seen}`)
  if (!yes(restore, "foregroundIsOrigin") || !yes(restore, "originOnCurrent"))
    return reading("CONTRADICTS", `visited but the origin desktop was not restored; ${seen}`)
  return reading("CONFIRMS", `activation visited the target's desktop and returned; ${seen}`)
}
