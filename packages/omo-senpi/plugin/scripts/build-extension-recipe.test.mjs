import { afterAll, beforeAll, expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { artifactsMatch } from "./build-artifact.mjs"
import { boundBuild, BUILD_HOOK_OUTER_BOUND_MS } from "./build-extension.test-support.mjs"

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url))
const recipeFiles = [
  "build-extension-asset-sources.mjs",
  "build-extension-core.mjs",
  "build-extension-entry.mjs",
  "build-extension-locations.mjs",
  "build-extension-outputs.mjs",
  "build-extension-sdk.mjs",
  "build-extension-settings.mjs",
  "runtime-files.mjs",
  "persona-artifacts.mjs",
]
let fixture
let baseline
let restored
const changedArtifacts = []

beforeAll(async () => {
  fixture = await mkdtemp(join(repoRoot, ".build-recipe-"))
  const scripts = join(fixture, "packages", "omo-senpi", "plugin", "scripts")
  await mkdir(scripts, { recursive: true })
  await symlink(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    join(scripts, "..", "..", "node_modules"),
    "junction",
  )
  await Promise.all(
    [...recipeFiles, "build-extension.mjs", "build-artifact.mjs"].map((name) =>
      copyFile(new URL(name, import.meta.url), join(scripts, name)),
    ),
  )
  const entry = join(fixture, "entry.mjs")
  const output = join(fixture, "out", "entry.mjs")
  const driver = join(scripts, "recipe-driver.mjs")
  await writeFile(entry, "export const value = 1\n")
  await writeFile(
    driver,
    `import { buildEntry } from "./build-extension-entry.mjs"
export async function buildExtension({ entry, output }) {
  await buildEntry(entry, output, {})
  return {}
}
`,
  )
  const build = () =>
    boundBuild(
      "recipe freshness control",
      join(fixture, "out"),
      { entry, output },
      {
        buildModule: pathToFileURL(driver).href,
      },
    )
  await build()
  baseline = await readFile(output, "utf8")
  for (const name of recipeFiles) {
    const path = join(scripts, name)
    const original = await readFile(path, "utf8")
    try {
      await writeFile(path, original + "\n// recipe source control\n")
      await build()
      changedArtifacts.push(await readFile(output, "utf8"))
    } finally {
      await writeFile(path, original)
    }
  }
  await build()
  restored = await readFile(output, "utf8")
}, BUILD_HOOK_OUTER_BOUND_MS)

afterAll(async () => {
  if (fixture !== undefined) await rm(fixture, { recursive: true, force: true })
})

test("every recipe source invalidates freshness even when the emitted body is unchanged", () => {
  expect(changedArtifacts).toHaveLength(recipeFiles.length)
  expect(artifactsMatch(baseline, baseline)).toBe(true)
  for (const changed of changedArtifacts) {
    expect(changed.split("\n").slice(1).join("\n")).toBe(baseline.split("\n").slice(1).join("\n"))
    expect(artifactsMatch(baseline, changed)).toBe(false)
  }
  expect(artifactsMatch(baseline, restored)).toBe(true)
})
