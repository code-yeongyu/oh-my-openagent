import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { type ParseError, parse } from "jsonc-parser"
import { z } from "zod"
import { OmoConfigSchema } from "../packages/omo-config-core/src/schema"
import { createOmoJsonSchema } from "../script/build-omo-schema-document"

const REPO_ROOT = join(import.meta.dir, "..")
const DOC_PATH = join(REPO_ROOT, "docs", "reference", "omo-json.md")
const EXAMPLES_DIR = join(REPO_ROOT, "docs", "examples")

function extractSchemaExample(markdown: string): unknown {
  const fences = markdown.match(/```json\n([\s\S]*?)```/g) ?? []
  for (const fence of fences) {
    const body = fence.replace(/```json\n/, "").replace(/```$/, "")
    if (body.includes('"$schema"')) return JSON.parse(body)
  }
  throw new Error("no $schema-bearing json example found in omo-json.md")
}

// The committed assets/omo.schema.json describes the last release and only the release writes it (#13256), so a pull
// request checks the generator instead: its output loads as a JSON Schema and the shipped example configs validate.
// The release-state PR alone compares the committed bytes with a fresh run (ci.yml "Verify release-written schema
// artifacts").
describe("omo schema freshness", () => {
  test("#given every example config under docs/examples #when validated by the generated schema #then each one passes", () => {
    // given
    const validator = z.fromJSONSchema(createOmoJsonSchema() as Parameters<typeof z.fromJSONSchema>[0])
    const examples = readdirSync(EXAMPLES_DIR).filter((name) => name.endsWith(".jsonc"))

    // when
    const failures = examples.flatMap((name) => {
      const errors: ParseError[] = []
      const config: unknown = parse(readFileSync(join(EXAMPLES_DIR, name), "utf-8"), errors, {
        allowTrailingComma: true,
      })
      if (errors.length > 0) return [`${name}: not JSONC`]
      const result = validator.safeParse(config)
      return result.success ? [] : [`${name}: ${result.error.message}`]
    })

    // then
    expect(examples.length).toBeGreaterThan(0)
    expect(failures).toEqual([])
  })

  test("#given the docs example omo.json #when parsed by OmoConfigSchema #then it validates", () => {
    // given
    const example = extractSchemaExample(readFileSync(DOC_PATH, "utf-8"))

    // when
    const result = OmoConfigSchema.safeParse(example)

    // then
    expect(result.success).toBe(true)
    if (!result.success) throw new Error(result.error.message)
  })

  test("#given the docs example #when read #then it points at the documented dev-branch schema URL", () => {
    // given
    const example = extractSchemaExample(readFileSync(DOC_PATH, "utf-8")) as { readonly $schema?: string }

    // when
    const schemaUrl = example.$schema

    // then
    expect(schemaUrl).toBe("https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json")
  })
})
