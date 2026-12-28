/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readDistributionManifest } from "./lazycodex-version-stamp"

const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

async function packageRoot(manifest: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-distribution-"))
  roots.push(root)
  await writeFile(join(root, "package.json"), JSON.stringify(manifest))
  return root
}

// doctor prints the recorded name as "Distribution: <name>@<version>": an install through the oh-my-openagent wrapper
// runs from the oh-my-opencode payload, and must still record the package the user installed.
describe("readDistributionManifest", () => {
  test.each([
    [
      "the payload run through the oh-my-openagent wrapper",
      { OMO_DISTRIBUTION_NAME: "oh-my-openagent" },
      "oh-my-openagent",
    ],
    ["the payload run directly", {}, "oh-my-opencode"],
    ["a blank launcher name", { OMO_DISTRIBUTION_NAME: "  " }, "oh-my-opencode"],
  ])("#given %s #when the distribution is read #then it records %p", async (_case, env, expected) => {
    // given
    const root = await packageRoot({ name: "oh-my-opencode", version: "5.1.86" })

    // when
    const manifest = await readDistributionManifest(root, env)

    // then
    expect(manifest).toEqual({ name: expected, version: "5.1.86" })
  })
})
