import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { removeStaleSelfPackageTests } from "./remove-stale-self-package-tests"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe("removeStaleSelfPackageTests", () => {
  test("#given package-local self-package tests #when cleanup runs #then only stale self copies are removed", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-stale-self-package-"))
    tempDirs.push(root)
    const staleOpenCode = join(root, "packages", "adapter-a", "node_modules", "oh-my-opencode")
    const staleOpenAgent = join(root, "packages", "adapter-b", "node_modules", "oh-my-openagent")
    const unrelated = join(root, "packages", "adapter-b", "node_modules", "unrelated-package")
    await Promise.all([writeFixture(staleOpenCode), writeFixture(staleOpenAgent), writeFixture(unrelated)])

    // when
    const removed = await removeStaleSelfPackageTests(root)

    // then
    expect(removed).toEqual([
      "packages/adapter-a/node_modules/oh-my-opencode",
      "packages/adapter-b/node_modules/oh-my-openagent",
    ])
    await expectPathMissing(staleOpenCode)
    await expectPathMissing(staleOpenAgent)
    expect((await stat(unrelated)).isDirectory()).toBe(true)
  })

  test("#given root and Senpi CI jobs #when steps are ordered #then stale self tests are removed before each suite", async () => {
    // given
    const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")

    const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { steps: { name?: string }[] }> }).jobs
    const suites: Record<string, string> = {
      "test-windows-1": "Run root test shard 1a with Windows telemetry",
      "test-windows-2": "Run root test shard 2a with Windows telemetry",
      "test-linux": "Run omo-opencode tests",
      "senpi-tests-windows": "Run Senpi compatibility tests with Windows telemetry",
      "senpi-tests-linux": "Run Senpi compatibility tests",
      "web-doc-tests": "Run the root tests that read docs and web files",
    }

    // when
    const order = Object.entries(suites).map(([id, testStep]) => {
      const names = (jobs[id]?.steps ?? []).map((step) => step.name)
      return {
        id,
        install: names.indexOf("Install dependencies"),
        cleanup: names.indexOf("Remove stale self-package test copies"),
        test: names.indexOf(testStep),
      }
    })

    // then
    for (const job of order) {
      expect(job.install, job.id).toBeGreaterThanOrEqual(0)
      expect(job.cleanup, job.id).toBeGreaterThan(job.install)
      expect(job.test, job.id).toBeGreaterThan(job.cleanup)
    }
    expect(workflow.match(/run: bun run script\/remove-stale-self-package-tests\.ts/g)).toHaveLength(order.length)
  })
})

async function writeFixture(path: string): Promise<void> {
  await mkdir(join(path, "src"), { recursive: true })
  await writeFile(join(path, "src", "stale.test.ts"), "test('stale', () => {})\n")
}

async function expectPathMissing(path: string): Promise<void> {
  try {
    await stat(path)
    throw new Error(`expected path to be missing: ${path}`)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
}
