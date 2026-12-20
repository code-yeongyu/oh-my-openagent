import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { codexUltraworkPromptVariants, ultraworkPromptVariants } from "./index"

describe("ultrawork prompt variants", () => {
  test("#given package surface #when inspected #then OpenCode and Codex ultrawork variants are exported", () => {
    // given
    const codexPromptPath = "packages/prompts-core/prompts/ultrawork/codex.md"

    // when
    const ultraworkVariantNames = Object.keys(ultraworkPromptVariants)
    const codexVariant = codexUltraworkPromptVariants.codex

    // then
    expect(ultraworkVariantNames).toEqual(["planner", "gpt", "gemini", "glm", "default"])
    for (const [name, variant] of Object.entries(ultraworkPromptVariants)) {
      const path = `packages/prompts-core/prompts/ultrawork/${name}.md`
      expect(variant.filePath).toBe(path)
      expect(variant.content).toBe(readFileSync(path, "utf8"))
    }
    expect(codexVariant.kind).toBe("bundled")
    expect(codexVariant.filePath).toBe(codexPromptPath)
    expect(codexVariant.content).toBe(readFileSync(codexPromptPath, "utf8"))
  })
})
