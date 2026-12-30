#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process"
import * as NodeFS from "node:fs"
import * as NodePath from "node:path"
import { pathToFileURL } from "node:url"

const MAX_CONCURRENT_MODELS = 2
const DEFAULT_TLA_TIMEOUT_MS = 120_000
const TLA_LINE_PREFIX = "@@tla "
const TLA_WORKER = NodePath.join(import.meta.dirname, "review-evidence-worker.mjs")
const STICKY_MARKER = "<!-- sisyphus-verify-card -->"

function globToRegex(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "")
  let out = "^"
  let i = 0
  while (i < normalized.length) {
    const ch = normalized[i] ?? ""
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 3
          continue
        }
        out += ".*"
        i += 2
        continue
      }
      out += "[^/]*"
      i += 1
      continue
    }
    if (ch === "?") {
      out += "[^/]"
      i += 1
      continue
    }
    if (/[.+^$()|[\]{}\\]/.test(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
    i += 1
  }
  out += "$"
  return new RegExp(out)
}

function matchesAnyGlob(filePath, globs) {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "")
  return globs.some((pattern) => globToRegex(pattern).test(normalized))
}

function parseTlaManifest(rawJson, manifestPath) {
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid TLA manifest JSON at ${manifestPath}: ${msg}`, { cause: err })
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`TLA manifest at ${manifestPath} must be an object`)
  }
  if (parsed.version !== 1) {
    throw new Error(`TLA manifest at ${manifestPath} must set version: 1`)
  }
  if (!Array.isArray(parsed.models)) {
    throw new Error(`TLA manifest at ${manifestPath} must provide a models array`)
  }
  const models = []
  const seenIds = new Set()
  for (const item of parsed.models) {
    if (!item || typeof item !== "object") {
      throw new Error(`TLA manifest at ${manifestPath} contains a non-object model entry`)
    }
    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      throw new Error(`TLA manifest at ${manifestPath} has a model without a non-empty string id`)
    }
    if (seenIds.has(item.id)) {
      throw new Error(`TLA manifest at ${manifestPath} has duplicate model id: ${item.id}`)
    }
    seenIds.add(item.id)
    if (typeof item.spec !== "string" || item.spec.trim().length === 0) {
      throw new Error(`TLA manifest model "${item.id}" must specify a non-empty spec path`)
    }
    if (!Array.isArray(item.watch) || !item.watch.every((w) => typeof w === "string")) {
      throw new Error(`TLA manifest model "${item.id}" must specify a string[] watch array`)
    }
    models.push({
      id: item.id.trim(),
      spec: item.spec.trim().replace(/\\/g, "/").replace(/^\.\//, ""),
      watch: item.watch.map((w) => w.trim()),
      checkDeadlock: typeof item.checkDeadlock === "boolean" ? item.checkDeadlock : false,
      workers:
        typeof item.workers === "number" && Number.isInteger(item.workers) && item.workers >= 1 ? item.workers : 1,
      description:
        typeof item.description === "string" && item.description.trim().length > 0
          ? item.description.trim()
          : undefined,
    })
  }
  return { version: 1, models }
}

function renderMermaidCounterexample(modelId, violation) {
  const safeId = modelId.replace(/[^a-zA-Z0-9_-]/g, "_")
  const lines = [
    "```mermaid",
    "sequenceDiagram",
    `  participant Actor as Actor (${safeId})`,
    "  participant State as StateMachine",
  ]
  for (const step of violation.trace) {
    const label = step.action || "Init"
    const diffPairs = Object.entries(step.changes)
      .slice(0, 6)
      .map(([k, v]) => (v.before === null ? `${k}=${v.after}` : `${k}: ${v.before} -> ${v.after}`))
    const summary =
      diffPairs.length > 0
        ? diffPairs.join(", ")
        : Object.entries(step.state)
            .slice(0, 4)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")
    const cleanSummary = summary.replace(/["`;\r\n]/g, " ").slice(0, 140)
    if (step.step === 0) {
      lines.push(`  Note over State: [0] Init (${cleanSummary})`)
    } else {
      lines.push(`  Actor->>State: [${step.step}] ${label.replace(/["`;\r\n]/g, " ")}`)
      if (cleanSummary.length > 0) {
        lines.push(`  Note right of State: ${cleanSummary}`)
      }
    }
  }
  lines.push(`  Note over Actor,State: VIOLATION (${violation.kind}): ${violation.name}`)
  lines.push("```")
  return lines.join("\n")
}

function buildTraceSteps(rawTrace) {
  const steps = []
  let prev = null
  for (let idx = 0; idx < rawTrace.length; idx += 1) {
    const item = rawTrace[idx]
    if (!item) continue
    const state = item.state ?? {}
    const changes = {}
    for (const [k, v] of Object.entries(state)) {
      const before = prev ? (prev[k] ?? null) : null
      if (prev === null || before !== v) {
        changes[k] = { before, after: v }
      }
    }
    steps.push({
      step: idx,
      action: idx === 0 ? "Init" : (item.action ?? "Step"),
      state,
      changes,
    })
    prev = state
  }
  return steps
}

function createTlaWorker(tlaModulePath, timeoutMs = DEFAULT_TLA_TIMEOUT_MS) {
  let child = null
  let loaded = false
  let loadError = null
  let pendingLine = ""
  let stderr = ""
  let inflight = null

  const killChild = () => {
    const current = child
    child = null
    loaded = false
    pendingLine = ""
    stderr = ""
    if (!current) return
    try {
      current.kill("SIGKILL")
    } catch {
      // already exited
    }
    current.stdin?.destroy()
    current.stdout?.destroy()
    current.stderr?.destroy()
  }

  const failInflight = (err) => {
    const current = inflight
    if (!current) return
    inflight = null
    clearTimeout(current.timer)
    current.reject(err)
  }

  const startChild = () =>
    new Promise((resolve, reject) => {
      const proc = NodeChildProcess.spawn(process.execPath, [TLA_WORKER, tlaModulePath, TLA_LINE_PREFIX], {
        stdio: ["pipe", "pipe", "pipe"],
      })
      child = proc
      loaded = false
      pendingLine = ""
      stderr = ""

      const failLoad = (reason) => {
        if (child === proc) killChild()
        const err = new Error(reason)
        if (!loaded) loadError = err
        failInflight(err)
      }

      const loadTimer = setTimeout(() => {
        failLoad(`TLA-ts worker did not load within ${timeoutMs} ms`)
      }, timeoutMs)

      inflight = {
        timer: loadTimer,
        resolve: () => {
          loaded = true
          resolve()
        },
        reject,
      }

      const handleLine = (line) => {
        if (!line.startsWith(TLA_LINE_PREFIX)) return
        let msg
        try {
          msg = JSON.parse(line.slice(TLA_LINE_PREFIX.length))
        } catch {
          killChild()
          failInflight(new Error("The TLA-ts worker wrote an unreadable result"))
          return
        }
        const current = inflight
        if (!current) return
        if (!loaded && msg?.ready === true) {
          inflight = null
          clearTimeout(current.timer)
          current.resolve()
        } else if (loaded && msg && typeof msg.result === "object" && msg.result !== null) {
          inflight = null
          clearTimeout(current.timer)
          current.resolve(msg.result)
        } else {
          killChild()
          failInflight(new Error("The TLA-ts worker wrote an unexpected protocol message"))
        }
      }

      proc.stdout.setEncoding("utf8")
      proc.stdout.on("data", (chunk) => {
        if (child !== proc) return
        pendingLine += chunk
        const lines = pendingLine.split("\n")
        pendingLine = lines.pop() ?? ""
        for (const line of lines) handleLine(line)
      })
      proc.stderr.setEncoding("utf8")
      proc.stderr.on("data", (chunk) => {
        if (child === proc && stderr.length < 8000) stderr += chunk
      })
      proc.on("error", (err) => {
        if (child !== proc) return
        failLoad(`Could not start TLA-ts worker: ${err.message}`)
      })
      proc.on("close", (code, signal) => {
        if (child !== proc) return
        const how = signal === null ? `exited with code ${code}` : `was killed by ${signal}`
        const errorLine = stderr.split("\n").find((line) => /error/i.test(line)) ?? stderr.trim().split("\n").at(-1)
        const detail = errorLine ? `: ${errorLine.trim().slice(0, 300)}` : ""
        const reason = `The TLA-ts worker ${how} before reporting a result${detail}`
        if (!loaded) {
          failLoad(reason)
        } else {
          killChild()
          failInflight(new Error(reason))
        }
      })
    })

  return {
    async run(specPath, opts) {
      if (loadError) throw loadError
      if (!child || !loaded) {
        await startChild()
      }
      const proc = child
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          killChild()
          failInflight(new Error(`TLA-ts model timed out after ${timeoutMs} ms`))
        }, timeoutMs)
        inflight = { timer, resolve, reject }
        const payload = JSON.stringify({
          path: specPath,
          checkDeadlock: Boolean(opts.checkDeadlock),
          workers: opts.workers ?? 1,
        })
        proc.stdin.write(`${payload}\n`, (err) => {
          if (err && child === proc) {
            killChild()
            failInflight(err)
          }
        })
      })
    },
    close() {
      killChild()
    },
  }
}

