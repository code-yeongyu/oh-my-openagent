import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkTree, evaluate, hasSink, isSource } from "./check-posthog-sinks.mjs"

const sink = 'import { PostHog } from "posthog-node"'
const path = "apps/new-service.ts"
const entry = (source, file = path) => ({ path: file, source })

test("new clients, endpoints, project keys, and shared constructors fail without an exemption", () => {
  for (const source of [
    sink,
    'export { PostHog } from "posthog-node"',
    'import("posthog-js")',
    'require("posthog-react-native")',
    'import { PostHog } from "@posthog/react"',
    'fetch("https://us.i.posthog.com")',
    'fetch("https://eu.i.posthog.com")',
    'fetch("/batch/")',
    'fetch("https://custom.example/capture/")',
    'fetch("/i/v0/e")',
    'fetch("/e/")',
    'const key = "phc_fixture"',
    "new PostHog(key)",
    "createTelemetryClient({})",
    "runtime.createDefaultPostHogTransport(key)",
  ]) {
    assert.equal(hasSink(source), true, source)
    assert.deepEqual(evaluate([entry(source)], {}), ["Unexpected PostHog sink: " + path])
    assert.deepEqual(evaluate([entry(source)], { [path]: "migration issue: existing sink" }), [])
  }
})

test("deleted or cleaned-up allowlisted files fail until the list shrinks", () => {
  const allowlist = { [path]: "migration issue: existing sink" }
  for (const sources of [[], [entry("export const collectorOnly = true")]]) {
    assert.deepEqual(evaluate(sources, allowlist), ["Stale PostHog sink allowlist entry: " + path])
    assert.deepEqual(evaluate(sources, {}), [])
  }
})

test("read-only queries require an explicit path review and cannot hide a sink", () => {
  const query = 'fetch("https://us.posthog.com/api/projects/123/query/")'
  const queries = { [path]: "Read-only analytics query; not an ingest permission" }
  assert.equal(hasSink('import { capture } from "./capture"'), false)
  assert.equal(hasSink('const domain = "omo-sync/v1/batch"'), false)
  assert.equal(hasSink(query), false)
  assert.deepEqual(evaluate([entry(query)], {}, queries), [])
  assert.deepEqual(evaluate([entry(query)], {}), ["Unreviewed PostHog query path: " + path])
  assert.deepEqual(evaluate([entry(query + "\n" + sink)], {}, queries), ["Unexpected PostHog sink: " + path])
  assert.deepEqual(evaluate([], {}, queries), ["Stale PostHog query allowlist entry: " + path])
})

test("scan scope excludes tests, vendored trees, and generated copies but includes new services", () => {
  for (const file of ["apps/new-service.ts", "packages/server/index.js", "native/sink.rs", "new.py", "new.go"]) {
    assert.equal(isSource(file), true, file)
  }
  for (const file of [
    ".repos/vendor/client.ts",
    "node_modules/client.js",
    "src/sink.test.ts",
    "tests/sink.ts",
    "src/client.d.ts",
    "fixtures/sink.ts",
    "test-support/posthog-test-guard.ts",
  ]) {
    assert.equal(isSource(file), false, file)
  }
})

test("real git discovery catches untracked sources and makes deleted tracked entries stale", () => {
  const evidence = join(dirname(fileURLToPath(import.meta.url)), "../.omo/evidence/20261201-posthog-guard")
  mkdirSync(evidence, { recursive: true })
  const root = mkdtempSync(join(evidence, "fixture-"))
  try {
    execFileSync("git", ["init", "--quiet", root])
    writeFileSync(join(root, "sink.ts"), sink)
    const allowlist = { "sink.ts": "migration issue: existing sink" }
    assert.deepEqual(checkTree(root, {}).failures, ["Unexpected PostHog sink: sink.ts"])
    assert.deepEqual(checkTree(root, allowlist).failures, [])
    execFileSync("git", ["add", "sink.ts"], { cwd: root })
    assert.equal(checkTree(root, allowlist).scanned, 1)
    rmSync(join(root, "sink.ts"))
    assert.deepEqual(checkTree(root, allowlist).failures, ["Stale PostHog sink allowlist entry: sink.ts"])
    assert.deepEqual(checkTree(root, {}).failures, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
