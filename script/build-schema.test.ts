import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOmoJsonSchema } from "./build-omo-schema-document"
import { createOhMyOpenCodeJsonSchema } from "./build-schema-document"

const scratch = mkdtempSync(join(tmpdir(), "build-schema-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

// Runs a schema generator the way the root build (no argument) or the release stamp (`assets`) runs it, in an empty
// working directory, and returns that directory.
function generate(script: string, name: string, args: readonly string[]): string {
  const cwd = join(scratch, name)
  mkdirSync(cwd)
  const result = spawnSync("bun", [join(import.meta.dir, script), ...args], { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`${script} ${args.join(" ")} failed: ${result.stderr}`)
  return cwd
}

const omoSchemaText = () => JSON.stringify(createOmoJsonSchema(), null, 2)
const legacySchemaText = () => JSON.stringify(createOhMyOpenCodeJsonSchema(), null, 2)

describe("schema generators' output paths (#13256)", () => {
  test("#given the root build #when build-schema.ts runs without an argument #then it writes under dist and never into assets", () => {
    const cwd = generate("build-schema.ts", "build", [])

    expect(readFileSync(join(cwd, "dist", "omo.schema.json"), "utf8")).toBe(omoSchemaText())
    expect(readFileSync(join(cwd, "dist", "oh-my-opencode.schema.json"), "utf8")).toBe(legacySchemaText())
    expect(existsSync(join(cwd, "assets"))).toBe(false)
  })

  test("#given the root build #when build-omo-schema.ts runs without an argument #then it writes under dist and never into assets", () => {
    const cwd = generate("build-omo-schema.ts", "build-omo", [])

    expect(readFileSync(join(cwd, "dist", "omo.schema.json"), "utf8")).toBe(omoSchemaText())
    expect(existsSync(join(cwd, "assets"))).toBe(false)
  })

  test("#given the release stamp #when build-schema.ts runs with assets #then both committed schemas are written there and the npm export stays in dist", () => {
    const cwd = generate("build-schema.ts", "release", ["assets"])

    expect(readFileSync(join(cwd, "assets", "omo.schema.json"), "utf8")).toBe(omoSchemaText())
    expect(readFileSync(join(cwd, "assets", "oh-my-opencode.schema.json"), "utf8")).toBe(legacySchemaText())
    expect(readFileSync(join(cwd, "dist", "oh-my-opencode.schema.json"), "utf8")).toBe(legacySchemaText())
  })
})

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
}

describe("build-schema-document", () => {
  test("generates schema with skills property", () => {
    // given
    const expectedDraft = "http://json-schema.org/draft-07/schema#"

    // when
    const schema = createOhMyOpenCodeJsonSchema()

    // then
    expect(schema.$schema).toBe(expectedDraft)
    expect(schema.title).toBe("Oh My OpenCode Configuration")
    expect(isRecord(schema.properties)).toBe(true)
    const properties = isRecord(schema.properties) ? schema.properties : {}
    expect(properties.skills).toBeDefined()
  })
})
