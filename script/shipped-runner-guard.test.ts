import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { z } from "zod"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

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
// Every matrix row as GitHub names it, copied from run 52735590950: all values of the row, not only the target.
const producers = [
  "build (linux-arm64, ubuntu-24.04)",
  "build (linux-arm64-musl, ubuntu-24.04)",
  "build (linux-x64, ubuntu-24.04)",
  "build (linux-x64-baseline, ubuntu-24.04)",
  "build (linux-x64-musl, ubuntu-24.04)",
  "build (linux-x64-musl-baseline, ubuntu-24.04)",
  "build (windows-arm64, ubuntu-24.04)",
  "build (windows-x64, windows-latest)",
  "build (windows-x64-baseline, windows-latest)",
  "build-darwin (darwin-arm64)",
  "build-darwin (darwin-x64)",
  "build-darwin (darwin-x64-baseline)",
  "desktop-engine (linux-arm64, ubuntu-22.04-arm, aarch64-unknown-linux-gnu, senpi-desktop-engine)",
  "desktop-engine (linux-x64, ubuntu-22.04, x86_64-unknown-linux-gnu, senpi-desktop-engine)",
  "desktop-engine (win32-arm64, windows-11-arm, aarch64-pc-windows-msvc, senpi-desktop-engine.exe)",
  "desktop-engine (win32-x64, windows-latest, x86_64-pc-windows-msvc, senpi-desktop-engine.exe)",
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
  const jobs = names.map((n, i) => ({
    ...hosted,
    id: i + 1,
    name: "publish-platform / " + n,
    ...(i === 0 ? changes : {}),
  }))
  return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "platform"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", OPERATOR_DARWIN: operator ? "verified" : "" },
    input: JSON.stringify([
      {
        total_count: jobs.length + 1,
        jobs: [{ ...hosted, ...dedicated, id: 100000, name: "publish-platform / darwin-smoke" }, ...jobs],
      },
      { total_count: jobs.length + 1, jobs: jobs.slice(0, 1) },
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
    { id: 0 },
    { id: undefined },
    { runner_id: 0 },
    { runner_id: null },
    { runner_id: "456" },
  ])
    expect(guard(full, changes).status).toBe(1)
  expect(guard(full, { name: "publish-platform / build (linux-arm64, windows-latest)" }).status).toBe(1)
  expect(guard(full.slice(1)).status).toBe(1)
  expect(guard([...full, "build (linux-arm64, windows-latest)"]).status).toBe(1)
  expect(guard([...full, "pack-platform"].reverse(), dedicated).status).toBe(1)
})

test("#given failed-job retries #then only a missing job with a successful hosted result can be reused", () => {
  const current = { ...hosted, id: 1, name: "shipped-runner-guard", status: "in_progress", conclusion: null }
  const producer = { ...hosted, id: 2, name: "release-notes", run_attempt: 1 }
  const root = mkdtempSync(join(tmpdir(), "shipped-runners-"))
  try {
    const prior = join(root, "prior")
    const run = (jobs: unknown[], history: unknown[]) => {
      writeFileSync(prior, JSON.stringify([{ total_count: history.length, jobs: history }]))
      return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "main", prior], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", NOTES_RESULT: "success" },
        input: JSON.stringify([{ total_count: jobs.length + 1, jobs: [current, ...jobs] }]),
      }).status
    }
    expect(run([], [producer])).toBe(0)
    expect(run([], [{ ...producer, ...dedicated }])).toBe(1)
    expect(run([], [{ ...producer, conclusion: "failure" }])).toBe(1)
    expect(run([{ ...producer, run_attempt: 2, status: "queued" }], [producer])).toBe(1)
    expect(run([{ ...producer, run_attempt: 2 }], [{ ...producer, ...dedicated }])).toBe(0)
    expect(run([], [{ ...producer, run_attempt: 2 }])).toBe(1)
    expect(run([], [{ ...producer, run_attempt: 3 }])).toBe(1)
    expect(run([], [{ ...producer, run_attempt: 0 }])).toBe(1)
    expect(
      run(
        [
          { ...producer, run_attempt: 2 },
          { ...hosted, ...dedicated, id: 3, name: "pack-main" },
        ],
        [],
      ),
    ).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("#given the platform workflow #then every matrix row has the name the guard expects", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8")
  const { jobs } = z
    .object({
      jobs: z.record(
        z.string(),
        z.object({ strategy: z.object({ matrix: z.record(z.string(), z.array(z.unknown())) }).optional() }),
      ),
    })
    .parse(Bun.YAML.parse(read(".github/workflows/publish-platform.yml")))
  const rows = ["build", "build-darwin", "desktop-engine"].flatMap((name) => {
    const { include, platform } = jobs[name]?.strategy?.matrix ?? {}
    const values = (include ?? platform ?? []).map((row) =>
      typeof row === "string" ? [row] : Object.values(Object(row)),
    )
    return values.map((row) => name + " (" + row.join(", ") + ")")
  })
  expect(rows.sort()).toEqual([...producers].sort())
  for (const row of rows) expect(read(".github/scripts/shipped-runner-guard.mjs")).toContain(JSON.stringify(row))
})

