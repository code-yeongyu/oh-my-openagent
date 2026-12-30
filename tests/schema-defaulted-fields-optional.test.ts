import { describe, expect, test } from "bun:test"
import { createOmoJsonSchema } from "../script/build-omo-schema-document"
import { createOhMyOpenCodeJsonSchema } from "../script/build-schema-document"

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Every `required` name whose property schema declares a default, as `<path>:<name>`. */
function requiredWithDefault(node: unknown, path: string, found: string[]): string[] {
  if (Array.isArray(node)) {
    node.forEach((child, index) => requiredWithDefault(child, `${path}/${index}`, found))
    return found
  }
  if (!isRecord(node)) return found
  const properties = node.properties
  if (Array.isArray(node.required) && isRecord(properties)) {
    for (const name of node.required) {
      const property = typeof name === "string" ? properties[name] : undefined
      if (isRecord(property) && "default" in property) found.push(`${path || "/"}:${String(name)}`)
    }
  }
  for (const [key, child] of Object.entries(node)) requiredWithDefault(child, `${path}/${key}`, found)
  return found
}

// The generators' output, not the committed assets/*.schema.json: those describe the last release (#13256).
describe("generated config schemas leave defaulted fields optional (#6445)", () => {
  for (const [file, generate] of [
    ["omo.schema.json", createOmoJsonSchema],
    ["oh-my-opencode.schema.json", createOhMyOpenCodeJsonSchema],
  ] as const) {
    test(`#given the generated ${file} #when every required name is checked #then none of them has a schema default`, () => {
      // given
      const schema: unknown = generate()

      // when
      const offenders = requiredWithDefault(schema, "", [])

      // then
      expect(offenders).toEqual([])
    })
  }
})
