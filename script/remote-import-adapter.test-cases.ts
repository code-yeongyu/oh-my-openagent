import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { checkAdapterImports, offenderGrowth } from "./remote-import-guard-adapter"
import { offenderBaseProblems, probeBase, repoGit } from "./sdk-parity/base-probe"
import { createResolver } from "./remote-import-guard-resolve"
import { ADAPTER_RULES, ADAPTER_OFFENDERS } from "./remote-import-guard-rules"
import { scanRepository } from "./remote-import-guard-scan"
import { usesOf, repoFacts, REPO_ROOT } from "./remote-import-guard.fixture"

describe("adapter import family A (#14943 design 7.5)", () => {
  test("#given every adapter of both editions #then the layers it reaches are exactly its offender row (the list only shrinks)", () => {
    // An architecture contract: a new reach fails here, and a removed one must leave ADAPTER_OFFENDERS in the same PR.
    const found = checkAdapterImports(repoFacts, createResolver(REPO_ROOT), ADAPTER_RULES)
    expect(Object.fromEntries(found)).toEqual(usesOf(ADAPTER_OFFENDERS))
  })

  test("#given a layer whose code moved #then a base row naming it also admits the new layer, and nothing else does", () => {
    const base = { "a.ts": { uses: ["old/", "L1"] } }
    expect(offenderGrowth(base, { "a.ts": { uses: ["new/", "L1"] } }, { "old/": "new/" })).toEqual([])
    expect(offenderGrowth(base, { "a.ts": { uses: ["new/", "old/"] } }, { "old/": "new/" })).toEqual([])
    expect(offenderGrowth(base, { "a.ts": { uses: ["new/", "L2"] } }, { "old/": "new/" })).toEqual([
      "a.ts gained L2, which the merge base's record does not list; route it through the SDK",
    ])
    expect(offenderGrowth(base, { "a.ts": { uses: ["new/"] } })).toEqual([
      "a.ts gained new/, which the merge base's record does not list; route it through the SDK",
    ])
  })

  test("#given a record that drops a reach #then it passes; one that adds a file or a layer #then each is named", () => {
    const base = { "a.ts": { uses: ["L1", "L2"] }, "b.ts": { uses: ["L1"] } }
    expect(offenderGrowth(base, { "a.ts": { uses: ["L1"] } })).toEqual([])
    expect(offenderGrowth(base, { "a.ts": { uses: ["L1", "L3"] }, "c.ts": { uses: ["L1"] } })).toEqual([
      "a.ts gained L3, which the merge base's record does not list; route it through the SDK",
      "c.ts is a new adapter offender (L1); route it through the SDK instead",
    ])
  })

  test("#given an adapter that imports the delivery pipeline, directly or through a helper #then the reach is named, and the walk stops at the SDK entry", () => {
    const root = mkdtempSync(join(tmpdir(), "adapter-guard-"))
    try {
      const thread = "packages/omo-senpi/src/components/thread"
      const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      put("packages/omo-senpi/package.json", '{"name":"@oh-my-opencode/omo-senpi"}')
      put(`${thread}/gateway/pipeline.ts`, "export const deliver = () => 1\n")
      put(`${thread}/sdk.ts`, 'import { deliver } from "./gateway/pipeline.ts"\nexport const sdk = { deliver }\n')
      put(`${thread}/helper.ts`, 'export { deliver } from "./gateway/pipeline.ts"\n')
      put(
        `${thread}/tools.ts`,
        'import { deliver } from "./helper.ts"\nimport { sdk } from "./sdk.ts"\nimport "node:net"\n',
      )
      put(`${thread}/tools/extension-tools.ts`, 'import { sdk } from "../sdk.ts"\n')
      put(
        "packages/omo-native/sdk.ts",
        `import { deliver } from "../omo-senpi/src/components/thread/gateway/pipeline.ts"
export const createOmoSdk = () => ({ deliver })
`,
      )
      put(
        "packages/omo-native/remote-endpoints.ts",
        'import { createOmoSdk } from "./sdk.ts"\nexport const endpoint = createOmoSdk()\n',
      )
      execFileSync("git", ["init", "-q"], { cwd: root })
      execFileSync("git", ["add", "packages"], { cwd: root })
      const found = checkAdapterImports(scanRepository(root), createResolver(root), ADAPTER_RULES)
      expect(Object.fromEntries(found)).toEqual({
        [`${thread}/tools.ts`]: ["node:net", "packages/omo-senpi/src/components/thread/gateway/"],
      })
      put(
        "packages/omo-native/remote-endpoints.ts",
        'import { createOmoSdk } from "./sdk.ts"\nimport { deliver } from "../omo-senpi/src/components/thread/gateway/pipeline.ts"\nexport const endpoint = [createOmoSdk, deliver]\n',
      )
      execFileSync("git", ["add", "packages"], { cwd: root })
      const bypass = checkAdapterImports(scanRepository(root), createResolver(root), ADAPTER_RULES)
      expect(bypass.get("packages/omo-native/remote-endpoints.ts")).toEqual([
        "packages/omo-senpi/src/components/thread/gateway/",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Home two of the offender-record check (home one is gate-cli.ts in the SDK Parity job); see sdk-parity/base-probe.ts.
const BASE = probeBase(repoGit)
describe("adapter offender record against the merge base (runs whenever the merge base is readable)", () => {
  test.skipIf(!BASE.readable)(
    `#given the merge base's offender record #then this head's record only shrinks against it${BASE.readable ? "" : ` [skipped: ${BASE.reason}]`}`,
    () => {
      expect(offenderBaseProblems(repoGit, ADAPTER_OFFENDERS)).toEqual({ problems: [] })
    },
  )
})
