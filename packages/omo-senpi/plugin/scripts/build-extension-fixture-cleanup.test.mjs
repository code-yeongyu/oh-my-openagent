import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { createBuildFixture } from "./build-extension.test-support.mjs"

// Runs in the fixture's node build child: records each build root, and fails every reproduction build.
const SHARED_OK_REPRODUCTION_FAILS = [
  'import { appendFileSync, writeFileSync } from "node:fs"',
  'import { dirname } from "node:path"',
  'import { fileURLToPath } from "node:url"',
  'const rootsFile = fileURLToPath(new URL("./roots", import.meta.url))',
  "export async function buildExtension({ outputPath }) {",
  "  appendFileSync(rootsFile, `${dirname(outputPath)}\n`)",
  '  if (outputPath.includes("-reproduction-")) throw new Error("reproduction build failed")',
  '  writeFileSync(outputPath, "")',
  "  return { mainInputs: [] }",
  "}",
  "",
].join("\n")

test("file cleanup removes both build roots after the reproduction rejects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omo-build-module-"))
  try {
    await writeFile(join(dir, "build.mjs"), SHARED_OK_REPRODUCTION_FAILS)
    const fixture = createBuildFixture({ buildModule: pathToFileURL(join(dir, "build.mjs")).href })

    const shared = await fixture.sharedOutputs()
    await expect(fixture.reproductionRoot()).rejects.toThrow("reproduction build failed")
    const roots = (await readFile(join(dir, "roots"), "utf8")).split("\n").filter(Boolean)
    expect(roots).toEqual([shared.root, expect.stringContaining("omo-senpi-extension-test-reproduction-")])
    await fixture.cleanupFile()

    expect(roots.map((root) => existsSync(root))).toEqual([false, false])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
