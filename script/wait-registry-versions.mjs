#!/usr/bin/env node
// Waits until every named package serves EXACTLY its version from the npm registry, read with no-cache
// so a cached 404 cannot hide a landed version. npm answers a publish with 202 "being processed": 5.1.38's
// oh-my-openagent printed "+ oh-my-openagent@5.1.38" at 10:09Z and was served only from 10:34Z, while the old
// check waited on omo-ai alone, so every published package is read back.
// Each package has its OWN budget and its own polling loop (#9778): a sibling whose probes hang cannot eat
// another package's probes or stretch its deadline, and a failure names the package that ran out, with its
// own probe count and wait.

const PROBE_TIMEOUT_MS = 15_000
const PROGRESS_EVERY_PROBES = 20

/** Splits "name@version" (a scoped "@scope/name@version" too). */
export function parseSpec(spec) {
  const at = spec.lastIndexOf("@")
  if (at <= 0) throw new Error(`expected <name>@<version>, got "${spec}"`)
  return { name: spec.slice(0, at), version: spec.slice(at + 1) }
}

/** Returns the specs not yet served at their exact version, each with why. */
export async function pendingSpecs(specs, fetchImpl = fetch) {
  const pending = []
  for (const spec of specs) {
    const { name, version } = parseSpec(spec)
    const url = `https://registry.npmjs.org/${name}/${encodeURIComponent(version)}`
    let reason
    try {
      const response = await fetchImpl(url, {
        headers: { "Cache-Control": "no-cache", Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (response.status !== 200) reason = `HTTP ${response.status}`
      else {
        const served = (await response.json()).version
        if (served !== version) reason = `serves ${served ?? "no version"}`
      }
    } catch (error) {
      reason = `probe failed: ${error instanceof Error ? error.message : String(error)}`
    }
    if (reason !== undefined) pending.push({ spec, reason })
  }
  return pending
}

const seconds = (ms) => Math.round(ms / 1000)

// One package's wait, probe time included in its budget: it overruns the budget by at most one probe.
async function waitForPackage({ spec, budgetMs, delayMs, fetchImpl, now, sleep, log }) {
  const start = now()
  for (let probes = 1; ; probes++) {
    const [miss] = await pendingSpecs([spec], fetchImpl)
    const waitedMs = now() - start
    if (miss === undefined) {
      log(`${spec} is served (probe ${probes}, ${seconds(waitedMs)} s)`)
      return undefined
    }
    const remaining = budgetMs - waitedMs
    if (remaining <= 0) {
      log(`${spec} was not served within its ${seconds(budgetMs)} s budget (probe ${probes}: ${miss.reason})`)
      return { spec, reason: miss.reason, probes, waitedMs }
    }
    if (probes === 1 || probes % PROGRESS_EVERY_PROBES === 0)
      log(`waiting for ${spec} (probe ${probes}: ${miss.reason}; ${seconds(remaining)} s of its budget left)`)
    await sleep(Math.min(delayMs, remaining))
  }
}

export async function waitForRegistryVersions({
  specs,
  budgetMs,
  delayMs,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
}) {
  const outcomes = await Promise.all(
    specs.map((spec) => waitForPackage({ spec, budgetMs, delayMs, fetchImpl, now, sleep, log })),
  )
  const pending = outcomes.filter((outcome) => outcome !== undefined)
  if (pending.length === 0) log(`all ${specs.length} packages are served at their exact versions`)
  return { ok: pending.length === 0, pending }
}

/** One GitHub error annotation per package that ran out of its budget, so each failure is attributed by name. */
export function registryWaitFailureLines(pending, budgetMs) {
  return pending.map(({ spec, reason, probes, waitedMs }) => {
    const { name } = parseSpec(spec)
    return `::error::${spec} was not served within its own ${seconds(budgetMs)} s budget (last probe: ${reason}; ${probes} probes over ${seconds(waitedMs)} s). Its publish printed success, so npm accepted and then dropped or held it; check https://www.npmjs.com/package/${name} before re-running.`
  })
}

/** Every platform package the release publishes, from the root manifest's optionalDependencies: the
 * one list `publish-release-platform-workflow.test.ts` holds equal to build-binaries PLATFORMS. Only the
 * oh-my-opencode-<platform> family is published: the oh-my-openagent wrapper reaches its binary through the payload. */
export function platformPackageNames(rootManifest) {
  const prefix = "oh-my-opencode-"
  const platforms = Object.keys(rootManifest.optionalDependencies ?? {})
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
  if (platforms.length === 0)
    throw new Error("root package.json optionalDependencies lists no oh-my-opencode-<platform> package")
  return platforms.map((platform) => `oh-my-opencode-${platform}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // --platform-packages <version> adds every platform package from ./package.json at that version.
  const argv = process.argv.slice(2)
  const specs = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--platform-packages") {
      const version = argv[++i]
      if (!version) {
        console.error("--platform-packages needs a version")
        process.exit(2)
      }
      const { readFileSync } = await import("node:fs")
      const manifest = JSON.parse(readFileSync("package.json", "utf8"))
      for (const name of platformPackageNames(manifest)) specs.push(`${name}@${version}`)
    } else specs.push(argv[i])
  }
  if (specs.length === 0) {
    console.error("usage: node script/wait-registry-versions.mjs [--platform-packages <version>] <name@version...>")
    process.exit(2)
  }
  // Each package gets this budget on its own clock; the packages wait concurrently, so the step takes about one
  // budget (plus one probe) in total, however many packages it reads back.
  const budgetMs = Number(process.env.REGISTRY_WAIT_BUDGET_SECONDS ?? 3600) * 1000
  const delayMs = Number(process.env.REGISTRY_WAIT_DELAY_SECONDS ?? 15) * 1000
  const result = await waitForRegistryVersions({ specs, budgetMs, delayMs })
  if (!result.ok) {
    for (const line of registryWaitFailureLines(result.pending, budgetMs)) console.log(line)
    process.exit(1)
  }
}
