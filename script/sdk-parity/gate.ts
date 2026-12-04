import { type BaselineEntry, sha256 } from "./baseline"
import {
  type DeclaredChange,
  declaredProvider,
  type ExemptionProvider,
  parseDeclarations,
  printedPair,
} from "./declared-change"
import { type Goldens, type PresentationRow, presentationProblems, presentationRowProblems } from "./presentation"
import { type DeclaredVersions, equalUnderVersionMask } from "./version-mask"
import type { Outcome } from "./scenario-run"
import { callPart, type Scenario } from "./scenarios"
import type { Row } from "./schema"
import { declaredRemovals, removalMark, type RowRemoval } from "./row-removal"
import { readFields, schemaDifferences, type DiscoveredTool } from "./tool-check"

// The changed-capability gate of design 7.4 (amendments 2 and 3). A demonstrated change fails it: a descriptor or tool-schema
// change, or a base-versus-head outcome difference, under an unresolved entry, and a security-gated entry cleared without
// its slice. A candidate, where only a closure moved with every outcome equal, is a merge requirement a reviewer carries:
// the gate prints the candidates and their digest at the head, and verify-review.ts holds the verdict to that digest.

export type Side = {
  readonly rows: readonly Row[] | undefined
  readonly tools: readonly DiscoveredTool[]
  readonly outcomes: Readonly<Record<string, Outcome>>
  readonly unresolved: readonly BaselineEntry[] | undefined
}

export type GateInput = {
  readonly base: Side
  readonly head: Side & { readonly rows: readonly Row[]; readonly unresolved: readonly BaselineEntry[] }
  readonly scenarios: readonly Scenario[]
  readonly closures: ReadonlyMap<string, ReadonlySet<string>>
  readonly changedFiles: readonly string[]
  // The files that produce or normalize an outcome (outcome-producers.ts, computed from the runner's imports).
  readonly outcomeProducers: readonly string[]
  readonly body: string
  readonly headSha: string
  // presentation.json at the merge base (undefined when it has none) and at the head; only the rows the pull request
  // adds take part, so a row already on the base neither clears nor fails a later pull request.
  readonly presentation: {
    readonly base: readonly PresentationRow[] | undefined
    readonly head: readonly PresentationRow[]
  }
  readonly goldens: Goldens
  // Each tree's declared omo and engine versions (version-mask.ts); the merge base's is undefined when it has no manifest.
  readonly versions: { readonly base: DeclaredVersions | undefined; readonly head: DeclaredVersions }
  // The merge base's own scenario table (ids and capabilities); undefined when the base has none. The trees both run the
  // head's table, so a scenario the head dropped is caught here and nowhere else.
  readonly baseScenarios?: readonly Scenario[]
  // The gate's fresh-toolAhead map by capability, handed to the declared kinds (#15199).
  readonly ahead?: ReadonlyMap<string, unknown>
}

// The closed, named list of exemptions the one failing place consults (#15199). Adding a provider is a change of the
// gate's rule, read as such: a test enumerates this list.
export const EXEMPTION_PROVIDERS: Readonly<Record<string, ExemptionProvider>> = { declared: declaredProvider }

export type GateReport = {
  readonly failures: readonly string[]
  readonly candidates: readonly string[]
  readonly liveSchema: readonly string[]
  /** Rows the body names as cleared here (SDK-Parity-Row-Cleared): each has left unresolved.json with its run evidence. */
  readonly rowCleared: readonly string[]
  readonly rowRemoved: readonly RowRemoval[]
  /** Per cleared row: how many of its scenarios were compared on both trees and which of them differ (information only). */
  readonly rowOutcomes: Readonly<
    Record<string, { readonly compared: number; readonly differ: readonly string[]; readonly added: boolean }>
  >
  readonly presentation: readonly string[]
  readonly presentationRows: readonly string[]
  readonly versionMasked: readonly string[]
  // Scenarios the body declares changed on purpose whose kind holds: their capabilities are the class 'changed', never
  // candidates.
  readonly changed: readonly DeclaredChange[]
  // Every exempt scenario, as '<scenario>#exempt=<provider>[:<detail>]'; the digest binds each.
  readonly exempted: readonly string[]
  // The files of how outcomes are produced or normalized that this pull request changes, as '<file>#gate-change'.
  readonly gateChanges: readonly string[]
  readonly head: string
  readonly digest: string
  readonly unchangedLine: boolean
  readonly initialization: boolean
}

