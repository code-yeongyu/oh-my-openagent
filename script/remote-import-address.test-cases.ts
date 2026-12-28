import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { checkImports } from "./remote-import-guard-check"
import { createResolver } from "./remote-import-guard-resolve"
import { scanRepository } from "./remote-import-guard-scan"
import { ADDRESS_PURITY_OFFENDERS, ADDRESS_PURITY_RULES, addressPurityGrowth } from "./address-purity-rules"
import { asRecord, usesOf, repoFacts, REPO_ROOT } from "./remote-import-guard.fixture"

describe("address purity (#14943 T1a, design section 5)", () => {
  test("#given every entry and adapter #then only the listed ones still hold a ladder, a locator or a device lookup", () => {
    // An architecture contract: a new holder fails here, and a removed one must leave ADDRESS_PURITY_OFFENDERS in the same PR.
    const repo = checkImports(repoFacts, createResolver(REPO_ROOT), ADDRESS_PURITY_RULES)
    expect(asRecord(repo.s2)).toEqual(usesOf(ADDRESS_PURITY_OFFENDERS))
    expect(addressPurityGrowth(ADDRESS_PURITY_OFFENDERS)).toEqual([])
  })

  test("#given a holder added past T1a's baseline #then it fails unless it carries the LEAD's recorded approval", () => {
    // A security architecture contract: the list cannot grow silently; every +1 names who approved it and what removes it.
    const baseline = { "a.ts": ["resolveDevice"] }
    const approval = { by: "LEAD", on: "2026-11-30", ruling: "one exception", tracking: "issue #1, deliverable 4" }
    const listed = { uses: ["resolveDevice"], removedBy: "deliverable 4" }
    expect(addressPurityGrowth({ "a.ts": listed }, baseline)).toEqual([])
    expect(addressPurityGrowth({ "a.ts": listed, "b.ts": { ...listed, approval } }, baseline)).toEqual([])
    expect(addressPurityGrowth({ "a.ts": listed, "b.ts": listed }, baseline)).toEqual([
      "b.ts is a new holder (resolveDevice) with no recorded approval; resolve through devices.resolve",
    ])
    expect(
      addressPurityGrowth({ "b.ts": { ...listed, approval: { ...approval, tracking: "" } } }, baseline),
    ).toHaveLength(1)
    expect(addressPurityGrowth({ "a.ts": { ...listed, uses: ["resolveDevice", "matchThread"] } }, baseline)).toEqual([
      "a.ts gained matchThread with no recorded approval",
    ])
  })

  test("#given an adapter that imports the ladder directly or through a barrel #then it is named; the address core is not", () => {
    const root = mkdtempSync(join(tmpdir(), "address-purity-"))
    try {
      const thread = "packages/omo-senpi/src/components/thread"
      const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      put("packages/omo-senpi/package.json", '{"name":"@oh-my-opencode/omo-senpi"}')
      put(`${thread}/address/resolve.ts`, "export const resolveAddress = () => 1\n")
      put(
        `${thread}/address/contract.ts`,
        'import { resolveAddress } from "./resolve.ts"\nexport const resolve = () => resolveAddress()\n',
      )
      put(`${thread}/barrel.ts`, 'export { resolveAddress } from "./address/resolve.ts"\n')
      put(`${thread}/tools.ts`, 'import { resolveAddress } from "./barrel.ts"\nresolveAddress()\n')
      put(`${thread}/sdk.ts`, 'import { resolve } from "./address/contract.ts"\nresolve()\n')
      execFileSync("git", ["init", "-q"], { cwd: root })
      execFileSync("git", ["add", "packages"], { cwd: root })
      const found = checkImports(scanRepository(root), createResolver(root), ADDRESS_PURITY_RULES)
      expect(asRecord(found.s2)).toEqual({
        [`${thread}/barrel.ts`]: ["resolveAddress"],
        [`${thread}/tools.ts`]: ["resolveAddress"],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
