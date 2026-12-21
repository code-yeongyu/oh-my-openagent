import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import test from "node:test"

import { evaluateModels } from "./review-evidence.mjs"

test("#given a slow first model #when later models finish #then two slots refill and results retain manifest order", async () => {
  const first = Promise.withResolvers()
  const last = Promise.withResolvers()
  const started = []
  const statuses = ["pass", "skipped", "violation", "error", "pass"]
  const results = evaluateModels(statuses, async (status, index) => {
    started.push(index)
    if (index === 0) await first.promise
    if (index === statuses.length - 1) last.resolve()
    return { index, status }
  })

  assert.deepEqual(started, [0, 1])
  await last.promise
  assert.deepEqual(started, [0, 1, 2, 3, 4])
  first.resolve()
  assert.deepEqual(
    await results,
    statuses.map((status, index) => ({ index, status })),
  )
})

test("#given an empty manifest #when checking models #then no evaluation starts", async () => {
  assert.deepEqual(await evaluateModels([], () => assert.fail("unexpected model")), [])
})

const runner = fileURLToPath(new URL("./review-evidence.mjs", import.meta.url))

function review(models, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "review-evidence-"))
  const manifest = join(dir, "manifest.json")
  const json = join(dir, "report.json")
  const md = join(dir, "report.md")
  try {
    if (models) writeFileSync(manifest, JSON.stringify({ version: 1, models }))
    const result = spawnSync(
      "node",
      [runner, "--event", "pull_request", "--manifest", manifest, "--out-json", json, "--out-md", md, ...args],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
      },
    )
    assert.ifError(result.error)
    return { status: result.status, report: JSON.parse(readFileSync(json, "utf8")), card: readFileSync(md, "utf8") }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// #17378: missing specs make selection observable without installing the checker.
const broken = ["first", "second"].map((id) => ({ id, spec: `${id}.missing.tla.ts`, watch: [] }))

for (const base of ["missing-review-evidence-base", "HEAD"]) {
  test(`a PR with base ${base} and no selected paths checks the full manifest`, () => {
    const { status, report } = review(broken, "--base", base, "--head", "HEAD")
    assert.equal(report.tla.scope, "all")
    assert.deepEqual(
      report.tla.models.map((m) => m.error),
      ["Spec file not found: first.missing.tla.ts", "Spec file not found: second.missing.tla.ts"],
    )
    assert.equal(status, 1)
  })
}

for (const models of [undefined, []]) {
  test(`a ${models ? "registered but empty" : "missing"} manifest fails even in advisory mode`, () => {
    const { status, report, card } = review(models, "--all", "--advisory")
    assert.equal(status, 1)
    assert.equal(report.overallStatus, "fail")
    assert.match(card, /TLA-ts Formal Check \| FAIL/)
  })
}

// #17500: a vacuous constraint compiles, checks "successfully" and explores nothing.
test(
  "a model that explores zero distinct states fails while a reachable model passes",
  { skip: !process.env.TLA_PACKAGE_PATH && "needs the real checker via TLA_PACKAGE_PATH" },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "review-zero-states-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const reachable =
      "let flips = 0\nexport const flip = () => {\n  flips = (flips + 1) % 2\n}\nexport const bounded = () => flips < 2\n"
    writeFileSync(join(dir, "reachable.tla.ts"), reachable)
    writeFileSync(join(dir, "vacuous.tla.ts"), `${reachable}/** @constraint */\nexport const never = () => false\n`)
    const models = ["vacuous", "reachable"].map((id) => ({ id, spec: join(dir, `${id}.tla.ts`), watch: [] }))
    const { status, report, card } = review(models, "--all")
    const [vacuous, ok] = report.tla.models
    assert.equal(vacuous.status, "error")
    assert.equal(vacuous.distinctStates, 0)
    assert.match(vacuous.error, /explored 0 distinct states/)
    assert.equal(ok.status, "pass", ok.error)
    assert.ok(ok.distinctStates > 0)
    assert.equal(report.tla.errors, 1)
    assert.equal(report.overallStatus, "fail")
    assert.match(card, /TLA-ts error in `vacuous`: TLA-ts explored 0 distinct states/)
    assert.equal(status, 1)
  },
)
