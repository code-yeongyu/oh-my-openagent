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
})
