import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { checkImports } from "./remote-import-guard-check"
import { createResolver } from "./remote-import-guard-resolve"
import { scanRepository } from "./remote-import-guard-scan"
import { STALE_ROUTE_RULES } from "./address-purity-rules"
import { asRecord, repoFacts, REPO_ROOT } from "./remote-import-guard.fixture"

describe("stale-route recovery once, in the core's send path (#14943 T1a deliverable 6, #14937)", () => {
  test("#given every entry and adapter #then none asks the holder or reopens a parked row itself", () => {
    const repo = checkImports(repoFacts, createResolver(REPO_ROOT), STALE_ROUTE_RULES)
    expect(asRecord(repo.s2)).toEqual({})
  })

  test("#given an adapter that re-implements the recovery #then it is named; the relay transport is not", () => {
    const root = mkdtempSync(join(tmpdir(), "stale-route-"))
    try {
      const thread = "packages/omo-senpi/src/components/thread"
      const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      put("packages/omo-senpi/package.json", '{"name":"@oh-my-opencode/omo-senpi"}')
      put(`${thread}/remote/find-session.ts`, "export const holderView = () => 1\n")
      put(`${thread}/remote/reopen-parked.ts`, "export const reopenParkedRow = () => 1\n")
      put(
        `${thread}/remote/relay-transport.ts`,
        'import { holderView } from "./find-session.ts"\nimport { reopenParkedRow } from "./reopen-parked.ts"\nholderView(); reopenParkedRow()\n',
      )
      put(`${thread}/tools.ts`, 'import { reopenParkedRow } from "./remote/reopen-parked.ts"\nreopenParkedRow()\n')
      put(`${thread}/sdk-send.ts`, 'import { holderView } from "./remote/find-session.ts"\nholderView()\n')
      execFileSync("git", ["init", "-q"], { cwd: root })
      execFileSync("git", ["add", "packages"], { cwd: root })
      const found = checkImports(scanRepository(root), createResolver(root), STALE_ROUTE_RULES)
      expect(asRecord(found.s2)).toEqual({
        [`${thread}/sdk-send.ts`]: ["holderView"],
        [`${thread}/tools.ts`]: ["reopenParkedRow"],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
