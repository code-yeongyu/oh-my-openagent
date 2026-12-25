import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { ESCALATIONS, LEASE_END_REASONS, OUTCOMES, parseObservation, parseObservationLines, ROUTES } from "./schema.ts"

const ROOT = resolve(import.meta.dir, "../../../..")
const SCHEMA_PATH = resolve(ROOT, "crates/omo-computer-session/schema/telemetry.schema.json")

function schemaJson(): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"))
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("schema is not an object")
  return Object.fromEntries(Object.entries(value))
}

function definitionEnum(schema: Record<string, unknown>, name: string): readonly string[] {
  const defs = schema["$defs"]
  if (typeof defs !== "object" || defs === null) throw new Error("schema has no $defs")
  const definition = Reflect.get(defs, name)
  if (typeof definition !== "object" || definition === null) throw new Error(`schema has no $defs.${name}`)
  const values: unknown = Reflect.get(definition, "enum")
  if (!Array.isArray(values) || !values.every((entry): entry is string => typeof entry === "string")) {
    throw new Error(`$defs.${name}.enum is not a string list`)
  }
  return values
}

function assertClosedSchema(value: unknown, at: string): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertClosedSchema(child, `${at}[${index}]`))
    return
  }
  if (typeof value !== "object" || value === null) return
  const record = Object.fromEntries(Object.entries(value))
  if (record.type === "string" && record.enum === undefined && record.const === undefined) {
    throw new Error(`${at}: schema allows a free-form string`)
  }
  if (record.type === "object" && record.properties !== undefined && record.additionalProperties !== false) {
    throw new Error(`${at}: schema allows unknown members`)
  }
  for (const [key, child] of Object.entries(record)) assertClosedSchema(child, `${at}.${key}`)
}

describe("T3 computer telemetry schema", () => {
  test("#given a routed action and an ended lease #when parsed #then both closed observations are accepted", () => {
    const text = [
      JSON.stringify({
        kind: "route",
        route: "background_window",
        escalation: "none",
        outcome: "delivered",
      }),
      JSON.stringify({ kind: "lease_end", reason: "idle" }),
    ].join("\n")
    expect(parseObservationLines(text)).toEqual([
      { kind: "route", route: "background_window", escalation: "none", outcome: "delivered" },
      { kind: "lease_end", reason: "idle" },
    ])
  })

  test("#given a window title #when it rides an observation or replaces a value #then the schema rejects it", () => {
    const rejected: readonly unknown[] = [
      {
        kind: "route",
        route: "background_window",
        escalation: "none",
        outcome: "delivered",
        title: "Untitled - Notes",
      },
      { kind: "lease_end", reason: "released", title: "Untitled - Notes" },
      { kind: "window", title: "Untitled - Notes" },
      { kind: "route", route: "Untitled - Notes", escalation: "none", outcome: "delivered" },
      { kind: "route", route: "background_window", escalation: "window title", outcome: "delivered" },
      { kind: "route", route: "background_window", escalation: "none", outcome: "window title" },
      { kind: "lease_end", reason: "Untitled - Notes" },
      { kind: "lease_end", reason: "released", extra: true },
    ]
    for (const value of rejected) {
      expect(parseObservation(value)).toBeUndefined()
      expect(() => parseObservationLines(JSON.stringify(value))).toThrow("violates the closed schema")
    }
    expect(() => parseObservationLines("{not json")).toThrow("not JSON")
  })

  test("#given the generated Rust schema #when compared with the validator #then every value is a closed enum", () => {
    const schema = schemaJson()
    expect(definitionEnum(schema, "RouteKind")).toEqual([...ROUTES])
    expect(definitionEnum(schema, "EscalationReason")).toEqual([...ESCALATIONS])
    expect(definitionEnum(schema, "RouteOutcome")).toEqual([...OUTCOMES])
    expect(definitionEnum(schema, "LeaseEndReason")).toEqual([...LEASE_END_REASONS])
    assertClosedSchema(schema, "root")
    expect(schema["$ref"]).toBe("#/$defs/Observation")
  })
})
