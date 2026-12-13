#!/usr/bin/env node
// engineering-profile.mjs - the deterministic half of the ulw-plan-engineering skill.
//
// Zero external dependencies (node:fs/path/url built-ins only) so it runs byte-identically
// under `node` and `bun` on every platform the omo harnesses ship to, like the ulw-plan
// scaffold beside it. Read-only except for stdout: it never writes a file.
//
//   node engineering-profile.mjs resolve --args "<typed text>" [--work-type T --complexity C --risk R --certainty K] [--confirm-downgrade]
//   node engineering-profile.mjs check-plan <plan.md> [--spec <spec.md>]
//
// `resolve` parses the profile flag out of the typed request, computes the auto profile from the
// Phase 1 classification when one is given, and applies the downgrade rule (critical never
// downgrades silently). `check-plan` verifies the REQ / AC / SLICE traceability the skill promises
// in the native plan format. Both print one JSON object; `check-plan` exits 1 when the plan fails.

import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const PROFILES = ["light", "standard", "strict", "critical"]
const WORK_TYPES = [
  "bug",
  "feature",
  "refactor",
  "architecture",
  "infra",
  "security",
  "cross-repo",
  "migration",
  "research",
  "tech-debt",
]
const COMPLEXITIES = ["trivial", "small", "medium", "large", "strategic"]
const RISKS = ["low", "medium", "high", "critical"]
const CERTAINTIES = ["clear", "partial", "ambiguous"]

const PROFILE_FLAG_PATTERN = /^--(light|standard|strict|critical)$/

// The typed text after `/ulw-plan-engineering`: a profile flag may appear as any standalone token;
// everything else is the planning request, whitespace-normalized. Two different flags are a
// conflict the user must resolve, never a silent pick.
export function parseProfileFlag(text) {
  const tokens = String(text ?? "").split(/\s+/)
  const flags = new Set()
  const rest = []
  for (const token of tokens) {
    if (token.length === 0) continue
    const match = PROFILE_FLAG_PATTERN.exec(token)
    if (match) flags.add(match[1])
    else rest.push(token)
  }
  if (flags.size > 1) {
    throw new Error(`conflicting profile flags: ${[...flags].map((flag) => `--${flag}`).join(", ")}`)
  }
  const [requested] = flags
  return { requested: requested ?? null, intent: rest.join(" ") }
}

function assertOneOf(name, value, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(`invalid ${name} "${value}" - expected one of ${allowed.join(", ")}`)
  }
}

// Auto profile from the Phase 1 classification; references/profiles.md states the same table in prose.
export function classifyProfile({ workType, complexity, risk, certainty }) {
  assertOneOf("work-type", workType, WORK_TYPES)
  assertOneOf("complexity", complexity, COMPLEXITIES)
  assertOneOf("risk", risk, RISKS)
  assertOneOf("certainty", certainty, CERTAINTIES)
  const dataSensitive = workType === "security" || workType === "migration"
  if (risk === "critical") return "critical"
  if (risk === "high" && (complexity === "strategic" || dataSensitive)) return "critical"
  if (risk === "high") return "strict"
  if (complexity === "large" || complexity === "strategic") return "strict"
  if (["architecture", "infra", "cross-repo", "migration", "security"].includes(workType)) return "strict"
  if ((complexity === "trivial" || complexity === "small") && risk === "low" && certainty === "clear") return "light"
  return "standard"
}

const rank = (profile) => PROFILES.indexOf(profile)

// The binding profile. A flag wins over auto except a downgrade from an auto `critical`, which stays
// critical until the user confirms it explicitly (`confirmDowngrade`). A typed `--critical` never
// lowers. Without a classification the flag (or `auto`, pending) is all there is.
export function resolveProfile({ requested = null, auto = null, confirmDowngrade = false }) {
  if (requested !== null) assertOneOf("profile", requested, PROFILES)
  if (auto !== null) assertOneOf("profile", auto, PROFILES)
  if (auto === null) {
    return { profile: requested ?? "auto", source: requested === null ? "pending" : "flag", requested, auto }
  }
  if (requested === null) return { profile: auto, source: "auto", requested, auto }
  if (auto === "critical" && rank(requested) < rank(auto)) {
    if (!confirmDowngrade) {
      return { profile: "critical", source: "auto", requested, auto, downgrade_requires_confirmation: true }
    }
    return { profile: requested, source: "confirmed-downgrade", requested, auto }
  }
  return { profile: requested, source: "flag", requested, auto }
}

// --- plan traceability -------------------------------------------------------------------------

