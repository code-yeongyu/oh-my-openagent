import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { recordCommand } from "./command-recorder"

const INVENTORY_SCRIPT = fileURLToPath(new URL("../../.github/scripts/release-state-inventory.sh", import.meta.url))

export type FakeGhStep = {
  readonly exitCode?: number
  readonly stdout?: string
  readonly stderr?: string
}

export type FakeGhScenario =
  | { readonly kind: "sequence"; readonly steps: readonly FakeGhStep[] }
  | { readonly kind: "narrowing-and-edge-cases" }
  | { readonly kind: "mid-read-skew" }

export type RecordedGhCall = {
  readonly callIndex: number
  readonly query: string
  readonly cursor: string | null
  readonly q: string | null
}

export const EMPTY_SUCCESS_JSON = JSON.stringify({
  data: {
    repository: {
      devRef: { target: { oid: "d".repeat(40) } },
      masterRef: { target: { oid: "m".repeat(40) } },
      releaseRefs: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      releases: {
        nodes: [{ tagName: "v5.1.162", isDraft: false, publishedAt: "2026-12-22T00:00:00Z" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
    search: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  },
})

const FAKE_GH_DRIVER = fileURLToPath(new URL("./release-state-inventory-fake-gh-driver.ts", import.meta.url))

export function makeFakeGhHarness(scenario: FakeGhScenario) {
  const root = mkdtempSync(join(tmpdir(), "inv-test-"))
  const binDir = join(root, "bin")
  const outDir = join(root, "out")
  const logPath = join(root, "calls.jsonl")
  const statePath = join(root, "state.json")
  const scenarioPath = join(root, "scenario.json")
  mkdirSync(binDir, { recursive: true })
  writeFileSync(scenarioPath, JSON.stringify(scenario))
  writeFileSync(statePath, JSON.stringify({ calls: 0, snapshotPass: 0 }))

  const ghShim = join(binDir, "gh")
  writeFileSync(ghShim, `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE_GH_DRIVER}" "$@"\n`)
  chmodSync(ghShim, 0o755)
  const jqCalls = recordCommand(binDir, "jq")

  const run = () => {
    const child = spawnSync("bash", [INVENTORY_SCRIPT, outDir], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
        GITHUB_REPOSITORY: "owner/repo",
        FAKE_GH_STATE: statePath,
        FAKE_GH_LOG: logPath,
        FAKE_GH_SCENARIO: scenarioPath,
        RELEASE_STATE_INVENTORY_RETRY_BASE_SECONDS: "0",
      },
      encoding: "utf8",
    })
    const calls = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as RecordedGhCall)
      : []
    return { status: child.status ?? -1, stdout: child.stdout, stderr: child.stderr, calls, jqCalls: jqCalls(), outDir }
  }

  return { run, outDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
