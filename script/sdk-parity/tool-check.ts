import type { FieldSchema, Row } from "./schema"

// Tools are a subset of the SDK (design 7.2): every tool a test engine session registers has a row, every tool input field is read by one
// of that tool's branches, and each branch's fields are compared recursively with the SDK call's input: every
// property, nested object, optionality, bound and default. A declared projection is the only accepted difference.
// Descriptions are prose and are not compared.

type RequiredClause = { readonly required?: readonly string[]; readonly anyOf?: readonly RequiredClause[] }

export type DiscoveredTool = {
  readonly name: string
  readonly parameters: {
    readonly properties?: Readonly<Record<string, FieldSchema>>
    readonly allOf?: readonly RequiredClause[]
    readonly required?: readonly string[]
  }
}

// Names a run-time declaration fills (`ext_<extension>_<tool>`): checked where they are declared, not here.
const isPattern = (name: string): boolean => name.includes("<")

// Every JSON Schema keyword here changes the accepted set, so a base/head change to any of them must be
// reported (#15178). A keyword that changes acceptance but is not listed below is refused by the unknown-keyword
// check instead of being ignored silently.
const COMPARED = [
  "type",
  "const",
  "enum",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "pattern",
  "patternProperties",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "default",
  "additionalProperties",
  "oneOf",
  "allOf",
  "if",
  "then",
  "else",
  "not",
  "dependentRequired",
  "dependentSchemas",
  // The SDK's own keywords: a callback's arguments and answer, and an answer that carries nothing.
  "x-callback",
  "x-nothing",
] as const

// A tool's parameters cut to the fields one binding reads, which is all that binding answers for.
export function readFields(
  parameters: DiscoveredTool["parameters"],
  reads: readonly string[],
): DiscoveredTool["parameters"] {
  const kept = new Set(reads)
  const allOf = (parameters.allOf ?? []).flatMap((clause) => {
    const required = clause.required?.filter((key) => kept.has(key))
    // One alternative can satisfy the entire disjunction: retain all alternatives if this binding reads any.
    const anyOf = clause.anyOf?.some((part) => part.required?.some((key) => kept.has(key))) ? clause.anyOf : undefined
    return required?.length || anyOf ? [{ ...(required?.length ? { required } : {}), ...(anyOf ? { anyOf } : {}) }] : []
  })
  return {
    ...(allOf.length ? { allOf } : {}),
    properties: Object.fromEntries(Object.entries(parameters.properties ?? {}).filter(([name]) => kept.has(name))),
    required: (parameters.required ?? []).filter((name) => kept.has(name)),
  }
}

// Descriptions are prose and are deliberately not compared; no other key outside COMPARED is accepted (#15178).
const PROSE = new Set(["description"])

// The keys schemaDifferences handles structurally rather than as flat COMPARED values.
const STRUCTURAL = new Set(["required", "properties", "items", "anyOf", ...COMPARED, ...PROSE])

export function schemaDifferences(tool: unknown, sdk: unknown, path: string): string[] {
  if (typeof tool !== "object" || tool === null || typeof sdk !== "object" || sdk === null)
    return JSON.stringify(tool) === JSON.stringify(sdk)
      ? []
      : [`${path}: tool ${JSON.stringify(tool)}, SDK ${JSON.stringify(sdk)}`]
  const a = tool as Record<string, unknown>
  const b = sdk as Record<string, unknown>
  const out: string[] = []
  for (const key of COMPARED)
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key]))
      out.push(`${path}: ${key} is ${JSON.stringify(a[key])} in the tool and ${JSON.stringify(b[key])} in the SDK`)
  const required = (value: unknown): string => JSON.stringify([...((value as string[] | undefined) ?? [])].toSorted())
  if (required(a.required) !== required(b.required))
    out.push(`${path}: required is ${required(a.required)} in the tool and ${required(b.required)} in the SDK`)
  const props = (value: unknown): Record<string, unknown> => (value as Record<string, unknown> | undefined) ?? {}
  const keys = new Set([...Object.keys(props(a.properties)), ...Object.keys(props(b.properties))])
  for (const key of [...keys].toSorted())
    out.push(...schemaDifferences(props(a.properties)[key], props(b.properties)[key], `${path}.${key}`))
  if (a.items !== undefined || b.items !== undefined) out.push(...schemaDifferences(a.items, b.items, `${path}[]`))
  const variants = (value: unknown): unknown[] => (value as unknown[] | undefined) ?? []
  const conjunction = (value: unknown) =>
    variants(value)
      .map((clause) => {
        const c = clause as RequiredClause
        return JSON.stringify([required(c.required), c.anyOf?.map((branch) => required(branch.required)).toSorted()])
      })
      .toSorted()
  if (JSON.stringify(conjunction(a.allOf)) !== JSON.stringify(conjunction(b.allOf)))
    out.push(
      `${path}: allOf required constraints differ: ${JSON.stringify(conjunction(a.allOf))} vs ${JSON.stringify(conjunction(b.allOf))}`,
    )
  const [left, right] = [variants(a.anyOf), variants(b.anyOf)]
  if (left.length !== right.length)
    out.push(`${path}: ${left.length} variants in the tool and ${right.length} in the SDK`)
  else for (const [i, variant] of left.entries()) out.push(...schemaDifferences(variant, right[i], `${path}|${i}`))
  // A keyword this function does not model may still narrow the accepted set, so it is refused, never ignored (#15178).
  const unmodeled = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((key) => !STRUCTURAL.has(key))
    .toSorted()
  for (const key of unmodeled)
    out.push(
      `${path}: keyword ${key} is not modeled by the parity gate (${JSON.stringify(a[key])} vs ${JSON.stringify(b[key])}); model it or remove it`,
    )
  return out
}

