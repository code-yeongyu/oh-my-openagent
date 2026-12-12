// Grading of the hosted-macOS Spaces probe. Pure: the driver collects Observations on the runner,
// this module turns them into ledger rows.
//
// Decision rules, fixed before the first hosted run:
//   - A second Space exists only when the person's window reported native full screen AND the public window list
//     shows the target on screen before and off screen after, with the person's window on screen.
//   - Without it, every off-Space row is UNMEASURED and its evidence starts "no_second_space".
//   - An off-Space leg whose target read on screen right before or after it is UNMEASURED
//     ("target_on_current_space"): it measured the current Space, so it can never confirm.
//   - A negative needs a positive control from the same run (the same leg on the current Space); otherwise UNMEASURED.
//   - Frames pass at a fixture-colour fraction of 0.8 (the off-Space capture live-leg threshold).

import { formatRow, type LedgerRow, parseLedger, type Verdict } from "./hosted-macos-live-ledger.ts"
import { type Answer, confirms, contradicts, unmeasured } from "./hosted-macos-live-questions.ts"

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

export type SpacesRead = {
  readonly active: number | null
  readonly target: readonly number[] | null
  readonly person: readonly number[] | null
  readonly displayCurrent: readonly number[] | null
  readonly note: string
}

export type Frame =
  | { readonly kind: "frame"; readonly fixtureColorFraction: number; readonly note: string }
  | { readonly kind: "unresolved" | "not-listed" | "error"; readonly note: string }

export type AxWindows =
  | { readonly kind: "read"; readonly contains: boolean; readonly count: number; readonly note: string }
  | { readonly kind: "error"; readonly note: string }

export type Press =
  | { readonly kind: "pressed"; readonly lookup: string; readonly toggles: number; readonly note: string }
  | { readonly kind: "not-found" | "error"; readonly note: string }

export type Visit =
  | {
      readonly kind: "tried"
      readonly method: string
      readonly switched: boolean
      readonly returned: boolean
      readonly note: string
    }
  | { readonly kind: "error"; readonly note: string }

export type Placement = { readonly targetOnScreen: boolean; readonly active: number | null }
export type Bracketed<T> = {
  readonly result: T
  readonly around: { readonly before: Placement; readonly after: Placement }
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
  readonly person: { readonly started: boolean; readonly enteredFullScreen: boolean; readonly note: string }
  readonly after: {
    readonly spaces: SpacesRead
    readonly targetOnScreen: boolean
    readonly personOnScreen: boolean
    readonly hw: Bracketed<Frame>
    readonly sck: Bracketed<Frame>
    readonly axWindows: AxWindows
    readonly axPress: Bracketed<Press>
    readonly visit: Visit
  }
}

const FRAME_PASS = 0.8

const framePasses = (frame: Frame): boolean => frame.kind === "frame" && frame.fixtureColorFraction >= FRAME_PASS
const frameNote = (frame: Frame): string =>
  frame.kind === "frame"
    ? `fixture colour ${frame.fixtureColorFraction.toFixed(3)}; ${frame.note}`
    : `${frame.kind}: ${frame.note}`

function secondSpace(o: Observations): Answer {
  const evidence = `person ${o.person.note}; target on screen before=${o.before.targetOnScreen} after=${o.after.targetOnScreen}; person on screen=${o.after.personOnScreen}`
  if (!o.person.started) return unmeasured(`the person fixture did not start; ${evidence}`)
  const established =
    o.person.enteredFullScreen && o.before.targetOnScreen && !o.after.targetOnScreen && o.after.personOnScreen
  return established ? confirms(evidence) : contradicts(evidence)
}

function offSpaceLeg(established: boolean, around: Bracketed<unknown>["around"] | null, grade: () => Answer): Answer {
  if (!established) return unmeasured("no_second_space: the full-screen fixture did not move the target off screen")
  if (around !== null && (around.before.targetOnScreen || around.after.targetOnScreen))
    return unmeasured(`target_on_current_space: the target read on screen around the leg ${JSON.stringify(around)}`)
  return grade()
}

function frameAnswer(name: string, control: Frame, frame: Frame): Answer {
  const evidence = `${name}: ${frameNote(frame)}; on-Space control ${frameNote(control)}`
  if (framePasses(frame)) return confirms(evidence)
  if (frame.kind === "error") return unmeasured(evidence)
  return framePasses(control) || frame.kind === "unresolved" ? contradicts(evidence) : unmeasured(evidence)
}

