import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { join } from "node:path"

const hosted = {
  run_id: 123,
  run_attempt: 2,
  runner_group_id: 0,
  runner_group_name: "GitHub Actions",
  runner_id: 456,
  runner_name: "GitHub Actions 1",
  status: "completed",
  conclusion: "success",
}
const producers = [
  "desktop-engine (linux-arm64, ubuntu-22.04-arm)",
  "desktop-engine (linux-x64, ubuntu-22.04)",
  "desktop-engine (win32-arm64, windows-11-arm)",
  "desktop-engine (win32-x64, windows-latest)",
  ...[
    "linux-x64",
    "linux-x64-baseline",
    "linux-arm64",
    "linux-x64-musl",
    "linux-x64-musl-baseline",
    "linux-arm64-musl",
    "windows-x64",
    "windows-x64-baseline",
    "windows-arm64",
  ].map((target) => "build (" + target + ")"),
  ...["arm64", "x64", "x64-baseline"].map((target) => "build-darwin (darwin-" + target + ")"),
]
const signers = [
  "darwin-helpers",
  "desktop-engine-darwin",
  "sign-capture-helpers",
  "sign-keychain-helper",
  "sign-desktop-engine-darwin",
  "sign-darwin",
  "sign-darwin-addons",
]
const dedicated = { runner_group_id: 1, runner_group_name: "Default", runner_name: "other", labels: ["ubuntu-latest"] }
function guard(names: string[], changes: Record<string, unknown> = {}, operator = false) {
  const jobs = names.map((n, i) => ({ ...hosted, name: "publish-platform / " + n, ...(i === 0 ? changes : {}) }))
  return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "platform"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", OPERATOR_DARWIN: operator ? "verified" : "" },
    input: JSON.stringify([
      { jobs: [{ ...hosted, ...dedicated, name: "publish-platform / darwin-smoke" }, ...jobs.slice(1)] },
      { jobs: jobs.slice(0, 1) },
    ]),
  })
}
test("#given the full platform matrix across two pages #then only hosted producers pass", () => {
  const full = producers.concat(signers)
  expect(guard(full).status).toBe(0)
  expect(guard(producers.concat("operator-darwin"), {}, true).status).toBe(0)
  for (const changes of [
    dedicated,
    { runner_group_id: 1 },
    { runner_group_name: null },
    { runner_name: "" },
    { run_attempt: 1 },
    { run_id: 234 },
    { conclusion: "skipped" },
  ])
    expect(guard(full, changes).status).toBe(1)
  expect(guard(full.slice(1)).status).toBe(1)
  expect(guard([...full, "pack-platform"].reverse(), dedicated).status).toBe(1)
})

test("#given failed-job retries #then only a missing job with a successful hosted result can be reused", () => {
  const current = { ...hosted, name: "shipped-runner-guard", status: "in_progress", conclusion: null }
  const producer = { ...hosted, name: "release-notes", run_attempt: 1 }
  const root = mkdtempSync(join(tmpdir(), "shipped-runners-"))
  try {
    const prior = join(root, "prior")
    const run = (jobs: unknown[], history: unknown[]) => {
      writeFileSync(prior, JSON.stringify([{ jobs: history }]))
      return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "main", prior], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", NOTES_RESULT: "success" },
        input: JSON.stringify([{ jobs: [current, ...jobs] }]),
      }).status
    }
    expect(run([], [])).toBe(1)
    expect(run([], [producer])).toBe(0)
    expect(run([], [{ ...producer, ...dedicated }])).toBe(1)
    expect(run([], [{ ...producer, conclusion: "failure" }])).toBe(1)
    expect(run([{ ...producer, run_attempt: 2, status: "queued" }], [producer])).toBe(1)
    expect(run([{ ...producer, run_attempt: 2 }], [{ ...producer, ...dedicated }])).toBe(0)
    expect(
      run(
        [
          { ...producer, run_attempt: 2 },
          { ...hosted, ...dedicated, name: "pack-main" },
        ],
        [],
      ),
    ).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
