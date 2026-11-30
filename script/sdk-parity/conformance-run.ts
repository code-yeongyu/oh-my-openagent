import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { PORT_EFFECTS } from "../../packages/omo-senpi/src/components/omo-sdk/contract/ports"
import { liveInput } from "./bytes-fixtures"
import { loadScenarioTable } from "./scenario-table"
import type { ConformanceContext, EffectEvidence } from "./conformance"
import type { CallOptions, ObservedCall, ScenarioStep, TableScenario } from "./expectation"
import { normalizer } from "./normalize"
import type { Row } from "./schema"

// The effect-scenario runner of design 7.3. Each table scenario gets a root over fake ports (its setup), the runner calls
// the row's SDK member through a forwarding proxy that records the member actually invoked, and the fakes report every
// port call they observed. Each slice keeps its drivers in its own module under runs/ (one per namespace), which the
// collector below reads, so no two slices edit one list.
//
// The stream contract (review 6061874518 M3, design 4.4): a member that answers an AsyncIterable is consumed to its one
// terminal event, `{ kind: "end", outcome | failure | cancelled }`; the run's answer is that event's outcome, a failure is
// read as a root refusal, and a stream that ends with no terminal event is a failed run. A scenario's `abort` fires the
// caller's signal after `after_ms` on the fakes' virtual clock, never wall time. A call's second argument is its stated
// `options` with that signal; a call that states neither is made with its input alone.

export type ScenarioSetup = {
  readonly root: unknown
  /** A root for another principal over the same fakes, for a `then` step that names its own principal. */
  readonly rootAs?: (principal: Readonly<Record<string, unknown>>) => unknown
  readonly calls: () => readonly ObservedCall[]
  /** The fakes' virtual clock: runs `fire` once `ms` of virtual time has passed (at once for 0). Needed only by an
   * aborting scenario. */
  readonly after?: (ms: number, fire: () => void) => void
  /** The fixture's own directory, fresh per setup: replaced by a fixed name when two runs' answers are compared. */
  readonly sandbox?: string
  /** The fakes a table marker in the input stands for (`"$target"`), so the call reaches the scenario's own fakes. */
  readonly live?: { readonly target?: unknown }
}

export type ScenarioRun = { readonly scenario: TableScenario; readonly setup: () => ScenarioSetup }

const RUNS_DIR = join(import.meta.dir, "runs")

/** Every run of every module under `dir` (each exports `runs`); a scenario id that two modules run is refused. */
export async function loadScenarioRuns(dir: string = RUNS_DIR): Promise<ScenarioRun[]> {
  if (!existsSync(dir)) return []
  const modules = readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .toSorted()
  const owner = new Map<string, string>()
  const runs: ScenarioRun[] = []
  for (const name of modules) {
    const loaded = (await import(join(dir, name))) as { readonly runs?: readonly ScenarioRun[] }
    for (const run of loaded.runs ?? []) {
      const first = owner.get(run.scenario.id)
      if (first !== undefined)
        throw new Error(`scenario ${run.scenario.id} is run by both runs/${first} and runs/${name}`)
      owner.set(run.scenario.id, name)
      runs.push(run)
    }
  }
  return runs
}

// P0 has no run and no port list of its own: slice P1a's PORT_EFFECTS replaces this, and until then any observed call is
// on an unclassified port and fails (conformance.ts), so an empty table can never pass a run silently.
/**
 * Slice P1a's classification of every port operation (an effect or a read), which the gate and the base probe judge by,
 * and the table's inert inputs (a signal, for one), which no pair of scenarios can vary.
 */
export const PORT_CONTEXT: ConformanceContext = {
  effects: PORT_EFFECTS,
  inert: new Set(loadScenarioTable().flatMap((file) => Object.keys(file.inert))),
}

function forwarding(target: unknown, path: readonly string[], invoked: string[]): unknown {
  return new Proxy(() => undefined, {
    get: (_shell, key) =>
      typeof key === "string" ? forwarding(Reflect.get(Object(target), key), [...path, key], invoked) : undefined,
    apply: (_shell, _self, args: unknown[]) => {
      invoked.push(path.join("."))
      return typeof target === "function" ? Reflect.apply(target, undefined, args) : undefined
    },
  })
}

