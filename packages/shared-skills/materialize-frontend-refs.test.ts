import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFrontmatter } from "@oh-my-opencode/utils"
import { isSkillMarkdownSourcePath, materializeFrontendRefs } from "./scripts/materialize-frontend-refs.mjs"
import {
  brandStems,
  designpowersThirdPartyRelativePaths,
  tasteSkillFiles,
  thirdPartyRelativePaths,
  upstreamsRoot,
} from "./scripts/frontend-refs-manifest.mjs"

type SkillFrontmatter = {
  readonly name?: unknown
  readonly description?: unknown
}

describe("materialize-frontend-refs", () => {
  // Materialize into a private root: the checkout's shipped references are read concurrently by
  // other test files (script/package-layout.test.ts packs them), so this suite must never
  // delete and rewrite them.
  const materializeRoot = mkdtempSync(join(tmpdir(), "omo-frontend-refs-"))
  afterAll(() => rmSync(materializeRoot, { recursive: true, force: true }))
  const result = materializeFrontendRefs({ strict: false, targetRoot: materializeRoot })

  test("materializes the full third-party reference set when submodules are present", () => {
    // given the upstream submodules are initialized in this checkout
    if (result.skipped) return
    // then every manifest target lands on disk
    for (const relPath of thirdPartyRelativePaths()) {
      expect(existsSync(join(materializeRoot, relPath))).toBe(true)
    }
  })

  test("reproduces every brand design file and taste-skill file without ui-ux-db", () => {
    if (result.skipped) return
    // then all 152 brand/style files and both taste-skill v2.6.0 files exist
    for (const brand of brandStems as string[]) {
      expect(existsSync(join(materializeRoot, "references", "design", `${brand}.md`))).toBe(true)
    }
    for (const fileName of Object.keys(tasteSkillFiles)) {
      expect(existsSync(join(materializeRoot, "references", "design", fileName))).toBe(true)
    }
    expect(existsSync(join(materializeRoot, "references", "ui-ux-db"))).toBe(false)
  })

  test("materializes the designpowers reference corpus", () => {
    if (result.skipped) return
    for (const relPath of designpowersThirdPartyRelativePaths()) {
      expect(existsSync(join(materializeRoot, relPath))).toBe(true)
    }
  })

  test("materialized designpowers skills have YAML-safe frontmatter", async () => {
    if (result.skipped) return
    const failures: string[] = []
    for (const relPath of designpowersThirdPartyRelativePaths()) {
      if (!relPath.endsWith("/reference.md")) continue
      const content = await Bun.file(join(materializeRoot, relPath)).text()
      const parsed = parseFrontmatter<SkillFrontmatter>(content)
      if (!parsed.hadFrontmatter || parsed.parseError) {
        failures.push(`${relPath}: invalid frontmatter`)
        continue
      }
      if (typeof parsed.data.name !== "string" || typeof parsed.data.description !== "string") {
        failures.push(`${relPath}: missing skill metadata`)
      }
    }
    expect(failures).toEqual([])
  })

  test("materializes designpowers skills as references instead of nested skill entrypoints", () => {
    if (result.skipped) return
    const referencePaths = designpowersThirdPartyRelativePaths().filter((relPath) => relPath.endsWith("/reference.md"))
    const nestedSkillPaths = designpowersThirdPartyRelativePaths().filter((relPath) => relPath.endsWith("/SKILL.md"))

    expect(referencePaths).toHaveLength(27)
    expect(nestedSkillPaths).toEqual([])
    for (const relPath of referencePaths) {
      expect(existsSync(join(materializeRoot, relPath))).toBe(true)
    }
  })

  test("recognizes upstream skill sources across platform path separators", () => {
    expect(isSkillMarkdownSourcePath("skills/design-review/SKILL.md")).toBe(true)
    expect(isSkillMarkdownSourcePath("skills\\design-review\\SKILL.md")).toBe(true)
    expect(isSkillMarkdownSourcePath("skills/design-review/reference.md")).toBe(false)
  })

  test("materializes every taste-skill file byte-identical to its upstream source", () => {
    if (result.skipped) return
    // given the taste-skill v2.6.0 skill files (taste-skill + taste-copywriting)
    for (const [fileName, source] of Object.entries(tasteSkillFiles)) {
      const upstream = readFileSync(join(upstreamsRoot, "taste-skill", source), "utf8")
      const materialized = readFileSync(join(materializeRoot, "references", "design", fileName), "utf8")
      expect(materialized).toBe(upstream)
    }
  })

  test("materialized brand reference is byte-identical to its upstream source", () => {
    if (result.skipped) return
    const upstream = readFileSync(join(upstreamsRoot, "open-design", "design-systems", "apple", "DESIGN.md"), "utf8")
    const materialized = readFileSync(join(materializeRoot, "references", "design", "apple.md"), "utf8")
    expect(materialized).toBe(upstream)
  })

  test("missing submodule is a soft skip in non-strict mode", () => {
    // then a non-strict run always returns a structured result, never throws
    expect(typeof result.skipped).toBe("boolean")
  })
})
