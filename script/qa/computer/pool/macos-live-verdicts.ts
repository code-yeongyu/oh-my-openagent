// What the transcript of one live macOS leg has to show. Every judge answers why the leg is unproven, or undefined.

import { z } from "zod"

import { catalogFor, cellId } from "../conformance/catalog.ts"
import { buildReport } from "../conformance/report.ts"
import { RUN_SCHEMA, runFileSchema } from "../conformance/vocabulary.ts"
import { APP_OPEN_LEGS } from "../probes/hosted-macos-app-open-rule.ts"
import { LEDGER_HEADER, parseLedger } from "../probes/hosted-macos-live-ledger.ts"

export type Judge = (transcript: string) => string | undefined

/** After the user's Escape or key the desktop is theirs again within this. */
const LEASE_OVER_MS = 500
/** The least share of a frame that has to carry the fixture's orange. */
const FIXTURE_COLOUR = 0.8
/** A border around the smallest hosted display is thousands of pixels; the cursor mark is about sixty. */
const BORDER_PIXELS = 500
const MARK_PIXELS = 20

const linesOf = (transcript: string): string[] => transcript.split(/\r?\n/)

function only(lines: readonly string[], what: string): { readonly line: string } | { readonly problem: string } {
  const [line, ...more] = lines
  return line === undefined || more.length > 0 ? { problem: `${lines.length} ${what}, not one` } : { line }
}

export function all(...judges: readonly Judge[]): Judge {
  return (transcript) => {
    for (const judge of judges) {
      const problem = judge(transcript)
      if (problem !== undefined) return problem
    }
    return undefined
  }
}

/** The disturbance sentinel recorded `scenario` once, and nothing happened to the user. */
export const undisturbed =
  (scenario: string): Judge =>
  (transcript) => {
    const found = only(
      linesOf(transcript).filter((line) => line.startsWith(`SENTINEL ${scenario} `)),
      `sentinel recordings of ${scenario}`,
    )
    if ("problem" in found) return found.problem
    return found.line.startsWith(`SENTINEL ${scenario} verdict=clean `) ? undefined : found.line
  }

/** The one `FACT <leg> <json>` line of `leg`. */
function fact<T>(leg: string, schema: z.ZodType<T>, problem: (value: T) => string | undefined): Judge {
  return (transcript) => {
    const head = `FACT ${leg} `
    const found = only(
      linesOf(transcript).filter((line) => line.startsWith(head)),
      `facts of ${leg}`,
    )
    if ("problem" in found) return found.problem
    let value: unknown
    try {
      value = JSON.parse(found.line.slice(head.length))
    } catch (error) {
      if (error instanceof SyntaxError) return `malformed fact: ${error.message}`
      throw error
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success) return `malformed fact: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`
    return problem(parsed.data)
  }
}

const frontsSchema = z.array(z.enum(["user", "target", "other"]))
const VISIT = "user,target,user"

export const offSpaceCapture = fact(
  "off-space-capture",
  z.object({ placement: z.string(), colour: z.number(), spaceBefore: z.string(), spaceAfter: z.string() }),
  ({ placement, colour, spaceBefore, spaceAfter }) => {
    if (placement !== "other") return `the fixture's placement was ${placement}, not other`
    if (colour < FIXTURE_COLOUR) return `fixture colour ${colour} is below ${FIXTURE_COLOUR}`
    return spaceBefore === spaceAfter ? undefined : `the current Space went from ${spaceBefore} to ${spaceAfter}`
  },
)

export const displayFrame = fact(
  "capture-helper",
  z.object({ width: z.number(), height: z.number() }),
  ({ width, height }) => (width > 0 && height > 0 ? undefined : `the display frame is ${width}x${height}`),
)

export const oneClick = fact("background-click", z.object({ toggles: z.number() }), ({ toggles }) => counted(toggles))

const counted = (toggles: number): string | undefined =>
  toggles === 1 ? undefined : `the fixture counted ${toggles} clicks, not one`

const answered = (what: string, expected: string | null, got: string | null): string | undefined =>
  got === expected ? undefined : `${what} the click was answered ${got ?? "as sent"}, not ${expected ?? "as sent"}`

