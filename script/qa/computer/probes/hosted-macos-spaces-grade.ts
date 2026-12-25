// The target stays on its original desktop while the full-screen fixture
// takes the display to a different Space. Visibility alone cannot establish either membership.
import { type LedgerRow, parseLedger, type Verdict } from "./hosted-macos-live-ledger.ts"

type Answer = Pick<LedgerRow, "verdict" | "evidence">
const confirms = (evidence: string): Answer => ({ verdict: "CONFIRMS", evidence })
const contradicts = (evidence: string): Answer => ({ verdict: "CONTRADICTS", evidence })
const unmeasured = (evidence: string): Answer => ({ verdict: "UNMEASURED", evidence })

export const SPACE_ROWS = [
  "second-space-fullscreen",
  "copy-spaces",
  "display-spaces",
  "hwcapture",
  "hwcapture-off-space",
  "sck-off-space",
  "ax-windows-off-space",
  "ax-press-off-space",
  "space-visit-activate",
] as const
export type SpaceRow = (typeof SPACE_ROWS)[number]

type SpacesRead = {
  readonly active: number | null
  readonly target: readonly number[] | null
  readonly person: readonly number[] | null
  readonly displayCurrent: readonly number[] | null
  readonly note: string
}

type Frame =
  | { readonly kind: "frame"; readonly fixtureColorFraction: number; readonly note: string }
  | { readonly kind: "unresolved" | "not-listed" | "error"; readonly note: string }

type AxWindows =
  | { readonly kind: "read"; readonly contains: boolean; readonly count: number; readonly note: string }
  | { readonly kind: "error"; readonly note: string }

type Press =
  | { readonly kind: "pressed"; readonly lookup: string; readonly toggles: number; readonly note: string }
  | { readonly kind: "not-found" | "error"; readonly note: string }

type Visit =
  | {
      readonly kind: "tried"
      readonly before: Placement
      readonly method: string
      readonly switched: boolean
      readonly returned: boolean
      readonly note: string
    }
  | { readonly kind: "error"; readonly note: string }

type Placement = Pick<SpacesRead, "active" | "target"> & { readonly targetOnScreen: boolean | null }
type Bracketed<T> = {
  readonly result: T
  readonly around: { readonly before: Placement; readonly after: Placement }
}

export type FullScreenOutcome = "entered" | "refused" | "timeout" | "unknown"

export function fullScreenOutcome(ready: Readonly<Record<string, unknown>>): FullScreenOutcome {
  if (ready.outcome === "entered" && ready.fullScreen === true) return "entered"
  if (ready.outcome === "failed") return "refused"
  if (ready.outcome === "timeout") return "timeout"
  return "unknown"
}

export type Observations = {
  readonly before: {
    readonly spaces: SpacesRead
    readonly targetOnScreen: boolean
    readonly hw: Frame
    readonly sck: Frame
    readonly axWindows: AxWindows
    readonly axPress: Press
  }
  readonly person: {
    readonly started: boolean
    readonly fullScreenOutcome: FullScreenOutcome | null
    readonly note: string
  }
  readonly after: {
    readonly spaces: SpacesRead
    readonly targetOnScreen: boolean | null
    readonly personOnScreen: boolean | null
    readonly hw: Bracketed<Frame>
    readonly sck: Bracketed<Frame>
    readonly axWindows: Bracketed<AxWindows>
    readonly axPress: Bracketed<Press>
    readonly visit: Visit
  }
}

const FRAME_PASS = 0.8

const framePasses = (frame: Frame): boolean =>
  frame.kind === "frame" && frame.fixtureColorFraction >= FRAME_PASS && frame.fixtureColorFraction <= 1
const frameNote = (frame: Frame): string =>
  frame.kind === "frame"
    ? `fixture colour ${frame.fixtureColorFraction.toFixed(3)}; ${frame.note}`
    : `${frame.kind}: ${frame.note}`

export function onlySpace(ids: readonly number[] | null, expected: number | null): boolean {
  return expected !== null && Number.isSafeInteger(expected) && expected > 0 && ids?.length === 1 && ids[0] === expected
}

export function placement(
  o: Pick<Observations, "before" | "person"> & {
    after: Pick<Observations["after"], "spaces" | "targetOnScreen" | "personOnScreen">
  },
): Answer {
  const before = o.before.spaces
  const after = o.after.spaces
  const evidence = JSON.stringify({
    fixture: o.person,
    before: { ...before, targetOnScreen: o.before.targetOnScreen },
    after: { ...after, targetOnScreen: o.after.targetOnScreen, personOnScreen: o.after.personOnScreen },
  })
  if (!o.person.started || !o.before.targetOnScreen || !onlySpace(before.target, before.active))
    return unmeasured(`missing control: ${evidence}`)
  switch (o.person.fullScreenOutcome) {
    case "entered":
      break
    case "refused":
      return contradicts(evidence)
    case "timeout":
      return unmeasured(`full-screen timeout: ${evidence}`)
    case "unknown":
    case null:
      return unmeasured(`unknown full-screen outcome: ${evidence}`)
    default: {
      const unhandled: never = o.person.fullScreenOutcome
      throw new Error(`unhandled full-screen outcome: ${String(unhandled)}`)
    }
  }
  if (o.after.targetOnScreen === true) return contradicts(evidence)
  if (
    o.after.targetOnScreen !== false ||
    o.after.personOnScreen !== true ||
    before.active === after.active ||
    !onlySpace(before.displayCurrent, before.active) ||
    !onlySpace(after.displayCurrent, after.active) ||
    !onlySpace(after.person, after.active) ||
    !onlySpace(after.target, before.active)
  )
    return unmeasured(`incomplete or conflicting Space evidence: ${evidence}`)
  return confirms(evidence)
}