const UNCHANGED_LINE = /^SDK-Parity-Unchanged:\s*yes\s*$/im
const SLICE_LINE = /^SDK-Parity-Slice:\s*(\S+)\s*$/gim
// A row this pull request clears, which has left unresolved.json here: `SDK-Parity-Row-Cleared: <row id>
// [<row id> ...]`, ids separated by spaces or commas. A scenario of a capability still unresolved is declared with
// SDK-Parity-Changed instead (declared-change.ts); the two never name one capability, since one requires it resolved and
// the other unresolved. The grammar is the scenario marker's (#15208): the marker at the start of any line, case-folded;
// an empty line, an unknown id and a duplicate are each a failure, never skipped.
const ROW_CLEARED_LINE = /^SDK-Parity-Row-Cleared:(.*)$/gim

export function parseRowDeclarations(
  body: string,
  rowIds: ReadonlySet<string>,
): { readonly rows: readonly string[]; readonly written: readonly string[]; readonly problems: readonly string[] } {
  const rows: string[] = []
  const written: string[] = []
  const problems: string[] = []
  for (const match of body.matchAll(ROW_CLEARED_LINE)) {
    const ids = (match[1] ?? "").split(/[\s,]+/).filter(Boolean)
    written.push(...ids)
    if (ids.length === 0) problems.push("SDK-Parity-Row-Cleared: a line names no row")
    for (const id of ids)
      if (!rowIds.has(id)) problems.push(`SDK-Parity-Row-Cleared names ${id}, which is not a registry row`)
      else if (rows.includes(id)) problems.push(`SDK-Parity-Row-Cleared names ${id} twice`)
      else rows.push(id)
  }
  return { rows: rows.toSorted(), written: written.toSorted(), problems }
}

// Design 7.4 (amendment 5): a row has two parts. Its DESCRIPTOR is what a surface accepts or calls: the sdk member, each
// cli entry, each tool binding, which input fields exist and which are required, plus its kind, today
// value, surfaces, projection and modules. Any change there under an unresolved entry fails. Everything else (a named
// field's type, enum, nested schema, scenario ids, notes) is CONTRACT ANNOTATION: its change alone makes a candidate.
function descriptorOf(row: Row): string {
  const shape = [
    ...Object.keys(row.input.properties).map((name) => `field ${name}`),
    ...row.input.required.map((name) => `required ${name}`),
  ]
  const { id, kind, sdk, today, slices, cli, tool, planned, omitted, projection, modules } = row
  return JSON.stringify({
    id,
    kind,
    sdk,
    today,
    slices,
    cli,
    tool,
    planned,
    omitted,
    projection,
    modules,
    shape: [...new Set(shape)].toSorted(),
  })
}

// Design 7.4 (amendment 3): the candidates' digest binds the head and the sorted ids, so a verdict from another head or
// over another list cannot carry it. The reviewer copies it into `SDK-Parity-Reviewed: <digest>`; nobody types the ids.
export function candidateDigest(head: string, ids: readonly string[]): string {
  return sha256(`sdk-parity-candidates v1\n${head}\n${[...ids].toSorted().join("\n")}`).slice(0, 24)
}

export const CANDIDATES_LINE =
  /^SDK-Parity-Candidates: head=([0-9a-f]{40}) digest=([0-9a-f]{24}) count=(\d+) ids=(.*)$/m