/** Only the click between the user's yes and their no arrived. */
export const consentDecides = fact(
  "shipped-engine-input",
  z.object({
    without: z.string().nullable(),
    given: z.string().nullable(),
    withdrawn: z.string().nullable(),
    toggles: z.number(),
  }),
  ({ without, given, withdrawn, toggles }) =>
    answered("without a consent file", "StopPathUnavailable", without) ??
    answered("with consent", null, given) ??
    answered("after the withdrawal", "ControlRequired", withdrawn) ??
    counted(toggles),
)

/** The engine pressed the checkbox itself, once. */
export const enginePress = fact(
  "engine-press",
  z.object({ refused: z.string().nullable(), toggles: z.number() }),
  ({ refused, toggles }) => (refused === null ? counted(toggles) : `the press was refused: ${refused}`),
)

/** The engine refused with `code`, and the fixture received nothing. */
export const refusedWith = (leg: string, code: string): Judge =>
  fact(leg, z.object({ refused: z.string().nullable(), toggles: z.number() }), ({ refused, toggles }) => {
    if (refused !== code)
      return `expected the refusal ${code}, got ${refused ?? "a delivery: this runner carries the leg"}`
    return toggles === 0 ? undefined : `refused, and the fixture still counted ${toggles} clicks`
  })

export const leaseEnds = (leg: string): Judge =>
  fact(leg, z.object({ ms: z.number(), fronts: frontsSchema, received: z.boolean() }), ({ ms, fronts, received }) => {
    if (received) return "the key that ended the lease reached the fixture"
    if (fronts.join() !== VISIT) return `the front went ${fronts.join()}, not ${VISIT}`
    return ms >= 0 && ms <= LEASE_OVER_MS ? undefined : `the user was back after ${ms} ms, not within ${LEASE_OVER_MS}`
  })

export const leaseBorder = fact(
  "lease-border",
  z.object({ before: z.number(), during: z.number(), after: z.number(), fronts: frontsSchema }),
  ({ before, during, after, fronts }) => {
    if (during - before < BORDER_PIXELS) return `the lease added ${during - before} border pixels`
    if (after - before >= BORDER_PIXELS) return `${after - before} border pixels stayed after the lease`
    return fronts.join() === "user" ? undefined : `the front went ${fronts.join()}`
  },
)

/** The cursor's mark stood where the agent clicked, and went with the end of the work. */
export const leaseCursor = fact(
  "lease-cursor",
  z.object({ before: z.number(), during: z.number(), after: z.number() }),
  ({ before, during, after }) => {
    if (during - before < MARK_PIXELS) return `the click added ${during - before} cursor pixels around it`
    return after - before < MARK_PIXELS ? undefined : `${after - before} cursor pixels stayed after the work`
  },
)

const LEASED_CELL = "macos/aqua/native/click/px/foreground"

/** One leased conformance cell with its lease evidence, and a front that left once and came back once. */
export const leasedCell: Judge = all(
  (transcript) => {
    let results: unknown[]
    try {
      results = linesOf(transcript)
        .filter((line) => line.startsWith("CELL "))
        .map((line) => JSON.parse(line.slice("CELL ".length)))
    } catch (error) {
      if (error instanceof SyntaxError) return `malformed CELL row: ${error.message}`
      throw error
    }
    const run = runFileSchema.safeParse({ schema: RUN_SCHEMA, driver: "engine", os: "macos", session: "aqua", results })
    if (!run.success) return `malformed CELL row: ${run.error.issues[0]?.message ?? "schema mismatch"}`
    const cells = catalogFor("macos", "aqua").filter((cell) => cellId(cell) === LEASED_CELL)
    const { problems } = buildReport(cells, run.data.results)
    return problems.length === 0 ? undefined : problems.join("; ")
  },
  fact("lease-return", z.object({ fronts: frontsSchema }), ({ fronts }) =>
    fronts.join() === VISIT ? undefined : `the front went ${fronts.join()}, not ${VISIT}`,
  ),
)

