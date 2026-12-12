import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkTree, evaluate, hasSink, isSource } from "./check-posthog-sinks.mjs"
import { GENERATED_FILES } from "./posthog-sink-allowlist.mjs"

const sink = 'import { PostHog } from "posthog-node"'
const path = "apps/new-service.ts"
const entry = (source, file = path) => ({ path: file, source })

test("key/host config fails in code, env templates and workflows; query credentials and JSON names do not", () => {
  for (const file of [
    ".env.example",
    "packages/x/.dev.vars.example",
    ".github/workflows/release.yml",
    "wrangler.toml",
    "packages/x/scripts/install.sh",
    "packages/x/scripts/install.ps1",
    "Dockerfile",
  ]) {
    assert.equal(isSource(file), true, file)
    for (const source of ["POSTHOG_KEY=x", "POSTHOG_HOST: x", "VITE_POSTHOG_API_KEY=x", "https://us.i.posthog.com"]) {
      assert.equal(hasSink(source, file), true, `${file}: ${source}`)
    }
    assert.equal(hasSink("POSTHOG_PERSONAL_API_KEY: x\nPOSTHOG_API_HOST: y", file), false, file)
  }
  for (const source of [
    "const host = process.env.POSTHOG_HOST",
    'const key = env["POSTHOG_API_KEY"]',
    "export const DEFAULT_POSTHOG_API_KEY = read()",
    "const posthogHost = read()",
  ]) {
    assert.equal(hasSink(source, path), true, source)
    assert.deepEqual(evaluate([entry(source)], {}), ["Unexpected PostHog sink: " + path])
  }
  assert.equal(hasSink("const key = process.env.POSTHOG_PERSONAL_API_KEY", path), false)
  assert.equal(hasSink('{"ignore": ["DEFAULT_POSTHOG_HOST"]}', "knip.workspace.jsonc"), false)
  assert.equal(hasSink('{"key": "phc_fixture"}', "config.json"), true)
  for (const [file, source] of [
    ["packages/x/app.json", '{"env": {"POSTHOG_HOST": "https://eu.example.com"}}'],
    ["package.json", '{"scripts": {"dev": "POSTHOG_KEY=x bun run dev"}}'],
    [".env.example", "INGEST=https://app.posthog.com"],
    ["wrangler.toml", 'DSN = "https://us.posthog.com"'],
    [".github/workflows/x.yml", "env:\n  POSTHOG_TOKEN: x"],
    ["infra/main.tf", 'POSTHOG_INGEST_HOST = "x"'],
    ["docker/app.Dockerfile", "ENV posthogHostname=x"],
    ["Containerfile", "ENV POSTHOG_HOST=x"],
    ["packages/x/scripts/install.bat", "set POSTHOG_KEY=x"],
  ]) {
    assert.equal(isSource(file), true, file)
    assert.equal(hasSink(source, file), true, `${file}: ${source}`)
  }
})

test("new clients, endpoints, project keys, and shared constructors fail without an exemption", () => {
  for (const source of [
    sink,
    'export { PostHog } from "posthog-node"',
    'import("posthog-js")',
    'require("posthog-react-native")',
    'import { PostHog } from "@posthog/react"',
    'fetch("https://us.i.posthog.com")',
    'fetch("https://eu.i.posthog.com")',
    'const origin = "https://us.posthog.com"; fetch(new URL(path, origin))',
    'const origin = "https://eu.posthog.com"; fetch(new URL(path, origin))',
    'const origin = "https://app.posthog.com"; fetch(new URL(path, origin))',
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
    "packages/account-core/src/account-home.fixture.ts",
    "test-support/posthog-test-guard.ts",
    // Policy files describe the key shape; the secret scanner's rules name the public project token (#16167).
    "script/check-posthog-sinks.mjs",
    "script/posthog-sink-allowlist.mjs",
    ".gitleaks.toml",
  ]) {
    assert.equal(isSource(file), false, file)
  }
})

test("each generated-copy exclusion matches its bundle and nothing beside it", () => {
  const generated = [
    "packages/omo-senpi/plugin/extensions/omo-telemetry-posthog.js",
    "packages/omo-codex/scripts/install-dist/install-local.mjs",
    "packages/omo-native/bin/lib/omo-sdk.generated.js",
  ]
  assert.equal(GENERATED_FILES.length, generated.length)
  for (const [i, file] of generated.entries()) {
    assert.equal(GENERATED_FILES[i].test(file), true, file)
    assert.equal(isSource(file), false, file)
  }
  for (const file of [
    "packages/omo-senpi/plugin/extensions/nested/sink.js",
    "packages/omo-senpi/plugin/scripts/build-extension-core.mjs",
    "packages/omo-codex/scripts/install-dist/install-remote.mjs",
    "packages/omo-native/bin/lib/setup-summary.js",
  ]) {
    assert.equal(isSource(file), true, file)
  }
})

test("real git discovery catches untracked sources and makes deleted tracked entries stale", () => {
  const root = mkdtempSync(join(tmpdir(), "posthog-guard-"))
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
