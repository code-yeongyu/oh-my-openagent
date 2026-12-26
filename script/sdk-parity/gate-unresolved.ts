import type { Outcome } from "./scenario-run"
import type { GateInput } from "./gate"
import { parseDeclarations } from "./declared-change"
import type { Row } from "./schema"
import { readFields, schemaDifferences } from "./tool-check"

// An additive input change (#15345) is admitted only by a declaration naming the exact field the tool schema moved at;
// the kind's own check (declared-change.ts) verifies the widening and the outcome difference. One registered tool may
// serve multiple rows: every row seeing that very same tool field must recognize its declaration.
const declaredWidening = (moved: readonly string[], declarations: ReturnType<typeof parseDeclarations>): boolean => {
  if (moved.length !== 1) return false
  const line = moved[0] ?? ""
  const variants = /^(.+): (\d+) variants in the tool and (\d+) in the SDK$/.exec(line)
  const enumValues = /^(.+): enum is (.+) in the tool and (.+) in the SDK$/.exec(line)
  const path = variants?.[1] ?? enumValues?.[1]
  if (path === undefined) return false
  if (variants !== null && Number(variants[3]) <= Number(variants[2])) return false
  return declarations.declarations.some(
    (declaration) =>
      declaration.kind === "input-enum-widened" &&
      (declaration.args[0] === path || declaration.args[0] + "[]" === path),
  )
}
export type ThreadProjectionProof = {
  rows: readonly string[]
  marks: readonly string[]
  guidance?: Readonly<Record<string, { before: Outcome; after: Outcome }>>
  fold?: string
  failures: readonly string[]
}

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

export function checkUnresolvedSurfaces(
  input: GateInput,
  baseRows: ReadonlyMap<string, Row>,
  unresolved: ReadonlySet<string>,
  flagged: Set<string>,
  failures: string[],
  initialization: boolean,
) {
  const declarations = parseDeclarations(input.body)
  for (const row of input.head.rows) {
    if (!unresolved.has(row.id)) continue
    const proved = input.threadProjection?.failures.length === 0 && input.threadProjection.rows.includes(row.id)
    const before = baseRows.get(row.id)
    if (!proved && !initialization && (before === undefined || descriptorOf(before) !== descriptorOf(row))) {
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
      if (!proved && moved.length > 0) {
        if (declaredWidening(moved, declarations)) continue
        failures.push(
          `${row.id}: tool ${entry.name} changed its input schema under an unresolved gap (${moved[0]}); add the SDK call ${row.sdk}`,
        )
        flagged.add(row.id)
      }
    }
  }
}
