import type { Facts, Reading } from "./windows-full-verdicts.ts"

const unmeasured = (evidence: string): Reading => ({ verdict: "UNMEASURED", evidence })
const result = (ok: boolean, evidence: string): Reading => ({ verdict: ok ? "CONFIRMS" : "CONTRADICTS", evidence })
const record = (value: unknown): value is Facts => typeof value === "object" && value !== null && !Array.isArray(value)
const records = (value: unknown): Facts[] => (Array.isArray(value) && value.every(record) ? value : [])
const fraction = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1

function foreground(f: Facts): Reading {
  if (f.originSet !== true) return unmeasured("origin foreground control failed")
  const methods = records(f.methods)
  const names = ["plain", "alt-tap", "attach"]
  const last = methods.at(-1)
  if (
    !last ||
    methods.length > names.length ||
    methods.some(
      (m, i) =>
        m.name !== names[i] ||
        (m.landed === true
          ? m !== last || typeof m.ms !== "number" || !Number.isFinite(m.ms) || m.ms < 0
          : m.landed !== false || m.ms !== -1),
    )
  )
    return unmeasured("invalid foreground attempts")
  if (!last.landed)
    return methods.length === names.length
      ? result(false, "all foreground methods refused")
      : unmeasured("incomplete foreground attempts")
  if (!record(f.restore)) return unmeasured("missing restore")
  const { pointerDeltaPx: delta, foregroundIsOrigin: back } = f.restore
  if (typeof back !== "boolean" || typeof delta !== "number" || !Number.isFinite(delta) || delta < 0)
    return unmeasured("invalid restore readback")
  return result(back && delta <= 1, `${last.name} in ${last.ms}ms; origin foreground=${back}, pointer delta=${delta}px`)
}

function hooks(f: Facts): Reading {
  const { hooks, tagged, person, mouse } = f
  if (
    !record(hooks) ||
    hooks.keyboard !== true ||
    hooks.mouse !== true ||
    f.fixtureForeground !== true ||
    !record(tagged) ||
    tagged.hookSeen !== true ||
    tagged.fixtureGot !== true ||
    tagged.dropped !== false
  )
    return unmeasured("missing hooks, foreground or tagged delivery control")
  if (!record(person) || person.sent !== 2 || person.fixtureForeground !== true || !record(mouse) || mouse.sent !== 1)
    return unmeasured("second process did not send both inputs to the foreground fixture")
  if (
    typeof person.hookSeen !== "boolean" ||
    typeof mouse.hookSeen !== "boolean" ||
    typeof person.swallowed !== "boolean" ||
    typeof mouse.swallowed !== "boolean" ||
    typeof person.fixtureGot !== "boolean" ||
    typeof mouse.pointerMoved !== "boolean"
  )
    return unmeasured("incomplete hook readback")
  if (person.hookSeen && (person.extraInfo !== 0 || person.injectedFlag !== true))
    return unmeasured("key was not the untagged injected control")
  return result(
    person.hookSeen &&
      person.swallowed &&
      !person.fixtureGot &&
      mouse.hookSeen &&
      mouse.swallowed &&
      !mouse.pointerMoved,
    `tagged delivered; key seen=${person.hookSeen} dropped=${person.swallowed} received=${person.fixtureGot}; ` +
      `move seen=${mouse.hookSeen} dropped=${mouse.swallowed} moved=${mouse.pointerMoved}`,
  )
}

function capture(f: Facts): Reading {
  const a = f.affinity
  const routes = records(f.routes)
  const gdi = routes.find((r) => r.route === "gdi")
  const wgc = routes.find((r) => r.route === "wgc")
  if (routes.length !== 2 || !gdi || !wgc || wgc.toolArch !== (f.arch === "ARM64" ? "Arm64" : "X64"))
    return unmeasured("need GDI and native WGC frames")
  if (!record(a) || typeof a.setOk !== "boolean" || typeof a.readback !== "number" || !Number.isInteger(a.readback))
    return unmeasured("missing affinity readback")
  const pre = f.preAffinity
  const beforeFlagged = record(pre) ? pre.flagged : undefined
  const beforeControl = record(pre) ? pre.control : undefined
  if (!fraction(beforeFlagged) || !fraction(beforeControl)) return unmeasured("missing pre-affinity visibility control")
  if (beforeFlagged < 0.8 || beforeControl < 0.8)
    return unmeasured(`window not visible before affinity: flagged=${beforeFlagged} control=${beforeControl}`)
  const evidence = [
    `affinity set=${a.setOk} readback=${a.readback}`,
    `pre-affinity flagged=${beforeFlagged} control=${beforeControl}`,
  ]
  let excluded = a.setOk && a.readback === 0x11
  for (const r of routes) {
    if ("error" in r || !fraction(r.control) || r.control < 0.8 || !fraction(r.flagged))
      return unmeasured(`${r.route} missing contrast control or frame read failed`)
    evidence.push(`${r.route} flagged=${r.flagged} control=${r.control}`)
    if (r.flagged > 0.02) excluded = false
  }
  return result(excluded, evidence.join("; "))
}

function desktop(f: Facts): Reading {
  const { originDesktop, targetDesktop, before, enter, restore } = f
  if (
    typeof originDesktop !== "string" ||
    !originDesktop.trim() ||
    typeof targetDesktop !== "string" ||
    !targetDesktop.trim() ||
    originDesktop.trim().toLowerCase() === targetDesktop.trim().toLowerCase() ||
    !record(before) ||
    before.originOnCurrent !== true ||
    before.targetOnCurrent !== false
  )
    return unmeasured("no distinct off-desktop target established")
  if (
    !record(enter) ||
    !record(restore) ||
    typeof enter.foregroundIsTarget !== "boolean" ||
    typeof enter.targetOnCurrent !== "boolean" ||
    typeof restore.foregroundIsOrigin !== "boolean" ||
    typeof restore.originOnCurrent !== "boolean"
  )
    return unmeasured("missing desktop or foreground readback")
  return result(
    enter.foregroundIsTarget && enter.targetOnCurrent && restore.foregroundIsOrigin && restore.originOnCurrent,
    `visit foreground=${enter.foregroundIsTarget} current=${enter.targetOnCurrent}; ` +
      `restore foreground=${restore.foregroundIsOrigin} current=${restore.originOnCurrent}`,
  )
}

function nativeJudge(judge: (f: Facts) => Reading): (f: Facts) => Reading {
  return (f) => {
    if ("error" in f) return unmeasured("probe error; see raw facts")
    const arch = f.runner === "windows-11-arm" ? "ARM64" : "AMD64"
    if (f.arch !== arch || f.processArch !== arch) return unmeasured(`expected native ${arch} CPU and process`)
    if (f.inputDesktop !== "Default") return unmeasured("interactive input desktop not established")
    return judge(f)
  }
}

export const verdictForegroundAcquire = nativeJudge(foreground)
export const verdictLlHooks = nativeJudge(hooks)
export const verdictCaptureExclusion = nativeJudge(capture)
export const verdictVirtualDesktop = nativeJudge(desktop)
