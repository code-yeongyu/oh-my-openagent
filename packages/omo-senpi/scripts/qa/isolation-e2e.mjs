#!/usr/bin/env node
// Live proof that an isolated task child runs in a copy-on-write clone of the checkout and that the
// clone is merged back (or retained with a recovery command) when it settles. Drives the REAL senpi
// binary against the built plugin bundles with the shared lane mock provider; no provider credential
// is needed and the real ~/.senpi/agent is never read or written.
//
// Usage: node isolation-e2e.mjs [--evidence-dir <d>] [--plugin-root <p>] [--senpi-cli <p>]
//                               [--only applied,conflict,submodule,nested,only-copy,control] [--keep-sandbox] [--self-test]
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { createSandbox } from "./drive.mjs"
import {
  APPLIED_SCRIPT,
  CONFLICT_SCRIPT,
  IDLE_SCRIPT,
  NESTED_SCRIPT,
  OMO_CONFIG,
  ONLY_COPY_SCRIPT,
  SUBMODULE_SCRIPT,
  assertApplied,
  assertIsolatedRejected,
  assertNotApplied,
  assertOnlyCopyKept,
  assertSubmoduleApplied,
} from "./isolation-e2e-scenarios.mjs"
import { isolatedChildEnv } from "./sandbox-child-env.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, "..", "..")
const defaultPluginRoot = join(packageRoot, "plugin")
const mockProviderEntry = join(scriptDir, "task-e2e-mock-provider.ts")

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

