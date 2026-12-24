/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updateReleaseProofContract } from "./update-release-proof-contract"

const REPO = join(import.meta.dir, "..")
const FILES = [
  ".github/scripts/release-push-proof.mjs",
  ".github/scripts/release-platform-advisory.mjs",
  ".github/scripts/release-proof-contract.json",
  ".github/workflows/ci.yml",
]
const roots: string[] = []

function copyOfRepoContract(): string {
  const root = mkdtempSync(join(tmpdir(), "release-proof-contract-"))
  roots.push(root)
  for (const file of FILES) cpSync(join(REPO, file), join(root, file), { recursive: true })
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("#given the committed ci.yml and release proof contract", () => {
  test("#when the contract is regenerated #then it is byte-identical to the reviewed one", async () => {
    // given
    const root = copyOfRepoContract()
    const contractPath = join(root, ".github/scripts/release-proof-contract.json")
    const committed = readFileSync(contractPath, "utf8")

    // when
    await updateReleaseProofContract(root)

    // then
    expect(readFileSync(contractPath, "utf8")).toBe(committed)
  })

  test("#when an allowed skip names a job ci.yml no longer declares #then the update fails and writes nothing", async () => {
    // given
    const root = copyOfRepoContract()
    const contractPath = join(root, ".github/scripts/release-proof-contract.json")
    const contract = JSON.parse(readFileSync(contractPath, "utf8"))
    contract.allowedSkips = [...(contract.allowedSkips ?? []), { job: "retired-job", reason: "test" }]
    const stale = `${JSON.stringify(contract, null, 2)}\n`
    writeFileSync(contractPath, stale)

    // when
    const update = updateReleaseProofContract(root)

    // then
    await expect(update).rejects.toThrow("allowedSkips names job retired-job")
    expect(readFileSync(contractPath, "utf8")).toBe(stale)
  })

  // A push run reports such a step as skipped in the other parts, and the release proof refuses a skip nobody allowed.
  test("#when a step runs for one matrix part only #then every other part lists it as an allowed skip", () => {
    // given
    const { jobs } = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, { strategy?: { matrix?: { part?: string[] } }; steps?: { name?: string; if?: string }[] }>
    }
    const { allowedSkips } = JSON.parse(readFileSync(join(REPO, ".github/scripts/release-proof-contract.json"), "utf8"))

    // when
    const skipped = Object.entries(jobs).flatMap(([id, job]) =>
      (job.steps ?? []).flatMap((step) => {
        const only = /^matrix\.part == '(\w+)'$/.exec(step.if ?? "")?.[1]
        const others = only === undefined ? [] : (job.strategy?.matrix?.part ?? []).filter((part) => part !== only)
        return others.map((part) => `${id} (${part}): ${step.name}`)
      }),
    )
    const allowed = allowedSkips.flatMap((entry: { job: string; steps?: string[] }) =>
      (entry.steps ?? []).map((step) => `${entry.job}: ${step}`),
    )

    // then
    expect(skipped).toContain("test-windows-2 (b): Build the Rust targets the script tests use")
    expect(skipped.filter((step) => !allowed.includes(step))).toEqual([])
  })
})