export function toolProblems(discovered: readonly DiscoveredTool[], rows: readonly Row[]): string[] {
  const problems: string[] = []
  const branches = rows.flatMap((row) => row.tool.map((entry) => ({ row, entry })))
  const byName = new Map(discovered.map((tool) => [tool.name, tool]))
  for (const tool of discovered) {
    const own = branches.filter(({ entry }) => entry.name === tool.name)
    if (own.length === 0) {
      problems.push(`tool ${tool.name} has no row; add the SDK call it reaches and a tool entry naming it`)
      continue
    }
    const read = new Set(own.flatMap(({ entry }) => entry.reads))
    for (const field of Object.keys(tool.parameters.properties ?? {}))
      if (!read.has(field))
        problems.push(`tool ${tool.name} input field "${field}" is in no SDK call; add it to the call's input`)
    for (const { row, entry } of own)
      for (const field of entry.reads) {
        const projected = row.projection[field]
        const widens =
          projected?.startsWith("widens:") === true ||
          (projected !== undefined && row.projection[projected]?.startsWith("widens:") === true)
        const sdkField = projected === undefined || projected.startsWith("widens:") ? field : projected
        const path = `tool ${tool.name} (${entry.branch} -> ${row.sdk}) field ${field}`
        const sdkSchema = row.input.properties[sdkField]
        // A declared widening: the SDK takes more forms than the tool, and one of its variants is the tool's schema.
        const candidates = widens ? (sdkSchema?.anyOf ?? []) : [sdkSchema]
        const best = candidates
          .map((candidate) => schemaDifferences(tool.parameters.properties?.[field], candidate, path))
          .toSorted((a, b) => a.length - b.length)[0]
        problems.push(...(best ?? [`${path}: the SDK declares a widening with no variant`]))
        // A branch is chosen by its presence predicate, so a field it requires present is required on that branch.
        const spellings = [
          sdkField,
          ...Object.entries(row.projection)
            .filter(([, v]) => v === sdkField)
            .map(([a]) => a),
        ].toSorted()
        const group =
          tool.parameters.allOf?.some(
            (g) =>
              JSON.stringify(g.anyOf?.map((c) => (c.required?.length === 1 ? c.required[0] : null)).toSorted()) ===
              JSON.stringify(spellings),
          ) === true
        const toolRequired =
          tool.parameters.required?.includes(field) === true ||
          tool.parameters.allOf?.some((c) => c.required?.includes(field)) === true ||
          group ||
          entry.when.present.includes(sdkField)
        const sdkRequired =
          row.input.required.includes(sdkField) ||
          (entry.when.present.includes(sdkField) && row.input.formRequired?.includes(sdkField) === true)
        if (toolRequired !== sdkRequired)
          problems.push(`${path}: ${toolRequired ? "required" : "optional"} in the tool, not in ${row.sdk}`)
      }
  }
  for (const { row, entry } of branches)
    if (!isPattern(entry.name) && !byName.has(entry.name))
      problems.push(`row ${row.id} names tool ${entry.name}, which the session does not register; remove the entry`)
  return problems
}