test("#given an empty or cut-off job list on a repeated run #then the older results do not fill the gap", () => {
  const root = mkdtempSync(join(tmpdir(), "shipped-runners-"))
  const all = producers
    .concat(signers)
    .map((name, index) => ({ ...hosted, id: index + 1, name: "publish-platform / " + name, run_attempt: 1 }))
  const run = (current: unknown, history: unknown) => {
    const prior = join(root, "prior")
    writeFileSync(prior, JSON.stringify(history))
    return spawnSync(
      "node",
      [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "platform", prior],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", OPERATOR_DARWIN: "" },
        input: JSON.stringify(current),
      },
    ).status
  }
  try {
    const guardJob = {
      ...hosted,
      id: 100000,
      name: "publish-platform / shipped-runner-guard",
      status: "in_progress",
      conclusion: null,
    }
    const complete = [{ total_count: all.length, jobs: all }]
    expect(run([{ total_count: 1, jobs: [guardJob] }], complete)).toBe(0)
    expect(run([], complete)).toBe(1)
    expect(run([{ total_count: 0, jobs: [] }], complete)).toBe(1)
    const hundred = Array.from({ length: 100 }, (_, i) => ({ ...guardJob, name: i ? "other " + i : guardJob.name }))
    expect(run([{ total_count: 101, jobs: hundred }], complete)).toBe(1)
    expect(run([{ total_count: 1, jobs: [guardJob] }], [{ total_count: all.length + 1, jobs: all }])).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given a changing GitHub jobs response #then the reader retries the complete list",
  () => {
    const root = mkdtempSync(join(tmpdir(), "release-jobs-reader-"))
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      const first = JSON.stringify([{ total_count: 3, jobs: [{ id: 1 }, { id: 2 }] }])
      const second = JSON.stringify([{ total_count: 2, jobs: [{ id: 1 }, { id: 2, name: "latest" }] }])
      writeFileSync(join(root, "responses"), `${first}\n${second}\n`)
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/bash
count_file="${root}/count"
count=0
[ -f "$count_file" ] && count=$(cat "$count_file")
count=$((count + 1))
echo "$count" > "$count_file"
sed -n "${"${count}"}p" "${root}/responses"
`,
      )
      chmodSync(join(bin, "gh"), 0o755)
      const result = spawnSync(
        "node",
        [join(import.meta.dir, "../.github/scripts/read-release-jobs.mjs"), "runs/1/jobs"],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, RELEASE_JOBS_RETRY_PAUSE_SECONDS: "0" },
        },
      )
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)[0].jobs).toHaveLength(2)
      expect(JSON.parse(result.stdout)[0].jobs.find((job: { id: number }) => job.id === 2).name).toBe("latest")
      expect(readFileSync(join(root, "count"), "utf8").trim()).toBe("2")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given incomplete, empty, failed and changing GitHub responses #then the reader uses exactly three whole-list questions",
  () => {
    const root = mkdtempSync(join(tmpdir(), "release-jobs-reader-cases-"))
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      const runReader = (responses: string[]) => {
        writeFileSync(join(root, "responses"), `${responses.join("\n")}\n`)
        writeFileSync(join(root, "count"), "0\n")
        writeFileSync(
          join(bin, "gh"),
          `#!/bin/bash
count=$(($(cat "${root}/count") + 1)); echo "$count" > "${root}/count"
answer=$(sed -n "${"${count}"}p" "${root}/responses")
[ "$answer" = hangs ] && exec sleep 30
echo "$answer"
`,
        )
        chmodSync(join(bin, "gh"), 0o755)
        const result = spawnSync(
          "node",
          [join(import.meta.dir, "../.github/scripts/read-release-jobs.mjs"), "runs/1/jobs"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              RELEASE_JOBS_RETRY_PAUSE_SECONDS: "0",
              GITHUB_ANSWER_TIMEOUT_SECONDS: "2",
            },
          },
        )
        return { result, questions: Number(readFileSync(join(root, "count"), "utf8")) }
      }
      const incomplete = JSON.stringify([{ total_count: 2, jobs: [{ id: 1 }] }])
      const empty = JSON.stringify([{ total_count: 1, jobs: [] }])
      const missingId = JSON.stringify([{ total_count: 1, jobs: [{ name: "missing-id" }] }])
      expect(runReader([incomplete, incomplete, incomplete]).result.status).toBe(1)
      expect(runReader([incomplete, incomplete, incomplete]).questions).toBe(3)
      expect(runReader([empty, empty, empty]).result.status).toBe(1)
      expect(runReader([empty, empty, empty]).questions).toBe(3)
      expect(runReader([missingId, missingId, missingId]).result.status).toBe(1)
      expect(runReader([missingId, missingId, missingId]).questions).toBe(3)
      const good = JSON.stringify([{ total_count: 1, jobs: [{ id: 1, name: "one" }] }])
      expect(runReader(["not-json", good]).result.status).toBe(0)
      expect(runReader(["not-json", good]).questions).toBe(2)
      expect(runReader(["hangs", good])).toMatchObject({ result: { status: 0 }, questions: 2 })
      const pageMismatch = JSON.stringify([
        { total_count: 2, jobs: [{ id: 1 }] },
        { total_count: 3, jobs: [{ id: 2 }] },
      ])
      const complete = JSON.stringify([{ total_count: 2, jobs: [{ id: 1 }, { id: 2 }] }])
      expect(runReader([pageMismatch, complete]).result.status).toBe(0)
      expect(runReader([pageMismatch, complete]).questions).toBe(2)

      const malformedPage = JSON.stringify([{ total_count: 2, jobs: [{ id: 1 }, { id: 2 }] }, { total_count: 2 }])
      const emptyPage = JSON.stringify([
        { total_count: 2, jobs: [{ id: 1 }, { id: 2 }] },
        { total_count: 2, jobs: [] },
      ])
      const nullPage = JSON.stringify([{ total_count: 1, jobs: [{ id: 1 }] }, null])
      const conflicting = JSON.stringify([
        {
          total_count: 2,
          jobs: [
            { id: 1, name: "hosted" },
            { id: 1, name: "other" },
            { id: 2, name: "two" },
          ],
        },
      ])
      for (const bad of [malformedPage, emptyPage, nullPage, conflicting]) {
        expect(runReader([bad, bad, bad]).result.status).toBe(1)
        expect(runReader([bad, bad, bad]).questions).toBe(3)
      }
      const identical = JSON.stringify([
        {
          total_count: 2,
          jobs: [
            { id: 1, name: "one" },
            { id: 1, name: "one" },
            { id: 2, name: "two" },
          ],
        },
      ])
      expect(runReader([identical]).result.status).toBe(0)
      expect(runReader([identical]).questions).toBe(1)

      const valid = JSON.stringify([{ total_count: 1, jobs: [{ id: 1, name: "one" }] }])
      writeFileSync(join(root, "responses"), `${valid}\n${valid}\n${valid}\n`)
      writeFileSync(join(root, "count"), "0\n")
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/bash
count=$(($(cat "${root}/count") + 1)); echo "$count" > "${root}/count"
cat "${root}/responses" | sed -n "${"${count}"}p"
exit 1
`,
      )
      chmodSync(join(bin, "gh"), 0o755)
      const ghFails = spawnSync(
        "node",
        [join(import.meta.dir, "../.github/scripts/read-release-jobs.mjs"), "runs/1/jobs"],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, RELEASE_JOBS_RETRY_PAUSE_SECONDS: "0" },
        },
      )
      expect(ghFails.status).toBe(1)
      expect(Number(readFileSync(join(root, "count"), "utf8"))).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test("#given duplicate history rows from earlier attempts #then the newest earlier attempt decides regardless of input order", () => {
  const root = mkdtempSync(join(tmpdir(), "shipped-runners-history-order-"))
  try {
    const prior = join(root, "prior")
    const current = {
      ...hosted,
      id: 1,
      name: "shipped-runner-guard",
      run_attempt: 3,
      status: "in_progress",
      conclusion: null,
    }
    const producer = { ...hosted, id: 2, name: "release-notes", run_attempt: 1 }
    const run = (history: unknown[]) => {
      writeFileSync(prior, JSON.stringify([{ total_count: history.length, jobs: history }]))
      return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "main", prior], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "3", NOTES_RESULT: "success" },
        input: JSON.stringify([{ total_count: 1, jobs: [current] }]),
      }).status
    }
    const newerBad = { ...producer, id: 3, run_attempt: 2, ...dedicated }
    const olderGood = { ...producer, id: 4, run_attempt: 1 }
    const newerGood = { ...producer, id: 5, run_attempt: 2 }
    const olderBad = { ...producer, id: 6, run_attempt: 1, ...dedicated }
    expect(run([newerBad, olderGood])).toBe(1)
    expect(run([olderGood, newerBad])).toBe(1)
    expect(run([newerGood, olderBad])).toBe(0)
    expect(run([olderBad, newerGood])).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("#given a rerun #then the current attempt must carry its own runner guard", () => {
  const root = mkdtempSync(join(tmpdir(), "shipped-runners-guard-attempt-"))
  try {
    const prior = join(root, "prior")
    const unrelated = { ...hosted, id: 1, name: "other", run_attempt: 2 }
    const run = (current: unknown[], earlier: unknown) => {
      writeFileSync(
        prior,
        JSON.stringify([{ total_count: earlier === null ? 0 : 1, jobs: earlier === null ? [] : [earlier] }]),
      )
      return spawnSync("node", [join(import.meta.dir, "../.github/scripts/shipped-runner-guard.mjs"), "main", prior], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" },
        input: JSON.stringify([{ total_count: current.length, jobs: current }]),
      }).status
    }
    const earlier = (conclusion: string) => ({
      ...hosted,
      id: 2,
      name: "shipped-runner-guard",
      run_attempt: 1,
      status: "completed",
      conclusion,
    })
    expect(run([unrelated], earlier("failure"))).toBe(1)
    expect(run([unrelated], earlier("success"))).toBe(1)
    expect(
      run(
        [
          unrelated,
          { ...hosted, id: 3, name: "shipped-runner-guard", run_attempt: 2, status: "in_progress", conclusion: null },
        ],
        null,
      ),
    ).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given a list larger than a pipe or Node's default buffer #then the guard receives all of it",
  () => {
    const root = mkdtempSync(join(tmpdir(), "release-jobs-large-"))
    try {
      const scripts = join(import.meta.dir, "../.github/scripts")
      const guardJob = { ...hosted, id: 1, name: "shipped-runner-guard", status: "in_progress", conclusion: null }
      const runPipe = (bytes: number) => {
        const jobs = [guardJob, { ...hosted, id: 2, name: "other", steps: "x".repeat(bytes) }]
        writeFileSync(join(root, "answer"), JSON.stringify([{ total_count: jobs.length, jobs }]))
        writeFileSync(join(root, "gh"), `#!/bin/sh\ncat "${root}/answer"\n`)
        chmodSync(join(root, "gh"), 0o755)
        // The pipe of publish.yml and publish-platform.yml, not a file.
        const pipe = 'set -o pipefail; node "$1/read-release-jobs.mjs" jobs | node "$1/shipped-runner-guard.mjs" main'
        return spawnSync("bash", ["-c", pipe, "bash", scripts], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH ?? ""}`,
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "2",
            RELEASE_JOBS_RETRY_PAUSE_SECONDS: "0",
          },
        })
      }
      for (const bytes of [512 * 1024, 3 * 1024 * 1024]) {
        const result = runPipe(bytes)
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toContain("Verified")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
