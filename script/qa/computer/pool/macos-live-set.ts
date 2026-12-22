// The legs of the hosted macOS live set, what proves each, and the one place that counts them. A leg this commit or a
// hosted runner cannot carry is owed with its reason; where the engine must refuse it, the refusal has to be seen first.
// Counting an owed leg as a pass refuses the whole set, so no SET line is printed.

import { z } from "zod"

import type { IMAGES } from "../probes/hosted-macos-live-ledger.ts"
import { receiptLine, type ScenarioReceipt, summarizeSet } from "./live-set.ts"
import {
  all,
  backgroundOpen,
  cadenceUnmeasured,
  consentDecides,
  cursorGlide,
  displayFrame,
  enginePress,
  guardRows,
  type Judge,
  leaseBorder,
  leaseCursor,
  leasedCell,
  leaseEnds,
  offSpaceCapture,
  offSpacePress,
  oneClick,
  refusedWith,
  selfTest,
  undisturbed,
} from "./macos-live-verdicts.ts"

export type Image = (typeof IMAGES)[number]

const MINUTE_MS = 60_000

/** The commands of the set in the order they run, each with its limit. The self-test is first: it proves the detectors. */
export const RUNS = {
  "sentinel-selftest": { limitMs: 20 * MINUTE_MS, exits: [0] },
  "off-space-capture": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "capture-helper": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "shipped-engine-input": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "background-click": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "background-click-off-space": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "background-open": { limitMs: 8 * MINUTE_MS, exits: [0] },
  "engine-press": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "ax-press-off-space": { limitMs: 5 * MINUTE_MS, exits: [0] },
  "lease-return": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "lease-space-visit": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "lease-escape": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "lease-user-key": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "lease-border": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "lease-cursor": { limitMs: 3 * MINUTE_MS, exits: [0] },
  "input-guard": { limitMs: 5 * MINUTE_MS, exits: [0] },
  "cursor-glide": { limitMs: 10 * MINUTE_MS, exits: [0] },
} as const satisfies Readonly<Record<string, { readonly limitMs: number; readonly exits: readonly number[] }>>
export type RunName = keyof typeof RUNS

export const isRunName = (name: string): name is RunName => Object.hasOwn(RUNS, name)

export const SELF_TEST = "sentinel-selftest"

type Carried = { readonly run: RunName; readonly judge: Judge; readonly oracle: string; readonly refusal: string }
/** `sees` is what has to be in the transcript of its run for as long as the leg is owed: a refusal, or that nothing is there. */
type Owed = { readonly owed: string; readonly sees: { readonly run: RunName; readonly judge: Judge } }

export type MacosLeg = { readonly leg: string } & (Carried | Owed)

const refused = (leg: RunName, code: string, owed: string): MacosLeg => ({
  leg,
  owed,
  sees: { run: leg, judge: all(refusedWith(leg, code), undisturbed(leg)) },
})