function copySpaces(o: Observations): Answer {
  const { before, after } = o
  const evidence = `before ${before.spaces.note}; after ${after.spaces.note}`
  if (after.spaces.target === null || after.spaces.active === null || before.spaces.target === null)
    return contradicts(`SLSCopySpacesForWindows or SLSGetActiveSpace did not resolve; ${evidence}`)
  const sawOnSpace = before.spaces.active !== null && before.spaces.target.includes(before.spaces.active)
  const sawOffSpace = after.spaces.target.length > 0 && !after.spaces.target.includes(after.spaces.active)
  const sawPerson = after.spaces.person?.includes(after.spaces.active) ?? false
  return sawOnSpace && sawOffSpace && sawPerson ? confirms(evidence) : contradicts(evidence)
}

function displaySpaces(o: Observations): Answer {
  const { before, after } = o
  const evidence = `before ${before.spaces.note}; after ${after.spaces.note}`
  if (before.spaces.displayCurrent === null || after.spaces.displayCurrent === null)
    return contradicts(`SLSCopyManagedDisplaySpaces did not resolve; ${evidence}`)
  const followed =
    after.spaces.displayCurrent.length > 0 &&
    after.spaces.person !== null &&
    after.spaces.displayCurrent.some((space) => after.spaces.person?.includes(space)) &&
    before.spaces.displayCurrent.every((space) => !after.spaces.displayCurrent?.includes(space))
  return followed ? confirms(evidence) : contradicts(evidence)
}

function axWindowsOff(o: Observations): Answer {
  const { before, after } = o
  const evidence = `on-Space ${before.axWindows.note}; off-Space ${after.axWindows.note}`
  if (before.axWindows.kind !== "read" || !before.axWindows.contains || after.axWindows.kind !== "read")
    return unmeasured(`the on-Space AXWindows control or the off-Space read failed; ${evidence}`)
  return after.axWindows.contains ? confirms(evidence) : contradicts(evidence)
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

function visitAnswer(o: Observations): Answer {
  const visit = o.after.visit
  if (visit.kind === "error") return unmeasured(visit.note)
  const evidence = `${visit.method}: switched=${visit.switched} returned=${visit.returned}; ${visit.note}`
  return visit.switched ? confirms(evidence) : contradicts(evidence)
}

export function gradeSpaces(o: Observations): Map<SpaceRow, Answer> {
  const established = secondSpace(o).verdict === "CONFIRMS"
  const { before, after } = o
  return new Map<SpaceRow, Answer>([
    ["second-space-fullscreen", secondSpace(o)],
    ["copy-spaces", offSpaceLeg(established, null, () => copySpaces(o))],
    ["display-spaces", offSpaceLeg(established, null, () => displaySpaces(o))],
    ["hwcapture", frameAnswer("SLSHWCaptureWindowList on the current Space", before.sck, before.hw)],
    [
      "hwcapture-off-space",
      offSpaceLeg(established, after.hw.around, () =>
        frameAnswer("SLSHWCaptureWindowList", before.hw, after.hw.result),
      ),
    ],
    [
      "sck-off-space",
      offSpaceLeg(established, after.sck.around, () =>
        frameAnswer("SCK desktop-independent window", before.sck, after.sck.result),
      ),
    ],
    ["ax-windows-off-space", offSpaceLeg(established, null, () => axWindowsOff(o))],
    ["ax-press-off-space", offSpaceLeg(established, after.axPress.around, () => axPressOff(o))],
    ["space-visit-activate", offSpaceLeg(established, null, () => visitAnswer(o))],
  ])
}

export function rerunSpaces(row: SpaceRow, image: string): string {
  return `bun script/qa/computer/probes/hosted-macos-spaces.ts (GitHub-hosted ${image} runner; row ${row})`
}

export function spaceRows(graded: Map<SpaceRow, Answer>, image: string, link: string): LedgerRow<SpaceRow>[] {
  return [...graded].map(([question, answer]) => ({
    question,
    image,
    verdict: answer.verdict,
    evidence: `${answer.evidence} | run ${link}`,
    rerun: rerunSpaces(question, image),
  }))
}

export function compareLedgers(committed: string, measured: string): string[] {
  const index = (text: string) =>
    new Map<string, Verdict>(parseLedger(text, SPACE_ROWS).map((row) => [`${row.question}@${row.image}`, row.verdict]))
  const was = index(committed)
  const now = index(measured)
  const keys = [...new Set([...was.keys(), ...now.keys()])]
  return keys
    .filter((key) => was.get(key) !== now.get(key))
    .map((key) => `${key}: committed ${was.get(key) ?? "nothing"}, measured ${now.get(key) ?? "nothing"}`)
}

export { formatRow }