function findOnPath(bin) {
  if (bin.includes("/")) return existsSync(bin) ? bin : null
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(dir || ".", bin)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`)
  return result.stdout
}

function seed(sandbox, pluginRoot, script, submodule) {
  for (const dir of [
    sandbox.cwd,
    sandbox.agentDir,
    sandbox.homeDir,
    sandbox.xdgConfigHome,
    sandbox.xdgDataHome,
    sandbox.xdgCacheHome,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(
    join(sandbox.agentDir, "settings.json"),
    `${JSON.stringify({ defaultProjectTrust: "ask", packages: [pluginRoot] }, null, 2)}\n`,
  )
  writeFileSync(join(sandbox.agentDir, "trust.json"), `${JSON.stringify({ [sandbox.canonicalCwd]: true }, null, 2)}\n`)
  // A real git checkout is the precondition isolation refuses to run without.
  git(sandbox.cwd, "init", "-q", "-b", "main")
  git(sandbox.cwd, "config", "user.name", "omo qa")
  git(sandbox.cwd, "config", "user.email", "qa@example.invalid")
  writeFileSync(join(sandbox.cwd, "README.md"), "isolation e2e fixture\n")
  git(sandbox.cwd, "add", "README.md")
  git(sandbox.cwd, "commit", "-q", "-m", "seed")
  if (submodule !== undefined) {
    // Any repository serves as the source; a clone of the seed commit is one.
    const source = join(sandbox.root, "submodule-source")
    git(sandbox.root, "clone", "-q", sandbox.cwd, source)
    git(sandbox.cwd, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, submodule)
    git(sandbox.cwd, "commit", "-q", "-m", "submodule")
  }
  mkdirSync(join(sandbox.cwd, ".omo"), { recursive: true })
  writeFileSync(join(sandbox.cwd, ".omo", "omo.json"), `${JSON.stringify(OMO_CONFIG, null, 2)}\n`)
  writeFileSync(join(sandbox.cwd, "mock-script.json"), `${JSON.stringify(script, null, 2)}\n`)
}

function runSenpi(senpiBin, sandbox, prompt) {
  return spawnSync(senpiBin, ["-e", mockProviderEntry, "-p", "--provider", "omo-mock", "--model", "mock-1", prompt], {
    cwd: sandbox.cwd,
    env: {
      ...isolatedChildEnv(process.env, sandbox.agentDir),
      OMO_CODING_AGENT_DIR: sandbox.agentDir,
      SENPI_CODING_AGENT_DIR: sandbox.agentDir,
      PI_CODING_AGENT_DIR: sandbox.agentDir,
      HOME: sandbox.homeDir,
      USERPROFILE: sandbox.homeDir,
      XDG_CONFIG_HOME: sandbox.xdgConfigHome,
      XDG_DATA_HOME: sandbox.xdgDataHome,
      XDG_CACHE_HOME: sandbox.xdgCacheHome,
      PI_OFFLINE: "1",
      OMO_SENPI_QA: "1",
      OMO_QA_PARENT_REPO: sandbox.cwd,
    },
    encoding: "utf8",
    timeout: 180_000,
  })
}

/** A gitignored repository inside the checkout, as a scratch folder of the user's. */
function addIgnoredRepo(sandbox) {
  const inner = join(sandbox.cwd, ".scratch", "inner")
  mkdirSync(inner, { recursive: true })
  git(inner, "init", "-q", "-b", "main")
  writeFileSync(join(inner, "note.txt"), "the user's\n")
  git(inner, "add", ".")
  git(inner, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-q", "-m", "inner")
  writeFileSync(join(sandbox.cwd, ".gitignore"), ".scratch/\n")
  git(sandbox.cwd, "add", ".gitignore")
  git(sandbox.cwd, "commit", "-q", "-m", "ignore")
}

/** Starts a session in another project of the same user. Its startup sweep sees the clone, but no record of it. */
function startOtherProject(sandbox, senpiBin, pluginRoot) {
  const cwd = join(sandbox.root, "other-project")
  const other = { ...sandbox, cwd, canonicalCwd: cwd }
  seed(other, pluginRoot, IDLE_SCRIPT)
  sandbox.secondExit = runSenpi(senpiBin, other, "say you are done").status
}

function scenario({ name, script, submodule, prepare, after, assert, senpiBin, pluginRoot, keepSandbox }) {
  const sandbox = createSandbox()
  const started = Date.now()
  try {
    seed(sandbox, pluginRoot, script, submodule)
    prepare?.(sandbox)
    const run = runSenpi(senpiBin, sandbox, "spawn the isolated child now")
    after?.(sandbox, senpiBin, pluginRoot)
    const checks = assert(sandbox, run)
    return {
      name,
      plugin_root: pluginRoot,
      command: `senpi -e <mock-provider> -p --provider omo-mock --model mock-1 "spawn the isolated child now"`,
      exit_code: run.status,
      duration_ms: Date.now() - started,
      checks,
      pass: checks.every((check) => check.pass),
      ...(keepSandbox ? { sandbox: sandbox.root } : {}),
      ...(run.status !== 0 ? { stderr_tail: String(run.stderr ?? "").slice(-2000) } : {}),
    }
  } finally {
    if (!keepSandbox) rmSync(sandbox.root, { recursive: true, force: true })
  }
}

function selfTest() {
  const absent = { cwd: "/nonexistent-checkout", agentDir: "/nonexistent-agent" }
  const applied = assertApplied(absent)
  if (applied.some((check) => check.pass && check.name === "merge_result.kind")) {
    throw new Error("assertApplied must fail without a record")
  }
  const control = assertIsolatedRejected(absent)
  if (control[1].pass) throw new Error("the control must report that no task record exists")
  if (!control[0].pass) throw new Error("an absent checkout records no isolation")
  console.log("SELF-TEST OK")
}

function main() {
  if (process.argv.includes("--self-test")) return selfTest()
  const senpiBin = findOnPath(arg("--senpi-cli", "senpi"))
  if (senpiBin === null) throw new Error("senpi binary not found; pass --senpi-cli <path>")
  const pluginRoot = resolve(arg("--plugin-root", defaultPluginRoot))
  const controlPluginRoot = arg("--control-plugin-root")
  const keepSandbox = process.argv.includes("--keep-sandbox")
  const only = String(arg("--only", "applied,conflict,submodule,nested,only-copy,control")).split(",")

  const results = []
  if (only.includes("applied")) {
    results.push(
      scenario({ name: "applied", script: APPLIED_SCRIPT, assert: assertApplied, senpiBin, pluginRoot, keepSandbox }),
    )
  }
  if (only.includes("conflict")) {
    results.push(
      scenario({
        name: "conflict-not-applied",
        script: CONFLICT_SCRIPT,
        assert: assertNotApplied,
        senpiBin,
        pluginRoot,
        keepSandbox,
      }),
    )
  }
  if (only.includes("submodule")) {
    results.push(
      scenario({
        name: "submodule-applied",
        script: SUBMODULE_SCRIPT,
        submodule: "libs/sub",
        assert: assertSubmoduleApplied,
        senpiBin,
        pluginRoot,
        keepSandbox,
      }),
    )
  }
  if (only.includes("nested")) {
    results.push(
      scenario({
        name: "ignored-nested-repository",
        script: NESTED_SCRIPT,
        prepare: addIgnoredRepo,
        assert: assertApplied,
        senpiBin,
        pluginRoot,
        keepSandbox,
      }),
    )
  }
  if (only.includes("only-copy")) {
    results.push(
      scenario({
        name: "only-copy-survives-another-project",
        script: ONLY_COPY_SCRIPT,
        after: startOtherProject,
        assert: assertOnlyCopyKept,
        senpiBin,
        pluginRoot,
        keepSandbox,
      }),
    )
  }
  if (only.includes("control") && controlPluginRoot !== undefined) {
    results.push(
      scenario({
        name: "control-pre-change-plugin-rejects-isolated",
        script: APPLIED_SCRIPT,
        assert: (sandbox) => assertIsolatedRejected(sandbox),
        senpiBin,
        pluginRoot: resolve(controlPluginRoot),
        keepSandbox,
      }),
    )
  }

  const summary = {
    at: new Date().toISOString(),
    senpi: senpiBin,
    plugin_root: pluginRoot,
    scenarios: results,
    pass: results.every((r) => r.pass),
  }
  const evidenceDir = arg("--evidence-dir")
  if (evidenceDir !== undefined) {
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(join(evidenceDir, "e2e.json"), `${JSON.stringify(summary, null, 2)}\n`)
  }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(summary.pass ? 0 : 1)
}

main()