// The exemption providers are not part of the input the command-line entry builds: they are this second parameter,
// which defaults to the closed list, and only tests pass another.
export function gateReport(
  input: GateInput,
  providers: Readonly<Record<string, ExemptionProvider>> = EXEMPTION_PROVIDERS,
): GateReport {
  const baseRowsText = new Set((input.presentation.base ?? []).map((row) => JSON.stringify(row)))
  const added = input.presentation.head.filter((row) => !baseRowsText.has(JSON.stringify(row)))
  const failures: string[] = [...presentationRowProblems(added, input.scenarios)]
  const unresolved = new Set(input.head.unresolved.map((entry) => entry.id))
  const initialization = input.base.rows === undefined
  const baseRows = new Map((input.base.rows ?? []).map((row) => [row.id, row]))
  const baseUnresolved = new Set((input.base.unresolved ?? []).map((entry) => entry.id))
  // The native verbs of the rows this pull request resolves (new at the head, or unresolved at the merge base): a usage
  // block may gain one of them without its block's capability being judged changed (presentation.ts). Each such row
  // still has to be named on its Row-Cleared line below.
  const newVerbs = new Set(
    initialization
      ? []
      : input.head.rows
          .filter((row) => !unresolved.has(row.id) && (!baseRows.has(row.id) || baseUnresolved.has(row.id)))
          .flatMap((row) =>
            row.cli.filter((entry) => entry.edition === "native").map((entry) => entry.route.join(" ")),
          ),
  )
  const flagged = new Set<string>()
  const presentation: string[] = []
  const presentationRows: string[] = []
  const versionMasked: string[] = []
  const declaredChanges: DeclaredChange[] = []
  // Every declaration must be judged by its kind at the one consulting place; one whose difference another branch
  // absorbed (the version mask, presentation) fails here rather than pass the gate unjudged.
  const judged = new Set<string>()
  const exempted: string[] = []
  const parsed = parseDeclarations(input.body)
  failures.push(...parsed.problems)
  const declared = new Map(parsed.declarations.map((declaration) => [declaration.scenario, declaration]))
  const scenarioById = new Map(input.scenarios.map((scenario) => [scenario.id, scenario]))
  for (const declaration of parsed.declarations) {
    const scenario = scenarioById.get(declaration.scenario)
    if (scenario === undefined)
      failures.push(`SDK-Parity-Changed: ${declaration.scenario} names no scenario the gate runs on both trees`)
    // A tool_added declaration names a row this pull request adds (resolved by its own evidence); its kind checks the rest.
    else if (
      !unresolved.has(scenario.capability) &&
      !(declaration.kind === "tool_added" && !baseRows.has(scenario.capability))
    )
      failures.push(
        `SDK-Parity-Changed: ${declaration.scenario}: its capability ${scenario.capability} is resolved; only a scenario of an unresolved capability can be declared`,
      )
  }
  // The trees both run the head's table, so the merge base's own calls are kept here: every scenario of an unresolved
  // capability stays in the head's table with the same call, or the call that differed would never run again.
  for (const scenario of input.baseScenarios ?? []) {
    if (!unresolved.has(scenario.capability)) continue
    const atHead = scenarioById.get(scenario.id)
    if (atHead === undefined)
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} is in the merge base's table and not in the head's; a scenario of an unresolved capability may not be removed or renamed`,
      )
    else if (JSON.stringify(callPart(scenario)) !== JSON.stringify(callPart(atHead)))
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} changes its call; keep the merge base's call and add a new scenario beside it`,
      )
  }
  const providerContext = {
    declarations: declared,
    outcomes: { base: input.base.outcomes, head: input.head.outcomes },
    rows: { base: input.base.rows, head: input.head.rows },
    unresolved: { base: input.base.unresolved, head: input.head.unresolved },
    tools: { base: input.base.tools, head: input.head.tools },
    ahead: input.ahead ?? new Map<string, unknown>(),
  }
  // One registered tool may serve multiple rows. The declaration's own check validates ownership and the full schema;
  // every row seeing that very same tool field must recognize its declaration.
  const declaredWidening = (moved: readonly string[]): boolean => {
    if (moved.length !== 1) return false
    const line = moved[0] ?? ""
    const variants = /^(.+): (\d+) variants in the tool and (\d+) in the SDK$/.exec(line)
    const enumValues = /^(.+): enum is (.+) in the tool and (.+) in the SDK$/.exec(line)
    const path = variants?.[1] ?? enumValues?.[1]
    if (path === undefined) return false
    if (variants !== null && Number(variants[3]) <= Number(variants[2])) return false
    return parsed.declarations.some((declaration) => {
      return (
        declaration.kind === "input-enum-widened" &&
        (declaration.args[0] === path || declaration.args[0] + "[]" === path)
      )
    })
  }
  for (const row of input.head.rows) {
    if (!unresolved.has(row.id)) continue
    const before = baseRows.get(row.id)
    if (!initialization && (before === undefined || descriptorOf(before) !== descriptorOf(row))) {
      failures.push(
        `${row.id}: its descriptor changed under an unresolved gap; add the SDK call ${row.sdk} and its scenarios in this pull request`,
      )
      flagged.add(row.id)
    }
    for (const entry of row.tool) {
      // A binding is held to the fields it reads (tool-check.ts): a field only another branch reads belongs to that
      // branch's row, so it moves this row's contract no more than another tool's field would.
      const [a, b] = [input.base.tools, input.head.tools].map((tools) => {
        const parameters = tools.find((tool) => tool.name === entry.name)?.parameters
        return parameters === undefined ? undefined : readFields(parameters, entry.reads)
      })
      const moved = a !== undefined && b !== undefined ? schemaDifferences(a, b, entry.name) : []
      if (moved.length > 0) {
        if (declaredWidening(moved)) continue
        failures.push(
          `${row.id}: tool ${entry.name} changed its input schema under an unresolved gap (${moved[0]}); add the SDK call ${row.sdk}`,
        )
        flagged.add(row.id)
      }
    }
  }
  for (const scenario of input.scenarios) {
    const [before, after] = [input.base.outcomes[scenario.id], input.head.outcomes[scenario.id]]
    if (after === undefined) {
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} has no outcome at the head; the runner did not run it`,
      )
      continue
    }
    // Both trees run the head's table, so a scenario the head adds is answered by the merge base's code too and compared
    // like any other; a missing base outcome means the runner did not run it.
    if (before === undefined) {
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} has no outcome at the merge base; the runner did not run it`,
      )
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      if (declared.has(scenario.id)) {
        judged.add(scenario.id)
        failures.push(
          `SDK-Parity-Changed: ${scenario.id}: its outcome is equal on the merge base and the head; there is nothing to declare`,
        )
      }
      continue
    }
    const baseVersions = input.versions.base
    if (
      baseVersions !== undefined &&
      equalUnderVersionMask(before, after, { base: baseVersions, head: input.versions.head })
    ) {
      versionMasked.push(`${scenario.id}#version-mask`)
      continue
    }
    if (unresolved.has(scenario.capability) || !baseRows.has(scenario.capability) || initialization) {
      const matched = new Set<string>()
      const notPresentation = presentationProblems(scenario, before, after, added, input.goldens, matched, newVerbs)
      if (notPresentation.length === 0) {
        presentation.push(scenario.id)
        presentationRows.push(`${scenario.id}#presentation=${[...matched].toSorted().join("+")}`)
        continue
      }
      judged.add(scenario.id)
      // The one place exemptions are consulted: every provider is asked, in name order, and exactly one may answer.
      const answers = Object.entries(providers)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, provider]) => [name, provider(scenario, before, after, providerContext)] as const)
        .filter(([, answer]) => answer !== undefined)
      if (answers.length > 1) {
        failures.push(
          `${scenario.capability}: scenario ${scenario.id} is exempted by more than one provider (${answers.map(([name]) => name).join(", ")}); an exemption must be unambiguous`,
        )
        flagged.add(scenario.capability)
        continue
      }
      const [only] = answers
      if (only !== undefined) {
        const [name, answer] = only
        if (answer !== undefined && "problem" in answer) {
          failures.push(answer.problem)
          flagged.add(scenario.capability)
        } else if (answer !== undefined) {
          // The gate writes the scenario and the provider's name; a provider gives only its detail, which may not carry
          // the separators the mark and the printed id list are read by.
          if (answer.detail !== undefined && /[#,\s]/.test(answer.detail.replaceAll(" ", ""))) {
            failures.push(
              `${scenario.capability}: scenario ${scenario.id}: provider ${name} answered a detail with a reserved character (# , or a line break)`,
            )
            flagged.add(scenario.capability)
          } else {
            exempted.push(`${scenario.id}#exempt=${name}${answer.detail === undefined ? "" : `:${answer.detail}`}`)
            if (answer.change !== undefined) declaredChanges.push(answer.change)
          }
        }
        continue
      }
      const why =
        "usage" in scenario && scenario.usage !== undefined
          ? `; it is not presentation-only: ${notPresentation.join("; ")}`
          : ""
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} answers differently on the merge base and the head; this pull request changes what it does without the SDK call ${scenario.capability}${why}`,
      )
      flagged.add(scenario.capability)
    }
  }
  for (const declaration of parsed.declarations) {
    const scenario = scenarioById.get(declaration.scenario)
    if (scenario !== undefined && unresolved.has(scenario.capability) && !judged.has(declaration.scenario))
      failures.push(
        `SDK-Parity-Changed: ${declaration.scenario}: its difference is admitted elsewhere (the version mask or presentation), so the declaration was never judged; remove it`,
      )
  }
  const slices = new Set([...input.body.matchAll(SLICE_LINE)].map((match) => match[1]))
  const atHead = unresolved
  for (const entry of input.base.unresolved ?? [])
    if (!atHead.has(entry.id) && entry.clearedOnlyBy !== undefined && !slices.has(entry.clearedOnlyBy))
      failures.push(
        `${entry.id}: only slice ${entry.clearedOnlyBy} clears this gap; name it with an "SDK-Parity-Slice: ${entry.clearedOnlyBy}" line or keep the entry`,
      )
  const changed = new Set(input.changedFiles)
  const annotated = input.head.rows
    .filter((row) => unresolved.has(row.id) && !flagged.has(row.id) && !initialization)
    .filter((row) => JSON.stringify(baseRows.get(row.id)) !== JSON.stringify(row))
    .map((row) => row.id)
  const closureMoved = [...input.closures]
    .filter(([id, files]) => unresolved.has(id) && !flagged.has(id) && [...files].some((file) => changed.has(file)))
    .map(([id]) => id)
  const changedCapabilities = new Set(declaredChanges.map((change) => change.capability))
  const candidates = [...new Set([...closureMoved, ...annotated])]
    .filter((id) => !changedCapabilities.has(id))
    .toSorted()
  const unchangedLine = UNCHANGED_LINE.test(input.body)
  // Design 7.4 (amendment 5, from review 6061874518): on a row whose call is BUILT, a nested requiredness or shape change
  // can change what callers may pass, so equal sampled outcomes cannot clear it. It is printed with its own mark; the
  // reviewer checks the live schema and accepted-input compatibility, and the digest covers the marked ids too.
  const liveSchema = input.head.rows
    .filter((row) => !unresolved.has(row.id) && !initialization)
    .filter((row) => {
      const before = baseRows.get(row.id)
      return before !== undefined && JSON.stringify(before.input) !== JSON.stringify(row.input)
    })
    .map((row) => row.id)
    .toSorted()
  const changedSet = new Set(input.changedFiles)
  // Both trees run the HEAD's runner and its normalizer, so a change to them changes what every comparison sees and no
  // outcome difference shows it: it is printed and enters the reviewer's digest, so the check needs a signed review.
  const gateChanges = input.outcomeProducers.filter((file) => changedSet.has(file)).map((file) => `${file}#gate-change`)
  // Design lane ruling: a row the body declares changed on purpose is a demonstrated change, so it must have left
  // unresolved.json (its evidence is the run record that cleared it), and the reviewer's digest covers it. The converse
  // holds too (security review of the merge of #15208): a row unresolved at the merge base and resolved at the head
  // leaves every rule an unresolved capability is held to, so it must be declared, whatever its scenarios show.
  const rowIds = new Set(input.head.rows.map((row) => row.id))
  // The review tool tells its classes apart by '#' marks, so no row id and no scenario id may carry one.
  for (const id of [...rowIds, ...input.scenarios.map((scenario) => scenario.id)])
    if (id.includes("#")) failures.push(`${id}: an id may not carry '#', which separates the printed marks`)
  const parsedRows = parseRowDeclarations(input.body, rowIds)
  const { accepted: rowRemoved, problems: removalProblems } = declaredRemovals(input)
  failures.push(...parsedRows.problems, ...removalProblems)
  for (const id of parsedRows.rows)
    if (unresolved.has(id))
      failures.push(
        `SDK-Parity-Row-Cleared names ${id}, which is still in unresolved.json; a cleared row leaves it with its run evidence`,
      )
    else if (!initialization && baseRows.has(id) && !baseUnresolved.has(id))
      failures.push(
        `SDK-Parity-Row-Cleared names ${id}, which was not unresolved at the merge base; nothing is cleared here`,
      )
  // A row new in this pull request and resolved at once never passed under the unresolved rules either: it states itself.
  if (!initialization)
    for (const id of rowIds)
      if (!baseRows.has(id) && !unresolved.has(id) && !parsedRows.rows.includes(id))
        failures.push(`${id} is a new row resolved in this pull request; name it on an SDK-Parity-Row-Cleared line`)
  // A row unresolved at the merge base and resolved at the head is no longer compared like an unresolved capability, and
  // its clearing evidence never compares its outcomes with the base's, so every row that leaves is named on a Row-Cleared
  // line if retained, or a checked Row-Removed mapping if it leaves the registry as well.
  // The base's registry and its unresolved list are read separately; rows that read beside a list that did not would turn
  // every rule below off, so that read is itself a failure (security review of the merge of #15208).
  if (!initialization && input.base.unresolved === undefined)
    failures.push("the merge base's unresolved.json could not be read while its registry was; the row rules cannot run")
  for (const entry of input.head.unresolved)
    if (!rowIds.has(entry.id)) failures.push(`${entry.id} is in unresolved.json but is not a registry row`)
  if (!initialization)
    for (const entry of input.base.unresolved ?? []) {
      if (unresolved.has(entry.id) || parsedRows.rows.includes(entry.id)) continue
      if (rowRemoved.some(({ removed }) => removed === entry.id)) continue
      failures.push(
        rowIds.has(entry.id)
          ? `${entry.id} leaves unresolved.json in this pull request; name it on an SDK-Parity-Row-Cleared line`
          : `${entry.id} leaves unresolved.json and the registry together; a row may not vanish`,
      )
    }
  const rowCleared = parsedRows.rows.filter((id) => !unresolved.has(id))
  // Information for the signer, never the condition: per cleared row, the scenarios whose recorded outcomes differ between
  // the trees, and how many were compared (a row with none compared is visible as such).
  const rowOutcomes = Object.fromEntries(
    rowCleared.map((id) => {
      const compared = input.scenarios
        .filter((scenario) => scenario.capability === id)
        .filter(
          (scenario) =>
            input.base.outcomes[scenario.id] !== undefined && input.head.outcomes[scenario.id] !== undefined,
        )
      const differ = compared
        .filter(
          (scenario) =>
            JSON.stringify(input.base.outcomes[scenario.id]) !== JSON.stringify(input.head.outcomes[scenario.id]),
        )
        .map((scenario) => scenario.id)
      return [id, { compared: compared.length, differ, added: !initialization && !baseRows.has(id) }]
    }),
  )
  // The author's Unchanged line covers only what is neither a declared scenario, a cleared row nor a gate change; the review tool holds
  // the same condition (verify-review.ts), so the two never disagree about a body.
  const rest = candidates.length + liveSchema.length + presentationRows.length + versionMasked.length
  if (
    unchangedLine &&
    rest === 0 &&
    declaredChanges.length + rowCleared.length + rowRemoved.length + gateChanges.length > 0
  )
    failures.push(
      declaredChanges.length > 0
        ? "SDK-Parity-Unchanged: yes covers no candidate: every capability with a moved closure is declared changed"
        : rowRemoved.length > 0
          ? "SDK-Parity-Unchanged: yes covers no candidate: a removed row is a declared change"
          : "SDK-Parity-Unchanged: yes covers no candidate: the printed ids are cleared rows or gate changes",
    )
  return {
    failures,
    candidates,
    liveSchema,
    rowCleared,
    rowRemoved,
    rowOutcomes,
    presentation: presentation.toSorted(),
    presentationRows: presentationRows.toSorted(),
    versionMasked: versionMasked.toSorted(),
    head: input.headSha,
    // Digest input order (design lane ruling, #15079, the config lane and the root lane): candidates, live-schema, rows
    // cleared here (SDK-Parity-Row-Cleared), exempt scenarios, presentation rows, version-mask ids, then gate-change files
    // LAST; the reviewer's id list (reviewed()) prints the same groups in the same order. A tier added later appends after.
    changed: declaredChanges.toSorted((a, b) => a.scenario.localeCompare(b.scenario)),
    exempted: exempted.toSorted(),
    gateChanges,
    digest: candidateDigest(input.headSha, [
      ...candidates,
      ...liveSchema.map((id) => `${id}#live-schema`),
      ...rowCleared.map((id) => `${id}#row-cleared`),
      ...exempted.toSorted(),
      ...presentationRows,
      ...versionMasked,
      ...gateChanges,
      ...rowRemoved.map(removalMark),
    ]),
    unchangedLine,
    initialization,
  }
}