const TODO_ROW = /^- \[[ xX]\] (\d+)\. (.*)$/
const SECTION = /^## (.+?)\s*$/
const ID_LIST = (prefix) => new RegExp(`\\b${prefix}-\\d{3}\\b`, "g")
// A definition line: a bullet, a table row or a heading that opens with the id (`- REQ-001:`,
// `| AC-001 |`, `# ADR-001:`).
const DEFINED_ID = /^\s*(?:[-*]\s*|\|\s*|#+\s*)?((?:REQ|AC|ADR)-\d{3})\b/
// references/spec-template.md keeps a dropped item as history: `- REQ-002: ... (withdrawn)`.
const WITHDRAWN = /\(withdrawn\)/i
// The todo-level `Testing strategy:` line opens with the strategy the executor keys on; each strategy
// names the `Engineering contract:` line that carries its evidence rule (ulw-execute SKILL.md).
const STRATEGY_CONTRACT_LINE = { tdd: "TDD", "non-unit": "Verification" }

function idsIn(text, prefix) {
  return [...text.matchAll(ID_LIST(prefix))].map((match) => match[0])
}

const indentOf = (line) => /^\s*/.exec(line ?? "")[0].length

// A todo's own field sits at the todo's first nesting level; a line nested deeper belongs to a block
// such as `Engineering contract:` and must not stand in for it. The first nested line fixes that level.
function nestedField(lines, label) {
  const pattern = new RegExp(`^(\\s+)${label}:\\s*(.*)$`)
  const level = indentOf(lines[0])
  for (const line of lines) {
    const match = pattern.exec(line)
    if (match && match[1].length === level) return match[2]
  }
  return undefined
}

// The lines nested under the todo's own `Engineering contract:` line, up to the next own-level line.
function contractBlock(lines) {
  const level = indentOf(lines[0])
  const start = lines.findIndex((line) => indentOf(line) === level && /^\s+Engineering contract:/.test(line))
  if (start === -1) return []
  const block = []
  for (const line of lines.slice(start + 1)) {
    if (indentOf(line) <= level) break
    block.push(line)
  }
  return block
}

const tableCells = (line) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())

// The `### Traceability` subsection of `## Success criteria` as a table: its header, the index of the
// column naming the delivering todo(s), and its data rows. Prose under the heading is not a table, so
// an id mentioned there traces nothing. Undefined when the subsection is missing.
function traceabilityTable(successLines) {
  const start = successLines.findIndex((line) => /^###\s+Traceability\s*$/.test(line))
  if (start === -1) return undefined
  const rows = []
  for (const line of successLines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(line)) break
    if (/^\s*\|/.test(line)) rows.push(tableCells(line))
  }
  const [header, ...rest] = rows
  const data = rest.filter((cells) => !cells.every((cell) => /^:?-{3,}:?$/.test(cell)))
  return { header, todoColumn: header?.findIndex((cell) => /todo/i.test(cell)) ?? -1, rows: data }
}

// Splits the plan into its `## ` sections and the todo rows under `## Todos` with their nested lines.
function parsePlan(markdown) {
  const sections = new Map()
  let current = "(preamble)"
  for (const line of markdown.split(/\r?\n/)) {
    const heading = SECTION.exec(line)
    if (heading) {
      current = heading[1].toLowerCase()
      if (!sections.has(current)) sections.set(current, [])
      continue
    }
    if (!sections.has(current)) sections.set(current, [])
    sections.get(current).push(line)
  }
  const todos = []
  for (const line of sections.get("todos") ?? []) {
    const row = TODO_ROW.exec(line)
    if (row) {
      todos.push({ number: Number(row[1]), title: row[2].trim(), nested: [] })
    } else if (todos.length > 0 && /^\s+\S/.test(line)) {
      todos.at(-1).nested.push(line)
    }
  }
  return { sections, todos }
}

