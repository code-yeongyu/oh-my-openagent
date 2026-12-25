import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  listUltraworkVariants,
  loadUltraworkPrompt,
  ultraworkPromptSha256,
  verifyStagedMatchesSource,
} from "../src/prompts/ultrawork-prompts.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_DEFAULT = join(HERE, "../../prompts-core/prompts/ultrawork/default.md")

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

describe("ultrawork prompt loader", () => {
  describe("#given the default variant #when loadUltraworkPrompt() is called #then it loads a non-empty prompt", () => {
    test("default variant loads non-empty and equals the explicit default", () => {
      const prompt = loadUltraworkPrompt()

      expect(prompt.length).toBeGreaterThan(0)
      expect(loadUltraworkPrompt("default")).toBe(prompt)
      expect(loadUltraworkPrompt("planner").length).toBeGreaterThan(0)
    })
  })

  describe("#given the repo source default.md #when ultraworkPromptSha256('default') is computed #then it matches the repo file sha256", () => {
    test("loader sha256 matches repo source file sha256", () => {
      const expected = sha256OfFile(REPO_DEFAULT)

      expect(ultraworkPromptSha256("default")).toBe(expected)
      expect(createHash("sha256").update(loadUltraworkPrompt("default")).digest("hex")).toBe(expected)
    })
  })

  describe("#given the codex variant #when it is requested #then it maps to the default variant", () => {
    test("codex variant resolves to default", () => {
      expect(loadUltraworkPrompt("codex")).toBe(loadUltraworkPrompt("default"))
      expect(ultraworkPromptSha256("codex")).toBe(ultraworkPromptSha256("default"))
    })
  })

  describe("#given a variant missing from both staged and repo assets #when load and sha run #then both throw a clear missing-prompt error", () => {
    test("missing variant throws instead of serving a truncated fallback", () => {
      expect(() => loadUltraworkPrompt("definitely-missing-variant")).toThrow(/ultrawork prompt "definitely-missing-variant" not found/)
      expect(() => loadUltraworkPrompt("definitely-missing-variant")).toThrow(/build-assets\.ts/)
      expect(() => ultraworkPromptSha256("definitely-missing-variant")).toThrow(/not found/)
    })
  })

  describe("#given the staged and repo prompt directories #when listUltraworkVariants() is called #then it includes default and planner", () => {
    test("variant list includes default and planner and excludes codex", () => {
      const variants = listUltraworkVariants()

      expect(variants).toContain("default")
      expect(variants).toContain("planner")
      expect(variants).not.toContain("codex")
    })
  })

  describe("#given staged assets built from the repo source #when verifyStagedMatchesSource() runs #then staged hashes match the source", () => {
    test("staged ultrawork prompts match repo source hashes", () => {
      const result = verifyStagedMatchesSource()

      expect(result.mismatches).toEqual([])
      expect(result.ok).toBe(true)
    })
  })
})