const field = (value: unknown, key: string): unknown => Reflect.get(Object(value), key)
const isStream = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value

type Settled = { readonly answer: unknown } | { readonly broken: string }

// Design 4.4: a stream ends with exactly one terminal event, the last one, carrying exactly one of outcome, failure or
// cancelled. Anything else (no end, an event after the end, two ends, an end with none or several of them) is broken.
async function settle(answer: unknown): Promise<Settled> {
  if (!isStream(answer)) return { answer: await answer }
  const events: unknown[] = []
  for await (const event of answer) events.push(event)
  const ends = events.filter((event) => field(event, "kind") === "end")
  if (ends.length === 0) return { broken: "the stream ended with no terminal event" }
  if (ends.length > 1) return { broken: `the stream sent ${ends.length} terminal events` }
  const [end] = ends
  if (events.at(-1) !== end) return { broken: "the stream sent an event after its terminal event" }
  const parts = (["outcome", "failure", "cancelled"] as const).filter((key) => field(end, key) !== undefined)
  if (parts.length !== 1)
    return {
      broken: `the terminal event carries ${parts.length === 0 ? "none" : parts.join(" and ")} of outcome, failure, cancelled`,
    }
  if (parts[0] === "cancelled")
    return field(end, "cancelled") === true
      ? { answer: { kind: "error", error: { code: "cancelled" } } }
      : { broken: "cancelled must be true" }
  if (parts[0] === "failure") return { answer: { kind: "error", error: field(end, "failure") } }
  return { answer: { kind: "ok", value: field(end, "outcome") } }
}

// A refusal is read from the root failure, or (for a call whose value is the engine's own reply) the value's error field.
function refusalOf(answer: unknown): { readonly code?: string; readonly source?: "root" | "value" } {
  if (field(answer, "kind") === "error") {
    const code = field(field(answer, "error"), "code")
    return { code: typeof code === "string" ? code : "error", source: "root" }
  }
  const error = field(field(answer, "value"), "error")
  const code = typeof error === "string" ? error : field(error, "code")
  return typeof code === "string" ? { code, source: "value" } : {}
}

type Call = {
  readonly input: Readonly<Record<string, unknown>>
  readonly refusal_from?: "root" | "value"
  readonly kind: "effect" | "refusal"
  readonly options?: CallOptions
}

async function invoke(
  member: unknown,
  call: Call,
  signal: AbortSignal | undefined,
  live: ScenarioSetup["live"],
): Promise<{
  readonly code?: string
  readonly codeSource?: "root" | "value"
  readonly answered?: unknown
  readonly threw?: string
}> {
  try {
    // The call's second argument: its stated options, and the signal when the scenario aborts; a call with neither gets
    // its input alone.
    const options =
      call.options === undefined && signal === undefined
        ? []
        : [{ ...call.options, ...(signal === undefined ? {} : { signal }) }]
    const settled = await settle(
      Reflect.apply(member as (...args: unknown[]) => unknown, undefined, [liveInput(call.input, live), ...options]),
    )
    if ("broken" in settled) return { threw: settled.broken }
    const { code, source } = refusalOf(settled.answer)
    const isRefusal = field(settled.answer, "kind") === "error" || call.refusal_from === "value"
    return {
      answered: settled.answer,
      ...(code !== undefined && isRefusal ? { code, codeSource: source } : {}),
    }
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) }
  }
}

// Every call of a scenario runs on the same fixture, in order: the first, then each `then` step on the state the one
// before it left. Each call's evidence carries only the port calls observed during that call.
export async function runEffectScenarios(
  rows: readonly Row[],
  runs: readonly ScenarioRun[],
): Promise<EffectEvidence[]> {
  const evidence: EffectEvidence[] = []
  for (const run of runs) {
    const { records, answers } = await runOnce(rows, run)
    // An answer proves an effect only if it is stable (design lane ruling): a scenario that states an answer runs a
    // second time on a fresh fixture, and a step whose answer differs after the goldens' normalisation is marked.
    if (records.some((record) => record.answer !== undefined)) {
      const again = await runOnce(rows, run)
      records.forEach((record, index) => {
        if (record.answer !== undefined && answers[index] !== again.answers[index])
          records[index] = { ...record, unstableAnswer: true }
      })
    }
    const [first, ...steps] = records
    if (first !== undefined) evidence.push(steps.length === 0 ? first : { ...first, steps })
  }
  return evidence
}