// The ids a reviewer's line covers: the candidates, the built rows marked for the live-schema check and the scenarios
// passed as presentation-only.
const reviewed = (report: GateReport): string[] => [
  ...report.candidates,
  ...report.liveSchema.map((id) => `${id}#live-schema`),
  ...report.rowCleared.map((id) => `${id}#row-cleared`),
  ...report.exempted,
  ...report.presentationRows,
  ...report.versionMasked,
  ...report.gateChanges,
  ...report.rowRemoved.map(removalMark),
]

export function renderReport(report: GateReport): string {
  const lines = [
    `## SDK parity gate${report.initialization ? " (initialization: the merge base has no registry)" : ""}`,
    "",
  ]
  if (report.failures.length === 0) lines.push("No failure.")
  else lines.push(`${report.failures.length} failure(s):`, "", ...report.failures.map((failure) => `- ${failure}`))
  lines.push("")
  lines.push(
    `SDK-Parity-Candidates: head=${report.head} digest=${report.digest} count=${reviewed(report).length} ids=${reviewed(report).join(",")}`,
    "",
  )
  if (report.liveSchema.length > 0)
    lines.push(
      `LIVE SCHEMA CHECK: ${report.liveSchema.join(", ")}: built calls whose input schema changed; the reviewer confirms against the live schema that the set of accepted inputs is the same in both directions (nothing newly refused, nothing newly accepted) before CLEAR.`,
      "",
    )
  if (report.rowCleared.length > 0)
    lines.push(
      `CLEARED ROWS: ${report.rowCleared
        .map((id) => {
          const seen = report.rowOutcomes[id] ?? { compared: 0, differ: [], added: false }
          const outcomes =
            seen.differ.length > 0
              ? `outcomes differ: ${seen.differ.join(" ")}`
              : `${seen.compared} compared, none differs`
          return `${id} (${seen.added ? "new row; " : ""}${outcomes})`
        })
        .join(
          ", ",
        )}: rows that leave unresolved.json in this pull request, or are added already resolved; the reviewer confirms each is cleared by its run evidence and that any change of behaviour is the one intended before CLEAR.`,
      "",
    )
  if (report.rowRemoved.length > 0)
    lines.push(
      "REMOVED ROWS:",
      ...report.rowRemoved.map(({ removed, replacement }) => `- ${removed} -> ${replacement}`),
      "",
    )
  if (report.presentation.length > 0)
    lines.push(
      `PRESENTATION ONLY: ${report.presentationRows.map((entry) => entry.replace("#presentation=", " (row ") + ")").join(", ")}: the usage text of an existing verb changed with the exit code, the structure and every other line equal, as named in script/sdk-parity/presentation.json; the reviewer confirms the change is wording, not a capability, before CLEAR.`,
      "",
    )
  if (report.versionMasked.length > 0)
    lines.push(
      `VERSION MASK: ${report.versionMasked.map((entry) => entry.replace("#version-mask", "")).join(", ")}: equal only once each tree's own declared omo package version and engine pin (packages/omo-native/package.json) are replaced by placeholders; the reviewer confirms the version is the only difference before CLEAR.`,
      "",
    )
  if (report.changed.length > 0)
    lines.push(
      `CHANGED ON PURPOSE: ${report.changed.length} declared scenario(s); the body's SDK-Parity-Changed lines, each held by its kind. Their capabilities are not candidates; the reviewer's digest covers them.`,
      "",
      ...report.changed.flatMap((change) => [
        `- ${change.scenario} (${change.capability}) ${[change.kind, ...change.args].join(" ")}`,
        ...printedPair(change.before, change.after),
      ]),
      "",
    )
  if (report.gateChanges.length > 0)
    lines.push(
      `GATE CHANGE: this pull request changes the parity harness's own modules (${report.gateChanges.map((id) => id.replace("#gate-change", "")).join(", ")}), which produce, normalize or judge the outcomes; what the harness calls in the product is what the outcomes compare. Read it as a gate change; the security reader signs the digest.`,
      "",
    )
  if (report.candidates.length === 0) lines.push("No unresolved capability is a candidate: no closure moved.")
  else
    lines.push(
      `${report.candidates.length} candidate(s): unresolved capabilities whose closure or contract annotation moved, with every descriptor and outcome equal. A merge requirement: the body carries \`SDK-Parity-Unchanged: yes\` and the reviewer's verdict at this head carries \`SDK-Parity-Reviewed: ${report.digest}\`.`,
      "",
      report.candidates.join(", "),
      "",
      report.unchangedLine
        ? "The body carries `SDK-Parity-Unchanged: yes`."
        : "MISSING: the body needs the line `SDK-Parity-Unchanged: yes`.",
    )
  return `${lines.join("\n")}\n`
}
