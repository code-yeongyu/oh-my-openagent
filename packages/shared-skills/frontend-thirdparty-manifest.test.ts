import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { designOriginals, thirdPartyRelativePaths } from "./scripts/frontend-refs-manifest.mjs"

const repoRoot = join(import.meta.dir, "..", "..")
const frontendSkillRel = "packages/shared-skills/skills/frontend"
const frontendGitignorePath = join(repoRoot, frontendSkillRel, ".gitignore")

function trackedFrontendReferenceFiles(): string[] {
  const output = execFileSync("git", ["ls-files", `${frontendSkillRel}/references/`], {
    cwd: repoRoot,
    encoding: "utf8",
  })
  return output
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.replace(`${frontendSkillRel}/`, ""))
}

describe("frontend third-party manifest partition", () => {
  const tracked = new Set(trackedFrontendReferenceFiles())
  const thirdParty: string[] = thirdPartyRelativePaths()
  const keptDesign: string[] = (designOriginals as string[]).map((name) => `references/design/${name}`)

  test("removes every third-party-derived file from the committed tree", () => {
    // then no third-party file derived from a submodule stays tracked
    const stillTracked = thirdParty.filter((relPath) => tracked.has(relPath))
    expect(stillTracked).toEqual([])
  })

  test("keeps every project-original design file tracked", () => {
    // then each section-4 project-original design file is still committed
    for (const relPath of keptDesign) {
      expect(tracked.has(relPath)).toBe(true)
    }
  })

  test("unignores every project-original design file", () => {
    // then future original design docs cannot drift out of the committed tree
    const gitignore = readFileSync(frontendGitignorePath, "utf8")
    for (const name of designOriginals as string[]) {
      expect(gitignore).toContain(`!references/design/${name}`)
    }
  })

  test("no ui-ux-db file is tracked or materialized", () => {
    // then ui-ux-db has been removed completely
    const trackedUiUxDb = [...tracked].filter((relPath) => relPath.startsWith("references/ui-ux-db/"))
    const manifestUiUxDb = thirdParty.filter((relPath) => relPath.startsWith("references/ui-ux-db/"))
    expect(trackedUiUxDb).toEqual([])
    expect(manifestUiUxDb).toEqual([])
  })

  test("no designpowers vendor file is committed", () => {
    // then the materialized designpowers corpus is submodule-sourced, never committed
    const trackedDesignpowersVendor = [...tracked].filter((relPath) =>
      relPath.startsWith("references/designpowers/vendor/"),
    )
    expect(trackedDesignpowersVendor).toEqual([])
  })

  test("third-party manifest covers design brand, taste-skill, and designpowers", () => {
    // given the manifest partition
    const designCount = thirdParty.filter((relPath) => relPath.startsWith("references/design/")).length
    const designpowersCount = thirdParty.filter((relPath) =>
      relPath.startsWith("references/designpowers/vendor/"),
    ).length
    // then each reference family is represented (152 open-design + 2 taste-skill = 154)
    expect(designCount).toBeGreaterThanOrEqual(154)
    expect(designpowersCount).toBeGreaterThanOrEqual(38)
  })
})
