import { readFileSync } from "node:fs"
import { join } from "node:path"

import { REPO_ROOT } from "./registry"
import type { Outcome } from "./scenario-run"
import type { Scenario } from "./scenarios"

// Design 7.4 (presentation attribution): a CLI scenario that declares its usage block (`usage` in scenarios.ts) may
// answer differently on the merge base and the head without its SDK call only when the difference is the usage text of
// an existing verb and nothing else: the exit code is equal, each stream is equal or carries the block on both sides,
// every line outside the block is equal, the block lists the same verbs in the same layout, every changed block line is
// named, before and after, by a row of presentation.json that names the verb and the reason, and the pull request's
// goldens for the scenario carry the new outcome. Anything else stays a capability change and fails the gate.

export type PresentationRow = {
  readonly verb: string
  readonly scenarios: readonly string[]
  readonly changes: readonly { readonly before: string; readonly after: string }[]
  readonly reason: string
}

const PRESENTATION_PATH = "script/sdk-parity/presentation.json"

export const parsePresentation = (text: string): readonly PresentationRow[] =>
  (JSON.parse(text) as { readonly rows: readonly PresentationRow[] }).rows

export const loadPresentation = (root: string = REPO_ROOT): readonly PresentationRow[] =>
  parsePresentation(readFileSync(join(root, PRESENTATION_PATH), "utf8"))

export type Goldens = {
  readonly base: Readonly<Record<string, Outcome>> | undefined
  readonly head: Readonly<Record<string, Outcome>>
}

const STREAMS = ["stdout", "stderr"] as const
const indentOf = (line: string): number => line.length - line.trimStart().length

type Block = {
  readonly header: number
  readonly start: number
  readonly end: number
  readonly verbs: readonly string[]
}