// The scenario's other fixture forms (calls run before it, a scripted callback): part of where it starts, so two records
// that differ in them never pair as proof of an input's effect.
const SETUP_FIELDS = ["before", "callbacks"] as const
const fixtureSetup = (scenario: TableScenario): { readonly setup?: Readonly<Record<string, unknown>> } => {
  const setup = Object.fromEntries(
    SETUP_FIELDS.flatMap((field) => {
      const value: unknown = Reflect.get(scenario, field)
      return value === undefined ? [] : [[field, value]]
    }),
  )
  return Object.keys(setup).length === 0 ? {} : { setup }
}

// The fixture's own directory under a fixed name, in every string of the answer and in either separator form, before the
// answer is serialised: a match against the serialised text misses a Windows path, whose backslashes JSON escapes (#15584).
const redacted = (value: unknown, forms: readonly string[]): unknown => {
  if (typeof value === "string") return forms.reduce((text, form) => text.split(form).join("<sandbox>"), value)
  if (Array.isArray(value)) return value.map((item) => redacted(item, forms))
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redacted(item, forms)]))
  return value
}

// Each record's answer as the goldens normalise it: the fixture's own directory under a fixed name.
const answerText = (answered: unknown, sandbox: string | undefined): string => {
  const forms =
    sandbox === undefined ? [] : [...new Set([sandbox, sandbox.replaceAll("\\", "/"), sandbox.replaceAll("/", "\\")])]
  return normalizer([])(JSON.stringify(redacted(answered ?? null, forms)))
}

async function runOnce(
  rows: readonly Row[],
  { scenario, setup }: ScenarioRun,
): Promise<{ readonly records: EffectEvidence[]; readonly answers: readonly string[] }> {
  const row = rows.find((candidate) => candidate.id === scenario.row)
  const { root, rootAs, calls, after, sandbox, live } = setup()
  const invoked: string[] = []
  const memberOf = (on: unknown): unknown => {
    let member: unknown = forwarding(on, [], invoked)
    for (const key of (row?.sdk ?? "").split(".")) member = Reflect.get(Object(member), key)
    return member
  }
  const controller = scenario.abort === undefined ? undefined : new AbortController()
  if (scenario.abort !== undefined) after?.(scenario.abort.after_ms, () => controller?.abort())
  const sequence = [scenario, ...(scenario.then ?? [])]
  const records: EffectEvidence[] = []
  for (const [index, step] of sequence.entries()) {
    const seen = calls().length
    const before = invoked.length
    const principal = index === 0 ? undefined : (step as ScenarioStep).principal
    // A step's own principal is run on its own root, never quietly on the scenario's.
    const result =
      principal !== undefined && rootAs === undefined
        ? { threw: "the setup builds no root for a step's own principal" }
        : await invoke(memberOf(principal === undefined ? root : rootAs?.(principal)), step, controller?.signal, live)
    records.push({
      scenario: index === 0 ? scenario.id : `${scenario.id}#step${index + 1}`,
      row: scenario.row,
      kind: step.kind,
      member: invoked.slice(before).join(","),
      input: step.input,
      ...(principal === undefined ? {} : { principal }),
      given: scenario.given ?? [],
      ...fixtureSetup(scenario),
      expect: step.expect,
      observed: calls().slice(seen),
      ...(scenario.target === undefined ? {} : { target: scenario.target }),
      ...(step.refusal === undefined ? {} : { refusal: step.refusal }),
      ...(step.refusal_from === undefined ? {} : { refusalFrom: step.refusal_from }),
      ...(step.answer === undefined ? {} : { answer: step.answer }),
      ...result,
    })
  }
  return { records, answers: records.map((record) => answerText(record.answered, sandbox)) }
}