const GUARD_ROWS = [
  "unguarded-control",
  "lease-yields-to-key",
  "lease-yield-escape",
  "lease-hold-escape",
  "guard-yields-to-click",
  "guard-holds-then-disarms",
  "busy-session-yield-escape",
  "busy-session-hold-escape",
  "guard-process-killed",
  "guard-process-stopped",
  "guard-thread-frozen",
  "unguarded-again",
]

/** Every row of examples/input_guard_live passed, and each lease it timed was over within the bound. */
export const guardRows: Judge = (transcript) => {
  const rows = linesOf(transcript).flatMap((line) => {
    const [mark, name = "", , verdict = "", facts = ""] = line.split("\t")
    return mark === "ROW" ? [{ name, verdict, facts }] : []
  })
  const names = rows.map((row) => row.name).join()
  if (names !== GUARD_ROWS.join()) return `the guard's rows are ${names || "missing"}`
  for (const { name, verdict, facts } of rows) {
    if (verdict !== "PASS") return `${name}: ${verdict} ${facts}`
    const ended = /\bended_ms=(\S+)/.exec(facts)?.[1]
    if (name.startsWith("lease-") && !(Number(ended) <= LEASE_OVER_MS)) return `${name}: ended_ms=${ended ?? "missing"}`
  }
  return undefined
}

/** Every named act of a driver that judges itself printed one LEG line, and it passed. */
const passed =
  (acts: readonly string[]): Judge =>
  (transcript) => {
    for (const act of acts) {
      const found = only(
        linesOf(transcript).filter((line) => line.startsWith(`LEG ${act} `)),
        `results of ${act}`,
      )
      if ("problem" in found) return found.problem
      if (!found.line.startsWith(`LEG ${act} PASS `)) return found.line
    }
    return undefined
  }

const PRESSES = ["ax-press-off-space-no-token", "ax-press-off-space"]

/** Both acts of probes/hosted-macos-ax-press.ts: the press arrives, and without the token step it cannot. */
export const offSpacePress: Judge = all(...PRESSES.flatMap((act) => [passed([act]), undisturbed(act)]))

/** Every act of probes/hosted-macos-app-open.ts, its activating control included. */
export const backgroundOpen: Judge = passed(APP_OPEN_LEGS)

const GLIDE_ROWS = ["panel-properties", "glide-frames", "glide-cadence", "glide-stills"] as const
type GlideRow = (typeof GLIDE_ROWS)[number]

function glide(transcript: string, problem: (verdict: (row: GlideRow) => string) => string | undefined) {
  const lines = linesOf(transcript)
  const at = lines.indexOf(LEDGER_HEADER)
  if (at < 0) return "the glide printed no ledger"
  let rows: ReturnType<typeof parseLedger<GlideRow>>
  try {
    rows = parseLedger(lines.slice(at, at + 1 + GLIDE_ROWS.length).join("\n"), GLIDE_ROWS)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return problem((name) => rows.find((row) => row.question === name)?.verdict ?? "missing")
}

export const cursorGlide: Judge = (transcript) =>
  glide(transcript, (verdict) => {
    const open = GLIDE_ROWS.filter((row) => row !== "glide-cadence" && verdict(row) !== "CONFIRMS")
    return open.length === 0 ? undefined : open.map((row) => `${row} reads ${verdict(row)}`).join("; ")
  })

export const cadenceUnmeasured: Judge = (transcript) =>
  glide(transcript, (verdict) =>
    verdict("glide-cadence") === "UNMEASURED" ? undefined : `glide-cadence reads ${verdict("glide-cadence")}`,
  )

/** The sentinel's own self-test: every detector fired on its plant, none on the null run, and both controls were seen. */
export const selfTest: Judge = (transcript) => {
  const lines = linesOf(transcript)
  const missing = [
    "SENTINEL_SELFTEST signals=8 detected=8 null_false_positives=0",
    "SENTINEL_NEGATIVE_CONTROL pointer_warp_50px=detected",
    `SENTINEL_OFF_SPACE control=${process.env.QA_SCREEN_LOCKS ? "missing" : "detected"}`,
  ].filter((line) => !lines.includes(line))
  return missing.length === 0 ? undefined : `the self-test did not print: ${missing.join("; ")}`
}