// The traceability contract the skill promises (references/vertical-slicing.md). Every error is a
// string a planner can act on; `ok` is true only with zero errors. A plan without a single
// engineering line is reported as such instead of passing vacuously.
export function checkPlanTraceability(planMarkdown, specMarkdown = "") {
  const errors = []
  const { sections, todos } = parsePlan(planMarkdown)
  const contractText = [...(sections.get("scope") ?? []), ...specMarkdown.split(/\r?\n/)].join("\n")
  // `defined` holds the ACTIVE ids; a withdrawn REQ / AC stays history in `withdrawn` and carries no
  // delivery or traceability obligation. Once withdrawn anywhere, an id stays withdrawn (ids are never
  // reused). ADR status lives in the ADR itself (superseded), so every ADR line defines it.
  const defined = { REQ: new Set(), AC: new Set(), ADR: new Set() }
  const withdrawn = { REQ: new Set(), AC: new Set() }
  for (const line of contractText.split("\n")) {
    const match = DEFINED_ID.exec(line)
    if (!match) continue
    const kind = match[1].slice(0, match[1].indexOf("-"))
    if (kind !== "ADR" && WITHDRAWN.test(line)) withdrawn[kind].add(match[1])
    else defined[kind].add(match[1])
  }
  for (const kind of ["REQ", "AC"]) for (const id of withdrawn[kind]) defined[kind].delete(id)
  const isWithdrawn = (id) => withdrawn.REQ.has(id) || withdrawn.AC.has(id)
  // ADR ids are defined by the spec (or the repository's ADR files, which this validator cannot see);
  // they are resolved only when a spec is given, so a plan without one is not failed for a decision
  // recorded elsewhere.
  const resolveAdrs = specMarkdown.trim().length > 0
  if (todos.length === 0) errors.push("no `- [ ] N.` rows under `## Todos`")
  const engineeringTodos = todos.filter((todo) => nestedField(todo.nested, "Slice") !== undefined)
  if (todos.length > 0 && engineeringTodos.length === 0) {
    errors.push("no todo carries a `Slice:` line - this is not an engineering plan")
  }
  const covered = { REQ: new Set(), AC: new Set() }
  const slices = new Set()
  for (const todo of todos) {
    const where = `todo ${todo.number}`
    const slice = nestedField(todo.nested, "Slice")
    if (slice === undefined) {
      errors.push(`${where}: missing \`Slice:\` line`)
    } else {
      const ids = [...slice.matchAll(/\bSLICE-\d{3}\b/g)].map((match) => match[0])
      if (ids.length !== 1) errors.push(`${where}: \`Slice:\` must name exactly one SLICE-nnn id`)
      for (const id of ids) {
        if (slices.has(id)) errors.push(`${where}: ${id} is already used by another todo`)
        slices.add(id)
      }
    }
    for (const [label, prefix] of [
      ["Requirements", "REQ"],
      ["Acceptance", "AC"],
    ]) {
      const value = nestedField(todo.nested, label)
      if (value === undefined) {
        errors.push(`${where}: missing \`${label}:\` line`)
        continue
      }
      const ids = idsIn(value, prefix)
      if (ids.length === 0) errors.push(`${where}: \`${label}:\` names no ${prefix}-nnn id`)
      for (const id of ids) {
        if (isWithdrawn(id)) errors.push(`${where}: ${id} is withdrawn; no todo may deliver it`)
        else if (!defined[prefix].has(id)) errors.push(`${where}: ${id} is not defined in the engineering contract or spec`)
        covered[prefix].add(id)
      }
    }
    const strategy = nestedField(todo.nested, "Testing strategy")
    const strategyKey = strategy === undefined ? undefined : /^\s*([a-z-]+)/i.exec(strategy)?.[1]?.toLowerCase()
    if (strategy === undefined) {
      errors.push(`${where}: missing \`Testing strategy:\` line`)
    } else if (strategyKey === undefined || !(strategyKey in STRATEGY_CONTRACT_LINE)) {
      errors.push(`${where}: \`Testing strategy:\` must open with \`tdd\` or \`non-unit\``)
    } else {
      const required = STRATEGY_CONTRACT_LINE[strategyKey]
      if (!contractBlock(todo.nested).some((line) => new RegExp(`^\\s+${required}:`).test(line))) {
        errors.push(`${where}: a \`${strategyKey}\` slice needs a \`${required}:\` line in its \`Engineering contract:\` block`)
      }
    }
    const adrs = nestedField(todo.nested, "ADRs")
    if (adrs !== undefined && resolveAdrs) {
      for (const id of idsIn(adrs, "ADR")) {
        if (!defined.ADR.has(id)) errors.push(`${where}: ${id} is not defined in the spec`)
      }
    }
    if (nestedField(todo.nested, "Engineering contract") === undefined) {
      errors.push(`${where}: missing \`Engineering contract:\` block`)
    }
    if (nestedField(todo.nested, "Worker skills \\(load_skills\\)") === undefined) {
      errors.push(`${where}: missing \`Worker skills (load_skills):\` line`)
    }
  }
  for (const prefix of ["REQ", "AC"]) {
    for (const id of defined[prefix]) {
      if (!covered[prefix].has(id)) errors.push(`${id} is defined but no todo delivers it`)
    }
  }
  if (defined.REQ.size === 0) errors.push("no REQ-nnn ids are defined in `## Scope` or the spec")
  if (defined.AC.size === 0) errors.push("no AC-nnn ids are defined in `## Scope` or the spec")
  const trace = traceabilityTable(sections.get("success criteria") ?? [])
  if (trace === undefined) {
    errors.push("`## Success criteria` has no `### Traceability` table")
  } else {
    // An id is traced only by a table row; each row must name the todo(s) that deliver it, and every
    // todo it names must exist. A row's own defects are reported once, on the row.
    const traced = new Set()
    const todoNumbers = new Set(todos.map((todo) => todo.number))
    if (trace.header === undefined) errors.push("`### Traceability` has no table")
    else if (trace.todoColumn === -1) errors.push("`### Traceability` table has no todo column")
    trace.rows.forEach((cells, index) => {
      const ids = cells
        .filter((_, column) => column !== trace.todoColumn)
        .flatMap((cell) => [...idsIn(cell, "REQ"), ...idsIn(cell, "AC")])
      const row = ids.length === 0 ? `row ${index + 1}` : `row for ${ids.join(", ")}`
      if (ids.length === 0) errors.push(`\`### Traceability\` ${row} names no REQ-nnn or AC-nnn id`)
      for (const id of ids) {
        traced.add(id)
        if (isWithdrawn(id)) errors.push(`\`### Traceability\` ${row} names withdrawn ${id}`)
        else if (!defined.REQ.has(id) && !defined.AC.has(id)) {
          errors.push(`\`### Traceability\` ${row} names ${id}, which is not defined in the engineering contract or spec`)
        }
      }
      if (trace.todoColumn === -1) return
      const refs = [...(cells[trace.todoColumn] ?? "").matchAll(/(?<![-\w])\d+\b/g)].map((match) => Number(match[0]))
      if (refs.length === 0) errors.push(`\`### Traceability\` ${row} names no todo`)
      for (const ref of refs) {
        if (!todoNumbers.has(ref)) errors.push(`\`### Traceability\` ${row} names todo ${ref}, which is not in \`## Todos\``)
      }
    })
    for (const id of [...defined.REQ, ...defined.AC]) {
      if (!traced.has(id)) errors.push(`${id} has no row in the \`### Traceability\` table`)
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: {
      todos: todos.length,
      slices: slices.size,
      requirements: defined.REQ.size,
      acceptance_criteria: defined.AC.size,
      withdrawn: withdrawn.REQ.size + withdrawn.AC.size,
    },
  }
}

// --- CLI ---------------------------------------------------------------------------------------

function takeOption(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  // The value may itself start with `--` (`--args "--strict ..."` carries the user's flag), so only a
  // missing value is an error.
  const value = argv[index + 1]
  if (value === undefined) throw new Error(`${name} needs a value`)
  argv.splice(index, 2)
  return value
}

function takeFlag(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return false
  argv.splice(index, 1)
  return true
}

export async function run(argv) {
  const [command, ...rest] = argv
  if (command === "resolve") {
    const args = takeOption(rest, "--args") ?? ""
    const workType = takeOption(rest, "--work-type")
    const complexity = takeOption(rest, "--complexity")
    const risk = takeOption(rest, "--risk")
    const certainty = takeOption(rest, "--certainty")
    const confirmDowngrade = takeFlag(rest, "--confirm-downgrade")
    if (rest.length > 0) throw new Error(`unexpected argument: ${rest[0]}`)
    const { requested, intent } = parseProfileFlag(args)
    const given = [workType, complexity, risk, certainty].filter((value) => value !== undefined).length
    if (given !== 0 && given !== 4) {
      throw new Error("classification needs all four of --work-type, --complexity, --risk, --certainty")
    }
    const classification = given === 4 ? { workType, complexity, risk, certainty } : null
    const auto = classification === null ? null : classifyProfile(classification)
    const resolved = resolveProfile({ requested, auto, confirmDowngrade })
    return { exitCode: 0, output: { ...resolved, intent, classification } }
  }
  if (command === "check-plan") {
    const specPath = takeOption(rest, "--spec")
    const [planPath, ...extra] = rest
    if (planPath === undefined) throw new Error("usage: engineering-profile.mjs check-plan <plan.md> [--spec <spec.md>]")
    if (extra.length > 0) throw new Error(`unexpected argument: ${extra[0]}`)
    const plan = await readFile(planPath, "utf8")
    const spec = specPath === undefined ? "" : await readFile(specPath, "utf8")
    const result = checkPlanTraceability(plan, spec)
    return { exitCode: result.ok ? 0 : 1, output: { plan: planPath, spec: specPath ?? null, ...result } }
  }
  throw new Error("usage: engineering-profile.mjs <resolve|check-plan> ...")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
      process.exit(exitCode)
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(2)
    })
}