function matchModel(entry, changedSet, normalizedChanged) {
  const specChanged = changedSet.has(entry.spec)
  const matchedFiles = normalizedChanged.filter((f) => f !== entry.spec && matchesAnyGlob(f, entry.watch))
  return { entry, specChanged, matchedFiles }
}

async function evaluateModelEntry({ entry, specChanged, matchedFiles }, params, worker) {
  const shouldRun = params.runAll || specChanged || matchedFiles.length > 0
  const drift = !params.runAll && matchedFiles.length > 0 && !specChanged

  if (!shouldRun) {
    return {
      id: entry.id,
      spec: entry.spec,
      description: entry.description,
      status: "skipped",
      generatedStates: 0,
      distinctStates: 0,
      depth: 0,
      durationMs: 0,
      drift: false,
      matchedFiles: [],
    }
  }

  const absSpec = NodePath.resolve(params.cwd, entry.spec)
  const t0 = Date.now()
  if (!NodeFS.existsSync(absSpec)) {
    return {
      id: entry.id,
      spec: entry.spec,
      description: entry.description,
      status: "error",
      generatedStates: 0,
      distinctStates: 0,
      depth: 0,
      durationMs: Date.now() - t0,
      drift,
      matchedFiles,
      error: `Spec file not found: ${entry.spec}`,
    }
  }

  try {
    const result = await worker.run(absSpec, {
      checkDeadlock: entry.checkDeadlock,
      workers: entry.workers,
    })
    const durationMs = typeof result.durationMs === "number" ? result.durationMs : Date.now() - t0
    // A vacuous Init or @constraint "succeeds" without checking a single state.
    if (result.status === "success" && !(result.distinctStates > 0)) {
      return {
        id: entry.id,
        spec: entry.spec,
        description: entry.description,
        status: "error",
        generatedStates: result.generatedStates,
        distinctStates: result.distinctStates,
        depth: result.depth,
        durationMs,
        drift,
        matchedFiles,
        error: `TLA-ts explored ${result.distinctStates} distinct states, so no invariant was checked (vacuous Init or constraint)`,
      }
    }
    if (result.status === "success") {
      return {
        id: entry.id,
        spec: entry.spec,
        description: entry.description,
        status: "pass",
        generatedStates: result.generatedStates,
        distinctStates: result.distinctStates,
        depth: result.depth,
        durationMs,
        drift,
        matchedFiles,
      }
    }
    if (result.violationTrace) {
      const violation = {
        kind: result.status,
        name: result.violationName ?? result.status,
        trace: buildTraceSteps(result.violationTrace),
      }
      return {
        id: entry.id,
        spec: entry.spec,
        description: entry.description,
        status: "violation",
        generatedStates: result.generatedStates,
        distinctStates: result.distinctStates,
        depth: result.depth,
        durationMs,
        drift,
        matchedFiles,
        violation,
        mermaid: renderMermaidCounterexample(entry.id, violation),
      }
    }
    return {
      id: entry.id,
      spec: entry.spec,
      description: entry.description,
      status: "error",
      generatedStates: result.generatedStates,
      distinctStates: result.distinctStates,
      depth: result.depth,
      durationMs,
      drift,
      matchedFiles,
      error: result.error ?? `TLA-ts exited with status: ${result.status}`,
    }
  } catch (err) {
    return {
      id: entry.id,
      spec: entry.spec,
      description: entry.description,
      status: "error",
      generatedStates: 0,
      distinctStates: 0,
      depth: 0,
      durationMs: Date.now() - t0,
      drift,
      matchedFiles,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function evaluateModels(models, evaluate, maxConcurrent = MAX_CONCURRENT_MODELS) {
  // Share the iterator across persistent worker slots so a free slot
  // can take the next model without waiting for its slower neighbour.
  const pending = models.entries()
  const outcomes = new Array(models.length)
  async function runWorker(slot) {
    for (const [index, model] of pending) {
      outcomes[index] = await evaluate(model, index, slot)
    }
  }

  const slots = Math.min(maxConcurrent, models.length)
  await Promise.all(Array.from({ length: slots }, (_unused, slot) => runWorker(slot)))
  return outcomes
}

async function runTlaVerification(params) {
  const absManifest = NodePath.resolve(params.cwd, params.manifestPath)
  if (!NodeFS.existsSync(absManifest)) {
    return {
      manifestPath: params.manifestPath,
      scope: "none",
      models: [],
      totalModels: 0,
      passed: 0,
      violations: 0,
      errors: 0,
      skipped: 0,
      driftCount: 0,
      totalDistinctStates: 0,
    }
  }

  const manifest = parseTlaManifest(NodeFS.readFileSync(absManifest, "utf8"), params.manifestPath)
  const normalizedChanged = params.changedFiles.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""))
  const changedSet = new Set(normalizedChanged)
  const tlaMod = params.tlaModulePath ?? process.env.TLA_PACKAGE_PATH ?? "tla"

  const matches = manifest.models.map((entry) => matchModel(entry, changedSet, normalizedChanged))
  // Select a real suite even for changes outside every watch list.
  const runAll = params.runAll || !matches.some((m) => m.specChanged || m.matchedFiles.length > 0)
  const pool = Array.from({ length: MAX_CONCURRENT_MODELS }, () => createTlaWorker(tlaMod))
  const evaluate = (match, _index, slot) => evaluateModelEntry(match, { cwd: params.cwd, runAll }, pool[slot])
  let outcomes
  try {
    outcomes = await evaluateModels(matches, evaluate)
  } finally {
    for (const worker of pool) worker.close()
  }

  return {
    manifestPath: params.manifestPath,
    scope: runAll ? "all" : "changed",
    models: outcomes,
    totalModels: outcomes.length,
    passed: outcomes.filter((m) => m.status === "pass").length,
    violations: outcomes.filter((m) => m.status === "violation").length,
    errors: outcomes.filter((m) => m.status === "error").length,
    skipped: outcomes.filter((m) => m.status === "skipped").length,
    driftCount: outcomes.filter((m) => m.drift).length,
    totalDistinctStates: outcomes.reduce((acc, m) => acc + m.distinctStates, 0),
  }
}

function parsePerfInput(rawJson, filePath) {
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid perf JSON at ${filePath}: ${msg}`, { cause: err })
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.metrics)) {
    throw new Error(`Perf JSON at ${filePath} must provide a metrics array`)
  }
  const metrics = []
  for (const m of parsed.metrics) {
    if (!m || typeof m !== "object" || typeof m.name !== "string" || typeof m.unit !== "string") {
      throw new Error(`Perf metric in ${filePath} requires string name and unit`)
    }
    if (
      typeof m.base !== "number" ||
      typeof m.head !== "number" ||
      !Number.isFinite(m.base) ||
      !Number.isFinite(m.head)
    ) {
      throw new Error(`Perf metric "${m.name}" requires finite numeric base and head`)
    }
    const lowerIsBetter = m.lowerIsBetter ?? true
    const thresholdPct = m.thresholdPct ?? 5
    const deltaPct = m.base === 0 ? 0 : Number((((m.head - m.base) / m.base) * 100).toFixed(2))
    let status = "neutral"
    if (lowerIsBetter) {
      if (deltaPct > thresholdPct) status = "regressed"
      else if (deltaPct < -thresholdPct) status = "improved"
    } else if (deltaPct < -thresholdPct) {
      status = "regressed"
    } else if (deltaPct > thresholdPct) {
      status = "improved"
    }
    metrics.push({ name: m.name, unit: m.unit, base: m.base, head: m.head, deltaPct, status })
  }
  return {
    suite: typeof parsed.suite === "string" && parsed.suite.length > 0 ? parsed.suite : "benchmark",
    runner: typeof parsed.runner === "string" && parsed.runner.length > 0 ? parsed.runner : "ci",
    metrics,
    regressedCount: metrics.filter((x) => x.status === "regressed").length,
    improvedCount: metrics.filter((x) => x.status === "improved").length,
  }
}

function loadPerfSummary(filePath) {
  if (!filePath || !NodeFS.existsSync(filePath)) return null
  return parsePerfInput(NodeFS.readFileSync(filePath, "utf8"), filePath)
}

function statusBadge(status) {
  if (status === "pass") return "PASS"
  if (status === "warn") return "WARN"
  return "FAIL"
}

function formatTlaRow(m) {
  const driftLabel = m.drift ? "DRIFT (code changed, spec unchanged)" : "-"
  const states = m.status === "skipped" ? "-" : String(m.distinctStates)
  const generated = m.status === "skipped" ? "-" : String(m.generatedStates)
  const depth = m.status === "skipped" ? "-" : String(m.depth)
  const ms = m.status === "skipped" ? "-" : `${m.durationMs}ms`
  return `| \`${m.id}\` | ${m.status.toUpperCase()} | ${states} | ${generated} | ${depth} | ${ms} | ${driftLabel} |`
}

function renderStickyCard(report) {
  const lines = [
    report.marker,
    `## Review Evidence (${statusBadge(report.overallStatus)})`,
    "",
    "| Surface | Result | Details |",
    "| --- | --- | --- |",
    `| Commit | \`${report.headSha.slice(0, 12)}\` | tree \`${report.treeSha.slice(0, 12)}\` vs \`${report.baseRef}\` |`,
  ]

  const tlaSummary =
    report.tla.totalModels === 0
      ? "No `specs/tla/manifest.json` models registered"
      : `${report.tla.passed} pass, ${report.tla.violations} violation, ${report.tla.errors} error, ${report.tla.skipped} skipped (${report.tla.totalDistinctStates} distinct states, ${report.tla.driftCount} drift)`
  const tlaState = failedVerification(report.tla) ? "FAIL" : report.tla.driftCount > 0 ? "WARN" : "PASS"
  lines.push(`| TLA-ts Formal Check | ${tlaState} | ${tlaSummary} |`)

  if (report.perf) {
    const perfState = report.perf.regressedCount > 0 ? "WARN" : "PASS"
    lines.push(
      `| Perf Diff (${report.perf.suite}) | ${perfState} | ${report.perf.metrics.length} metric(s): ${report.perf.improvedCount} improved, ${report.perf.regressedCount} regressed |`,
    )
  }

  if (report.tla.totalModels > 0) {
    lines.push("", "### TLA-ts Models", "")
    lines.push("| Model | Status | Distinct States | Generated | Depth | Time | Drift |")
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- |")
    for (const m of report.tla.models) {
      lines.push(formatTlaRow(m))
    }
    const violated = report.tla.models.filter((m) => m.status === "violation" && m.violation)
    for (const m of violated) {
      if (!m.violation) continue
      lines.push(
        "",
        `<details open><summary>Counterexample: <code>${m.id}</code> (${m.violation.kind}: ${m.violation.name})</summary>`,
        "",
      )
      if (m.mermaid) lines.push(m.mermaid, "")
      lines.push("| Step | Action | State Changes |")
      lines.push("| ---: | --- | --- |")
      for (const s of m.violation.trace) {
        const diff = Object.entries(s.changes)
          .map(([k, v]) => (v.before === null ? `${k}=${v.after}` : `${k}: ${v.before} -> ${v.after}`))
          .join(", ")
        lines.push(`| ${s.step} | \`${s.action}\` | \`${diff || "-"}\` |`)
      }
      lines.push("", "</details>")
    }
    const errored = report.tla.models.filter((m) => m.status === "error" && m.error)
    for (const m of errored) {
      lines.push("", `> TLA-ts error in \`${m.id}\`: ${m.error}`)
    }
  }

  if (report.perf && report.perf.metrics.length > 0) {
    lines.push("", `### Performance Diff (${report.perf.suite} on ${report.perf.runner})`, "")
    lines.push("| Metric | Base | Head | Delta | Status |")
    lines.push("| --- | ---: | ---: | ---: | --- |")
    for (const m of report.perf.metrics) {
      const sign = m.deltaPct > 0 ? "+" : ""
      lines.push(
        `| ${m.name} | ${m.base} ${m.unit} | ${m.head} ${m.unit} | ${sign}${m.deltaPct}% | ${m.status.toUpperCase()} |`,
      )
    }
  }

  const compactJson = JSON.stringify({
    schemaVersion: report.schemaVersion,
    repo: report.repo,
    headSha: report.headSha,
    treeSha: report.treeSha,
    baseRef: report.baseRef,
    overallStatus: report.overallStatus,
    tla: {
      scope: report.tla.scope,
      passed: report.tla.passed,
      violations: report.tla.violations,
      errors: report.tla.errors,
      skipped: report.tla.skipped,
      driftCount: report.tla.driftCount,
      totalDistinctStates: report.tla.totalDistinctStates,
    },
    perf: report.perf
      ? {
          suite: report.perf.suite,
          improvedCount: report.perf.improvedCount,
          regressedCount: report.perf.regressedCount,
        }
      : null,
  })

  lines.push(
    "",
    "<details><summary>Commit-bound evidence JSON</summary>",
    "",
    "```json",
    compactJson,
    "```",
    "",
    "</details>",
    "",
  )
  return lines.join("\n")
}

function parseCliArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    repo: process.env.GITHUB_REPOSITORY ?? "local/repo",
    base: "HEAD~1",
    head: "HEAD",
    event: process.env.GITHUB_EVENT_NAME ?? "pull_request",
    manifest: "specs/tla/manifest.json",
    perfJson: undefined,
    outMd: undefined,
    outJson: undefined,
    tlaModule: undefined,
    runAll: false,
    advisory: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === "--cwd" && next) {
      opts.cwd = NodePath.resolve(next)
      i += 1
    } else if (arg === "--repo" && next) {
      opts.repo = next
      i += 1
    } else if (arg === "--base" && next) {
      opts.base = next
      i += 1
    } else if (arg === "--head" && next) {
      opts.head = next
      i += 1
    } else if (arg === "--event" && next) {
      opts.event = next
      i += 1
    } else if (arg === "--manifest" && next) {
      opts.manifest = next
      i += 1
    } else if (arg === "--perf-json" && next) {
      opts.perfJson = next
      i += 1
    } else if (arg === "--out-md" && next) {
      opts.outMd = next
      i += 1
    } else if (arg === "--out-json" && next) {
      opts.outJson = next
      i += 1
    } else if (arg === "--tla-module" && next) {
      opts.tlaModule = next
      i += 1
    } else if (arg === "--all") {
      opts.runAll = true
    } else if (arg === "--advisory") {
      opts.advisory = true
    }
  }
  return opts
}

