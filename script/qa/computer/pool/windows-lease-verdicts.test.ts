import { describe, expect, test } from "bun:test"

import {
  verdictCaptureExclusion,
  verdictForegroundAcquire,
  verdictLlHooks,
  verdictVirtualDesktop,
} from "./windows-lease-verdicts.ts"

const native = { runner: "windows-latest", arch: "AMD64", processArch: "X64" }

describe("foreground-acquire", () => {
  const base = {
    ...native,
    leg: "foreground-acquire",
    originSet: true,
    methods: [
      { name: "plain", landed: false, ms: -1 },
      { name: "alt-tap", landed: true, ms: 12 },
    ],
    restore: { foregroundIsOrigin: true, pointerDeltaPx: 0 },
  }

  test("#given an acquire and a full restore #then CONFIRMS naming the method", () => {
    const r = verdictForegroundAcquire(base)
    expect(r.verdict).toBe("CONFIRMS")
    expect(r.evidence).toContain("alt-tap")
  })

  test("#given the origin never became foreground #then UNMEASURED, not a refusal", () => {
    expect(verdictForegroundAcquire({ ...base, originSet: false }).verdict).toBe("UNMEASURED")
  })

  test("#given every method refused under a working origin control #then CONTRADICTS", () => {
    const methods = base.methods.map((m) => ({ ...m, landed: false }))
    expect(verdictForegroundAcquire({ ...base, methods }).verdict).toBe("CONTRADICTS")
  })

  test("#given the pointer is not back within 1 px #then CONTRADICTS", () => {
    const restore = { foregroundIsOrigin: true, pointerDeltaPx: 3 }
    expect(verdictForegroundAcquire({ ...base, restore }).verdict).toBe("CONTRADICTS")
  })

  test("#given the ARM64 runner ran the probe emulated #then UNMEASURED", () => {
    const f = { ...base, runner: "windows-11-arm", arch: "ARM64", processArch: "X64" }
    expect(verdictForegroundAcquire(f).verdict).toBe("UNMEASURED")
  })

  test("#given the leg errored #then UNMEASURED", () => {
    expect(verdictForegroundAcquire({ ...native, leg: "foreground-acquire", error: "boom" }).verdict).toBe("UNMEASURED")
  })
})

describe("ll-hooks", () => {
  const base = {
    ...native,
    leg: "ll-hooks",
    hooks: { keyboard: true, mouse: true },
    tagged: { hookSeen: true, fixtureGot: true },
    person: { hookSeen: true, extraInfo: 0, swallowed: true, fixtureGot: false, fixtureForeground: true },
    mouse: { hookSeen: true, swallowed: true, pointerMoved: false },
  }

  test("#given the fixture lost the foreground while the person typed #then UNMEASURED, a miss proves nothing", () => {
    const person = { ...base.person, fixtureForeground: false }
    expect(verdictLlHooks({ ...base, person }).verdict).toBe("UNMEASURED")
  })

  test("#given the untagged second-process key was seen and dropped #then CONFIRMS", () => {
    expect(verdictLlHooks(base).verdict).toBe("CONFIRMS")
  })

  test("#given the hook dropped the key but the fixture still got it #then CONTRADICTS", () => {
    const person = { ...base.person, fixtureGot: true }
    expect(verdictLlHooks({ ...base, person }).verdict).toBe("CONTRADICTS")
  })

  test("#given the hook never saw the second-process key #then CONTRADICTS", () => {
    const person = { ...base.person, hookSeen: false, swallowed: false }
    expect(verdictLlHooks({ ...base, person }).verdict).toBe("CONTRADICTS")
  })

  test("#given the tagged control never reached the fixture #then UNMEASURED", () => {
    expect(verdictLlHooks({ ...base, tagged: { hookSeen: true, fixtureGot: false } }).verdict).toBe("UNMEASURED")
  })

  test("#given the dropped pointer move still moved the pointer #then CONTRADICTS", () => {
    const mouse = { ...base.mouse, pointerMoved: true }
    expect(verdictLlHooks({ ...base, mouse }).verdict).toBe("CONTRADICTS")
  })

  test("#given a hook failed to install #then UNMEASURED", () => {
    expect(verdictLlHooks({ ...base, hooks: { keyboard: true, mouse: false } }).verdict).toBe("UNMEASURED")
  })
})