export const MACOS_LEGS: readonly MacosLeg[] = [
  {
    leg: SELF_TEST,
    run: "sentinel-selftest",
    judge: selfTest,
    oracle: "one planted disturbance per detector",
    refusal: "a null run reads none and a Space change behind a sleeping display is not a pass",
  },
  {
    leg: "off-space-capture",
    run: "off-space-capture",
    judge: all(offSpaceCapture, undisturbed("off-space-capture")),
    oracle: "fixture colour in the engine's frame and the sentinel",
    refusal: "a frame below the colour share, or a changed Space, fails",
  },
  {
    leg: "capture-helper",
    run: "capture-helper",
    judge: all(displayFrame, undisturbed("capture-helper")),
    oracle: "front application read by the sentinel while the engine's capture helper runs",
    refusal: "without the helper a display has no frame",
  },
  {
    leg: "shipped-engine-input",
    run: "shipped-engine-input",
    judge: all(consentDecides, undisturbed("shipped-engine-input")),
    oracle: "the fixture's own click count around the user's consent, and the sentinel",
    refusal: "without a consent file, and after it was withdrawn, the same click is refused",
  },
  {
    leg: "background-click",
    run: "background-click",
    judge: all(oneClick, undisturbed("background-click")),
    oracle: "the fixture's own click count and the sentinel",
    refusal: "a second delivery counts two",
  },
  refused(
    "background-click-off-space",
    "BackgroundUnavailable",
    "the background pointer is refused on another Space until the pid route is confirmed there",
  ),
  {
    leg: "background-open",
    run: "background-open",
    judge: backgroundOpen,
    oracle: "the front application as Launch Services names it to another tool, twelve times after each call",
    refusal: "an activating open changes the same samples",
  },
  {
    leg: "engine-press",
    run: "engine-press",
    judge: all(enginePress, undisturbed("engine-press")),
    oracle: "the fixture's own count of its checkbox, and the sentinel",
    refusal: "a refused or repeated press does not count one",
  },
  {
    leg: "ax-press-off-space",
    run: "ax-press-off-space",
    judge: offSpacePress,
    oracle: "the fixture's pressCount and the sentinel; through the backend, whose token step the control takes away",
    refusal: "without the token step the window is not reached",
  },
  {
    leg: "lease-return",
    run: "lease-return",
    judge: leasedCell,
    oracle: "front application, eight desktop reads before and after the lease, and the fixture's click count",
    refusal: "a signal that differs from its origin after the lease fails the cell",
  },
  refused("lease-space-visit", "SpaceUnsupported", "a lease may not visit another Space before macOS 27"),
  {
    leg: "lease-escape",
    run: "lease-escape",
    judge: leaseEnds("lease-escape"),
    oracle: "a second process's Escape and the front application read by the sentinel's recorder",
    refusal: "a return after more than 500 ms fails",
  },
  {
    leg: "lease-user-key",
    run: "lease-user-key",
    judge: leaseEnds("lease-user-key"),
    oracle: "a second process's key and the front application read by the sentinel's recorder",
    refusal: "a key that reaches the fixture fails",
  },
  {
    leg: "lease-border",
    run: "lease-border",
    judge: leaseBorder,
    oracle: "unfiltered display pixels and the front application, both read outside the engine",
    refusal: "border pixels that stay after the lease fail",
  },
  {
    leg: "lease-cursor",
    run: "lease-cursor",
    judge: leaseCursor,
    oracle: "unfiltered display pixels in the session's colour around the click, read outside the engine",
    refusal: "a click without a mark, or a mark that stays after the work, fails",
  },
  {
    leg: "input-guard",
    run: "input-guard",
    judge: guardRows,
    oracle: "keys and clicks another process's window received",
    refusal: "without a guard the same key arrives",
  },
  {
    leg: "cursor-glide",
    run: "cursor-glide",
    judge: all(cursorGlide, undisturbed("cursor-glide")),
    oracle: "unfiltered display frames beside the engine's own, and the sentinel",
    refusal: "hiding the overlay loses the mark and dropping the exclusion shows it",
  },
  {
    leg: "cursor-cadence",
    owed: "a hosted display delivers about 52 samples a second, too few to judge 60 Hz",
    sees: { run: "cursor-glide", judge: cadenceUnmeasured },
  },
]

const receiptSchema = z.object({
  scenario: z.string(),
  route: z.enum(["synthetic-user", "virtual-hid", "none"]),
  durationMs: z.number(),
  // A load nobody read is NaN, which live-set.ts counts as degraded.
  hostLoad: z.union([z.number(), z.nan()]),
  outcome: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("pass"), oracle: z.string(), refusalLeg: z.string() }),
    z.object({ kind: z.literal("fail"), detail: z.string() }),
    z.object({ kind: z.literal("blocked"), reason: z.string() }),
    z.object({ kind: z.literal("owed"), reason: z.string() }),
  ]),
})

function problemOf(leg: MacosLeg, rows: readonly ScenarioReceipt[]): string | undefined {
  const [row] = rows
  if (row === undefined || rows.length > 1) return `has ${rows.length} receipts, not one`
  const { outcome } = row
  switch (outcome.kind) {
    case "fail":
      return undefined
    case "blocked":
      return "was counted as blocked; a leg passes, fails or is owed"
    case "pass":
      return "owed" in leg ? "was counted as pass, and it is owed" : undefined
    case "owed":
      if (!("owed" in leg)) return "was counted as owed, and this runner carries it"
      return outcome.reason.trim() === "" ? "is owed without a reason" : undefined
  }
}

/** The receipt lines and the SET line of one image, or why its receipts cannot be counted. `cut` ended the run early. */
export function summarizeMacos(
  image: Image,
  rows: readonly unknown[],
  cores: number,
  cut?: RunName,
): { readonly lines: readonly string[]; readonly exitCode: number } {
  const refused: string[] = []
  const receipts: ScenarioReceipt[] = []
  for (const row of rows) {
    const parsed = receiptSchema.safeParse(row)
    if (parsed.success) receipts.push(parsed.data)
    else refused.push(`REFUSED ${image} malformed receipt: ${JSON.stringify(row)}`)
  }
  for (const leg of MACOS_LEGS) {
    const problem = problemOf(
      leg,
      receipts.filter((row) => row.scenario === leg.leg),
    )
    if (problem !== undefined) refused.push(`REFUSED ${image} ${leg.leg} ${problem}`)
  }
  for (const { scenario } of receipts)
    if (!MACOS_LEGS.some((leg) => leg.leg === scenario)) refused.push(`REFUSED ${image} ${scenario} is not a leg`)
  const lines = receipts.map((row) => receiptLine(row, cores))
  if (refused.length > 0) return { lines: [...lines, ...refused], exitCode: 1 }
  const { line, exitCode } = summarizeSet(image, receipts, cores)
  return { lines: [...lines, cut === undefined ? line : `${line} cut=${cut}`], exitCode }
}
