import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { PORT_EFFECTS } from "../../packages/omo-senpi/src/components/omo-sdk/contract/ports"
import { liveInput } from "./bytes-fixtures"
import { loadScenarioTable } from "./scenario-table"
import type { CallbackCall, ConformanceContext, EffectEvidence, SetupCall } from "./conformance"
import { type CallbackEntry, isSubsetOf, type ObservedCall, type TableScenario } from "./expectation"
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
// caller's signal after `after_ms` on the fakes' virtual clock, never wall time.

export type ScenarioSetup = {
  readonly root: unknown
  readonly calls: () => readonly ObservedCall[]
  /** The fakes' virtual clock: runs `fire` once `ms` of virtual time has passed. Needed only by an aborting scenario. */
  readonly after?: (ms: number, fire: () => void) => void
  /** Tells the fakes' clock the call now waits on something that never answers, so what is due fires. */
  readonly blocked?: () => void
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
async function settle(given: unknown): Promise<Settled> {
  // The scenario fakes' call scope answers every call as a promise, a stream call's included (fakes/setup.ts).
  const answer: unknown = isStream(given) ? given : await given
  if (!isStream(answer)) return { answer }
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

// A "$callback" input the scenario lists under callbacks becomes a function that answers its entries in order: a call
// consumes the first remaining entry its argument matches, and records which (or none) and how far the trace had got.
function withCallbacks(
  input: Readonly<Record<string, unknown>>,
  callbacks: Readonly<Record<string, readonly CallbackEntry[]>> | undefined,
  record: CallbackCall[],
  observed: () => number,
  blocked: (() => void) | undefined,
): Readonly<Record<string, unknown>> {
  if (callbacks === undefined) return input
  const built = { ...input }
  for (const [name, entries] of Object.entries(callbacks)) {
    const used = new Set<number>()
    built[name] = (argument: unknown) => {
      const entry = entries.findIndex((candidate, index) => !used.has(index) && isSubsetOf(candidate.when, argument))
      record.push({ name, argument, entry, observedBefore: observed() })
      if (entry < 0) return undefined
      used.add(entry)
      if (entries[entry]?.pending !== true) return entries[entry]?.answer
      blocked?.()
      return new Promise(() => {})
    }
  }
  return built
}

// Each `$answer:<n>` becomes the value the n-th before-call answered; one whose before-call failed is named instead.
function withAnswers(
  input: Readonly<Record<string, unknown>>,
  answers: readonly unknown[],
  failed: string[],
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(input).map(([field, value]) => {
      const n = typeof value === "string" ? /^\$answer:([1-9][0-9]*)$/.exec(value)?.[1] : undefined
      if (n === undefined) return [field, value]
      const answer = answers[Number(n) - 1]
      if (field_(answer, "kind") !== "ok") failed.push(String(value))
      return [field, field_(answer, "value")]
    }),
  )
}
const field_ = (value: unknown, key: string): unknown => Reflect.get(Object(value), key)

type Call = {
  readonly input: Readonly<Record<string, unknown>>
  readonly refusal_from?: "root" | "value"
  readonly kind: "effect" | "refusal"
}

async function invoke(
  member: unknown,
  call: Call,
  signal: AbortSignal,
  live: ScenarioSetup["live"] = undefined,
  wait: TableScenario["wait"] = undefined,
): Promise<{
  readonly code?: string
  readonly codeSource?: "root" | "value"
  readonly answered?: unknown
  readonly threw?: string
}> {
  try {
    const settled = await settle(
      Reflect.apply(member as (input: unknown, options: unknown) => unknown, undefined, [
        liveInput(call.input, live),
        { signal, ...wait },
      ]),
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
const SETUP_FIELDS = ["before", "callbacks", "wait"] as const
export const fixtureSetup = (scenario: TableScenario): { readonly setup?: Readonly<Record<string, unknown>> } => {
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
  const { root, calls, after, sandbox, blocked, live } = setup()
  const invoked: string[] = []
  const memberOf = (): unknown => {
    let member: unknown = forwarding(root, [], invoked)
    for (const key of (row?.sdk ?? "").split(".")) member = Reflect.get(Object(member), key)
    return member
  }
  const controller = new AbortController()
  if (scenario.abort !== undefined) after?.(scenario.abort.after_ms, () => controller.abort())
  const setupCalls: SetupCall[] = []
  const priorAnswers: unknown[] = []
  for (const call of scenario.before ?? []) {
    const seen = calls().length
    let member: unknown = forwarding(root, [], [])
    for (const key of (rows.find((candidate) => candidate.id === call.row)?.sdk ?? "").split("."))
      member = Reflect.get(Object(member), key)
    const result = await invoke(member, { input: call.input, kind: "effect" }, controller.signal)
    priorAnswers.push(result.answered)
    setupCalls.push({
      row: call.row,
      input: call.input,
      observed: calls().slice(seen),
      ...(result.answered === undefined ? {} : { answered: result.answered }),
      allowEffects: call.allow_effects === true,
    })
  }
  const sequence = [scenario, ...(scenario.then ?? [])]
  const records: EffectEvidence[] = []
  for (const [index, step] of sequence.entries()) {
    const seen = calls().length
    const before = invoked.length
    const callbackCalls: CallbackCall[] = []
    const callbacks = index === 0 ? scenario.callbacks : undefined
    const failedMarkers: string[] = []
    const input = withCallbacks(
      withAnswers(step.input, priorAnswers, failedMarkers),
      callbacks,
      callbackCalls,
      () => calls().length - seen,
      blocked,
    )
    const result = await invoke(
      memberOf(),
      { ...step, input },
      controller.signal,
      live,
      index === 0 ? scenario.wait : undefined,
    )
    records.push({
      scenario: index === 0 ? scenario.id : `${scenario.id}#step${index + 1}`,
      row: scenario.row,
      kind: step.kind,
      member: invoked.slice(before).join(","),
      input: step.input,
      given: scenario.given ?? [],
      ...fixtureSetup(scenario),
      expect: step.expect,
      observed: calls().slice(seen),
      ...(scenario.target === undefined ? {} : { target: scenario.target }),
      ...(step.refusal === undefined ? {} : { refusal: step.refusal }),
      ...(step.refusal_from === undefined ? {} : { refusalFrom: step.refusal_from }),
      ...(step.answer === undefined ? {} : { answer: step.answer }),
      ...(step.refusal_details === undefined ? {} : { refusalDetails: step.refusal_details }),
      ...(callbacks === undefined ? {} : { callbacks, callbackCalls }),
      ...(index === 0 && setupCalls.length > 0 ? { beforeCalls: setupCalls } : {}),
      ...(failedMarkers.length > 0 ? { failedMarkers } : {}),
      ...result,
    })
  }
  return { records, answers: records.map((record) => answerText(record.answered, sandbox)) }
}