function frameAnswer(name: string, control: Frame, frame: Frame, offSpace = true): Answer {
  const evidence = `${name}: ${frameNote(frame)}; on-Space control ${frameNote(control)}`
  if (offSpace && !framePasses(control)) return unmeasured(evidence)
  if (framePasses(frame)) return confirms(evidence)
  if (frame.kind === "error") return unmeasured(evidence)
  return framePasses(control) || frame.kind === "unresolved" ? contradicts(evidence) : unmeasured(evidence)
}

function axWindowsOff(o: Observations): Answer {
  const { before, after } = o
  const evidence = `on-Space ${before.axWindows.note}; off-Space ${after.axWindows.result.note}`
  if (before.axWindows.kind !== "read" || !before.axWindows.contains || after.axWindows.result.kind !== "read")
    return unmeasured(`the on-Space AXWindows control or the off-Space read failed; ${evidence}`)
  return after.axWindows.result.contains ? confirms(evidence) : contradicts(evidence)
}

function axPressOff(o: Observations): Answer {
  const control = o.before.axPress
  const press = o.after.axPress.result
  const evidence = `on-Space control ${control.note}; off-Space ${press.kind} ${press.note}`
  if (control.kind !== "pressed" || control.toggles !== 1)
    return unmeasured(`the on-Space AX press control failed; ${evidence}`)
  if (press.kind === "error") return unmeasured(evidence)
  if (press.kind === "pressed" && press.toggles === 1) return confirms(`window found by ${press.lookup}; ${evidence}`)
  return contradicts(evidence)
}

function visitAnswer(visit: Extract<Visit, { kind: "tried" }>): Answer {
  const evidence = `${visit.method}: switched=${visit.switched} returned=${visit.returned}; ${visit.note}`
  return visit.switched && visit.returned ? confirms(evidence) : contradicts(evidence)
}

export function gradeSpaces(o: Observations): Map<SpaceRow, Answer> {
  const { before, after } = o
  const second = placement(o)
  const missing = unmeasured(`no_second_space: ${second.evidence}`)
  const proof = second.verdict === "CONFIRMS" ? second : missing
  const switched =
    o.person.started &&
    o.person.fullScreenOutcome === "entered" &&
    before.targetOnScreen &&
    after.targetOnScreen === false &&
    after.personOnScreen === true &&
    onlySpace(before.spaces.target, before.spaces.active) &&
    before.spaces.active !== after.spaces.active &&
    onlySpace(after.spaces.person, after.spaces.active)
  const onActive = switched && onlySpace(after.spaces.target, after.spaces.active)
  const staleDisplay =
    switched &&
    onlySpace(before.spaces.displayCurrent, before.spaces.active) &&
    onlySpace(after.spaces.displayCurrent, before.spaces.active)

  function bracket(
    around: Bracketed<unknown>["around"] | Pick<Bracketed<unknown>["around"], "before">,
    answer: Answer,
  ): Answer {
    if (proof.verdict !== "CONFIRMS") return missing
    for (const sample of "after" in around ? [around.before, around.after] : [around.before]) {
      if (sample.targetOnScreen === true) return unmeasured(`target_on_current_space: ${JSON.stringify(sample)}`)
      if (
        sample.targetOnScreen !== false ||
        sample.active !== after.spaces.active ||
        !onlySpace(sample.target, before.spaces.active)
      )
        return unmeasured(`placement changed or unknown: ${JSON.stringify(sample)}`)
    }
    return answer
  }

  return new Map<SpaceRow, Answer>([
    ["second-space-fullscreen", second],
    ["copy-spaces", onActive ? contradicts(second.evidence) : proof],
    ["display-spaces", staleDisplay ? contradicts(second.evidence) : proof],
    ["hwcapture", frameAnswer("SLSHWCaptureWindowList on the current Space", before.sck, before.hw, false)],
    [
      "hwcapture-off-space",
      bracket(after.hw.around, frameAnswer("SLSHWCaptureWindowList", before.hw, after.hw.result)),
    ],
    [
      "sck-off-space",
      bracket(after.sck.around, frameAnswer("SCK desktop-independent window", before.sck, after.sck.result)),
    ],
    ["ax-windows-off-space", bracket(after.axWindows.around, axWindowsOff(o))],
    ["ax-press-off-space", bracket(after.axPress.around, axPressOff(o))],
    [
      "space-visit-activate",
      after.visit.kind === "tried"
        ? bracket(after.visit, visitAnswer(after.visit))
        : second.verdict === "CONFIRMS"
          ? unmeasured(after.visit.note)
          : missing,
    ],
  ])
}

export function spaceRows(graded: Map<SpaceRow, Answer>, image: string, runLink?: string): LedgerRow<SpaceRow>[] {
  return [...graded].map(([question, answer]) => ({
    question,
    image,
    verdict: answer.verdict,
    evidence: runLink ? answer.evidence : `synthetic replay only: ${answer.evidence}`,
    rerun: runLink ?? `computer-live-macos-probe.yml (spaces, ${image})`,
  }))
}

export function compareLedgers(committed: string, measured: string): string[] {
  function index(text: string) {
    const rows = new Map<string, Verdict>()
    for (const row of parseLedger(text, SPACE_ROWS)) {
      const key = `${row.question}@${row.image}`
      if (rows.has(key)) throw new Error(`duplicate ledger row ${key}`)
      rows.set(key, row.verdict)
    }
    return rows
  }
  const was = index(committed)
  const now = index(measured)
  const keys = [...new Set([...was.keys(), ...now.keys()])]
  return keys
    .filter((key) => was.get(key) !== now.get(key))
    .map((key) => `${key}: committed ${was.get(key) ?? "nothing"}, measured ${now.get(key) ?? "nothing"}`)
}