// The block is the lines after the `usage: omo <command>` header (and any blank lines right below it) that start with
// white space. A line at the first
// line's indent opens a verb's entry (its first word); a deeper line continues the entry above it.
function usageBlock(lines: readonly string[], command: string): Block | undefined {
  const header = `usage: omo ${command}`
  const at = lines.findIndex((line) => line === header || line.startsWith(`${header} `))
  if (at < 0) return undefined
  let start = at + 1
  while (lines[start] === "") start += 1
  let end = start
  while (end < lines.length && /^\s+\S/.test(lines[end] ?? "")) end += 1
  const body = lines.slice(start, end)
  const entryIndent = indentOf(body[0] ?? "")
  let verb = ""
  const verbs = body.map((line) => {
    if (indentOf(line) === entryIndent) {
      verb = line.trim().split(/\s+/)[0] ?? ""
      return `entry ${verb}`
    }
    return `more ${verb}`
  })
  return { header: at, start, end, verbs }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

type Entry = { readonly verb: string; readonly lines: readonly string[] }

function entriesOf(lines: readonly string[], block: Block): Entry[] {
  const entries: { verb: string; lines: string[] }[] = []
  for (const [index, mark] of block.verbs.entries()) {
    const line = lines[block.start + index] ?? ""
    if (mark.startsWith("entry ")) entries.push({ verb: mark.slice("entry ".length), lines: [line] })
    else entries.at(-1)?.lines.push(line)
  }
  return entries
}

/**
 * The `<command> <verb>` usage entries a native route introduces: the route itself, and for a route under a verb of its
 * own (`remote topic send`) that two-word parent too, since a usage block names an entry by its first word (#16192).
 */
export function routeVerbs(route: readonly string[]): string[] {
  return route.length > 2 ? [route.join(" "), route.slice(0, 2).join(" ")] : [route.join(" ")]
}

// The verbs the head's block inserts among the merge base's, which keep their order; undefined when a verb of the merge
// base is missing, moved or renamed.
function insertedVerbs(before: readonly Entry[], after: readonly Entry[]): string[] | undefined {
  const inserted: string[] = []
  let next = 0
  for (const entry of after) {
    if (next < before.length && before[next]?.verb === entry.verb) next += 1
    else inserted.push(entry.verb)
  }
  return next === before.length ? inserted : undefined
}

// The header `usage: omo <command> <a|b|...> ...` with the given verbs taken out of its alternatives.
function headerWithout(header: string, verbs: readonly string[]): string {
  const match = /^(usage: omo \S+ <)([^>]*)(>.*)$/.exec(header)
  if (match === null) return header
  const [, open = "", alternatives = "", rest = ""] = match
  return `${open}${alternatives
    .split("|")
    .filter((verb) => !verbs.includes(verb))
    .join("|")}${rest}`
}

// A row owns the scenarios it names: each must exist and declare a usage block, and one verb of one scenario is named by
// at most one row, so which row cleared a line is never ambiguous. Rows for different verbs of one scenario coexist.
export function presentationRowProblems(rows: readonly PresentationRow[], scenarios: readonly Scenario[]): string[] {
  const problems: string[] = []
  const claimed = new Set<string>()
  for (const row of rows) {
    if (row.changes.length === 0) problems.push(`${PRESENTATION_PATH}: the row for ${row.verb} names no changed line`)
    for (const id of row.scenarios) {
      const scenario = scenarios.find((candidate) => candidate.id === id)
      if (scenario === undefined)
        problems.push(`${PRESENTATION_PATH}: the row for ${row.verb} names scenario ${id}, which does not exist`)
      else if (!("usage" in scenario) || scenario.usage === undefined)
        problems.push(
          `${PRESENTATION_PATH}: the row for ${row.verb} names scenario ${id}, which declares no usage block`,
        )
      const key = `${id} ${row.verb}`
      if (claimed.has(key)) problems.push(`${PRESENTATION_PATH}: scenario ${id} has two rows for ${row.verb}`)
      claimed.add(key)
    }
  }
  return problems
}

export function presentationProblems(
  scenario: Scenario,
  before: Outcome,
  after: Outcome,
  rows: readonly PresentationRow[],
  goldens: Goldens,
  matched: Set<string> = new Set(),
  // `<command> <verb>` of each row this pull request resolves (gate.ts): its usage entry may be added to the block.
  newVerbs: ReadonlySet<string> = new Set(),
): string[] {
  if (
    scenario.surface === "tool" ||
    scenario.surface === "loop-parse" ||
    scenario.surface === "sdk" ||
    scenario.usage === undefined
  )
    return ["the scenario declares no usage block"]
  const command = scenario.usage
  const keys = (outcome: Outcome) => Object.keys(outcome).toSorted().join(",")
  if (keys(before) !== "exit,stderr,stdout" || keys(after) !== "exit,stderr,stdout")
    return ["the outcome is not an exit code with its two streams"]
  const typed = (outcome: Outcome) =>
    typeof outcome["exit"] === "number" && STREAMS.every((stream) => typeof outcome[stream] === "string")
  if (!typed(before) || !typed(after)) return ["the outcome's fields are not a numeric exit code and two text streams"]
  if (before["exit"] !== after["exit"]) return [`the exit code changed (${before["exit"]} -> ${after["exit"]})`]
  const named = rows.filter((row) => row.scenarios.includes(scenario.id))
  const unnamed = [`no row of ${PRESENTATION_PATH} names scenario ${scenario.id}`]
  const problems: string[] = []
  for (const row of named) {
    if (row.reason.trim() === "") problems.push(`the row for ${row.verb} gives no reason`)
    if (!row.verb.startsWith(`${command} `)) problems.push(`the row names ${row.verb}, not a verb of omo ${command}`)
  }
  for (const stream of STREAMS) {
    const [a, b] = [`${before[stream]}`, `${after[stream]}`]
    if (a === b) continue
    const [linesA, linesB] = [a.split("\n"), b.split("\n")]
    const [blockA, blockB] = [usageBlock(linesA, command), usageBlock(linesB, command)]
    if (blockA === undefined || blockB === undefined) {
      problems.push(`${stream} changed and does not carry the usage block of omo ${command} on both sides`)
      continue
    }
    const [entriesA, entriesB] = [entriesOf(linesA, blockA), entriesOf(linesB, blockB)]
    const inserted = insertedVerbs(entriesA, entriesB)
    if (inserted === undefined) {
      problems.push(`${stream}: the usage block of omo ${command} changed its verbs or their layout`)
      continue
    }
    const foreign = inserted.filter((verb) => !newVerbs.has(`${command} ${verb}`))
    if (foreign.length > 0) {
      problems.push(
        `${stream}: the usage block of omo ${command} changed its verbs or their layout: it adds ${foreign.map((verb) => `${command} ${verb}`).join(", ")}, which no row resolved in this pull request names as its route`,
      )
      continue
    }
    for (const verb of inserted) matched.add(`${command} ${verb}`)
    const [headerA = "", headerB = ""] = [linesA[blockA.header], linesB[blockB.header]]
    if (
      !same(linesA.slice(0, blockA.header), linesB.slice(0, blockB.header)) ||
      headerA !== headerWithout(headerB, inserted) ||
      !same(linesA.slice(blockA.header + 1, blockA.start), linesB.slice(blockB.header + 1, blockB.start)) ||
      !same(linesA.slice(blockA.end), linesB.slice(blockB.end))
    )
      problems.push(`${stream}: a line outside the usage block of omo ${command} changed`)
    const kept = entriesB.filter((entry) => !inserted.includes(entry.verb))
    for (const [index, entryA] of entriesA.entries()) {
      const entryB = kept[index]
      if (entryB === undefined || entryA.lines.length !== entryB.lines.length) {
        problems.push(`${stream}: the usage block of omo ${command} changed its verbs or their layout`)
        break
      }
      for (const [line, lineA] of entryA.lines.entries()) {
        const lineB = entryB.lines[line] ?? ""
        if (lineA === lineB) continue
        if (named.length === 0) return unnamed
        const name = `${command} ${entryA.verb}`
        const covering = named.filter(
          (row) =>
            row.verb === name &&
            row.changes.some((change) => change.before === lineA.trimEnd() && change.after === lineB.trimEnd()),
        )
        for (const row of covering) matched.add(row.verb)
        if (covering.length === 0)
          problems.push(
            `${stream}: usage line ${JSON.stringify(lineB.trimEnd())} of ${name} changed with no row naming that verb and this before/after`,
          )
      }
    }
  }
  if (named.length === 0 && matched.size === 0) return unnamed
  if (!same(goldens.head[scenario.id], after) || same(goldens.base?.[scenario.id], goldens.head[scenario.id]))
    problems.push(`goldens.json does not carry the head's new outcome for ${scenario.id} in this pull request`)
  return problems
}