describe("capture-exclusion", () => {
  const route = (name: string, flagged: number, control: number) => ({ route: name, flagged, control })
  const base = {
    ...native,
    leg: "capture-exclusion",
    affinity: { setOk: true, error: 0, readback: 17 },
    routes: [route("gdi", 0, 1), route("wgc", 0.01, 0.99)],
  }

  test("#given the flagged window is absent and the control present on every route #then CONFIRMS", () => {
    expect(verdictCaptureExclusion(base).verdict).toBe("CONFIRMS")
  })

  test("#given the flagged window shows on one route #then CONTRADICTS naming it", () => {
    const r = verdictCaptureExclusion({ ...base, routes: [route("gdi", 0, 1), route("wgc", 0.9, 0.99)] })
    expect(r.verdict).toBe("CONTRADICTS")
    expect(r.evidence).toContain("wgc")
  })

  test("#given the control is missing from a frame #then UNMEASURED, an empty frame proves nothing", () => {
    expect(verdictCaptureExclusion({ ...base, routes: [route("gdi", 0, 0), route("wgc", 0, 1)] }).verdict).toBe(
      "UNMEASURED",
    )
  })

  test("#given one route errored and another held the flag with its control #then CONFIRMS naming the errored route", () => {
    const routes = [route("gdi", 0, 1), { route: "wgc", error: "no device" }]
    const r = verdictCaptureExclusion({ ...base, routes })
    expect(r.verdict).toBe("CONFIRMS")
    expect(r.evidence).toContain("wgc error=no device")
  })

  test("#given every route errored #then UNMEASURED", () => {
    const routes = [
      { route: "gdi", error: "x" },
      { route: "wgc", error: "y" },
    ]
    expect(verdictCaptureExclusion({ ...base, routes }).verdict).toBe("UNMEASURED")
  })

  test("#given the affinity call was refused while capture works #then CONTRADICTS", () => {
    const affinity = { setOk: false, error: 8, readback: 0 }
    expect(verdictCaptureExclusion({ ...base, affinity }).verdict).toBe("CONTRADICTS")
  })
})

describe("virtual-desktop", () => {
  const base = {
    ...native,
    leg: "virtual-desktop",
    originDesktop: "a",
    targetDesktop: "b",
    before: { originOnCurrent: true, targetOnCurrent: false },
    enter: { foregroundIsTarget: true, targetOnCurrent: true },
    restore: { foregroundIsOrigin: true, originOnCurrent: true },
  }

  test("#given activation visited the target's desktop and returned #then CONFIRMS", () => {
    expect(verdictVirtualDesktop(base).verdict).toBe("CONFIRMS")
  })

  test("#given the target was on the current desktop #then UNMEASURED no_second_desktop, never CONFIRMS", () => {
    const r = verdictVirtualDesktop({ ...base, before: { originOnCurrent: true, targetOnCurrent: true } })
    expect(r.verdict).toBe("UNMEASURED")
    expect(r.evidence).toContain("no_second_desktop")
  })

  test("#given both windows on one desktop id #then UNMEASURED no_second_desktop", () => {
    expect(verdictVirtualDesktop({ ...base, targetDesktop: "a" }).evidence).toContain("no_second_desktop")
  })

  test("#given activation did not switch the desktop #then CONTRADICTS", () => {
    const enter = { foregroundIsTarget: false, targetOnCurrent: false }
    expect(verdictVirtualDesktop({ ...base, enter }).verdict).toBe("CONTRADICTS")
  })

  test("#given the origin desktop was not restored #then CONTRADICTS", () => {
    const restore = { foregroundIsOrigin: true, originOnCurrent: false }
    expect(verdictVirtualDesktop({ ...base, restore }).verdict).toBe("CONTRADICTS")
  })
})