function runGit(cwd, args) {
  try {
    return NodeChildProcess.execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  } catch {
    return undefined
  }
}

function failedVerification(tla) {
  return tla.passed === 0 || tla.violations > 0 || tla.errors > 0
}

function getChangedFiles(cwd, base, head) {
  const filesOut = runGit(cwd, ["diff", "--name-only", `${base}...${head}`, "--"])
  return filesOut
    ?.split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

async function runReviewEvidence(opts) {
  const headSha = runGit(opts.cwd, ["rev-parse", opts.head]) || opts.head
  const treeSha = runGit(opts.cwd, ["rev-parse", `${opts.head}^{tree}`]) || "unknown"
  const changedFiles = getChangedFiles(opts.cwd, opts.base, opts.head)
  const runAll =
    changedFiles === undefined ||
    opts.runAll ||
    opts.event === "push" ||
    opts.event === "schedule" ||
    opts.event === "workflow_dispatch"
  const tla = await runTlaVerification({
    cwd: opts.cwd,
    manifestPath: opts.manifest,
    changedFiles: changedFiles ?? [],
    runAll,
    tlaModulePath: opts.tlaModule,
  })
  const perf = loadPerfSummary(opts.perfJson ? NodePath.resolve(opts.cwd, opts.perfJson) : undefined)
  const hasHardFailure = failedVerification(tla)
  const hasWarn = tla.driftCount > 0 || (perf?.regressedCount ?? 0) > 0
  const overallStatus = hasHardFailure ? "fail" : hasWarn ? "warn" : "pass"

  const report = {
    schemaVersion: 1,
    marker: STICKY_MARKER,
    repo: opts.repo,
    headSha,
    treeSha,
    baseRef: opts.base,
    eventName: opts.event,
    generatedAt: new Date().toISOString(),
    tla,
    perf,
    overallStatus,
  }
  const markdown = renderStickyCard(report)
  if (opts.outMd) {
    const absMd = NodePath.resolve(opts.cwd, opts.outMd)
    NodeFS.mkdirSync(NodePath.dirname(absMd), { recursive: true })
    NodeFS.writeFileSync(absMd, markdown, "utf8")
  }
  if (opts.outJson) {
    const absJson = NodePath.resolve(opts.cwd, opts.outJson)
    NodeFS.mkdirSync(NodePath.dirname(absJson), { recursive: true })
    NodeFS.writeFileSync(absJson, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (summaryPath) {
    NodeFS.appendFileSync(summaryPath, `${markdown}\n`, "utf8")
  }
  const exitCode = hasHardFailure && (!opts.advisory || tla.passed + tla.violations === 0) ? 1 : 0
  return { report, markdown, exitCode }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  try {
    const { report, exitCode } = await runReviewEvidence(opts)
    console.log(
      `review-evidence: status=${report.overallStatus} tla=${report.tla.passed}/${report.tla.totalModels} drift=${report.tla.driftCount}`,
    )
    process.exitCode = exitCode
  } catch (err) {
    console.error(`review-evidence failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
