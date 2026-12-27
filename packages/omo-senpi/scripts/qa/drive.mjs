#!/usr/bin/env node
// allow: SIZE_OK - this live driver keeps its before/run/after isolation evidence lifecycle in one auditable flow.
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  changedSnapshotPaths,
  classifyObservedChanges,
  digestDirectory,
  isolationVerdict,
  OBSERVATION_LIMITS,
  PROTECTED_STATE_FILES,
  scopedIsolationVerdict,
  snapshotDirectory,
  snapshotProtectedState,
  directoryIdentityAvailable,
} from "./isolation-state.mjs"
import { isolatedChildEnv } from "./sandbox-child-env.mjs"

export { changedSnapshotPaths, credentialDigest, digestDirectory, snapshotDirectory } from "./isolation-state.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, "..", "..")
const repoRoot = resolve(packageRoot, "..", "..")
const pluginRoot = join(packageRoot, "plugin")
const mockProviderEntry = join(scriptDir, "mock-provider", "index.ts")
const environmentReceiptEntry = join(scriptDir, "environment-receipt.ts")
const realSenpiAgentDir = join(homedir(), ".senpi", "agent")
const realOmoAgentDir = join(homedir(), ".omo", "agent")
const commentCheckerHeader = "comment-checker found issues in"
const environmentReceiptFile = ".omo-senpi-qa-environment.json"

// The isolation verdict combines protected snapshots with every observed nonvolatile change.
// Bounded recursive observations remain explicit and never claim whole-home completeness.

export function createSandbox() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-senpi-qa-")))
  const cwd = join(root, "project")
  const agentDir = join(root, "agent")
  const xdgConfigHome = join(root, "xdg")
  const xdgDataHome = join(root, "xdg-data")
  const xdgCacheHome = join(root, "xdg-cache")
  const homeDir = join(root, "home")
  return {
    root,
    cwd,
    agentDir,
    xdgConfigHome,
    xdgDataHome,
    xdgCacheHome,
    homeDir,
    canonicalCwd: cwd,
  }
}

export function seedSandbox({ cwd, agentDir, xdgConfigHome, xdgDataHome, xdgCacheHome, homeDir, canonicalCwd }) {
  mkdirp(cwd)
  mkdirp(agentDir)
  // senpi's checkRpcKeyParents refuses to launch a task host when agentDir is writable by group or
  // others (umask 0002 on Linux produces 0775); pin 0700 so every sandbox daemon starts reliably.
  if (process.platform !== "win32") chmodSync(agentDir, 0o700)
  if (homeDir !== undefined) mkdirp(homeDir)
  // The omo config loader reads the user scope from XDG_CONFIG_HOME; without an isolated one every
  // lane inherits the developer's real ~/.config/omo agents and categories and stops being reproducible.
  if (xdgConfigHome !== undefined) mkdirp(xdgConfigHome)
  if (xdgDataHome !== undefined) mkdirp(xdgDataHome)
  if (xdgCacheHome !== undefined) mkdirp(xdgCacheHome)
  const settings = {
    defaultProjectTrust: "ask",
    packages: [pluginRoot],
  }
  writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`)
  writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [canonicalCwd]: true }, null, 2)}\n`)
}

// Process-mode task children run as sessions of the task daemon, and the daemon loads extensions from
// its launch spec ONLY (never the parent's `-e`). So a driver whose children need a mock provider gives
// the sandbox its own copy of the plugin, lists the provider in that copy's daemon launch spec, and points
// the sandbox settings at the copy. The repo's plugin and any real install stay untouched.
export function seedDaemonMockProvider(sandbox, providerEntry, providerName, sourcePluginRoot = pluginRoot) {
  const sandboxPlugin = join(sandbox.root, "plugin")
  cpSync(sourcePluginRoot, sandboxPlugin, { recursive: true })
  copyFileSync(providerEntry, join(sandboxPlugin, providerName))
  const specPath = join(sandboxPlugin, "daemon-launch-spec.json")
  const spec = JSON.parse(readFileSync(specPath, "utf8"))
  if (!spec.core.extensions.includes(`./${providerName}`)) spec.core.extensions.push(`./${providerName}`)
  writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`)
  chmodSync(specPath, 0o600)
  const settingsPath = join(sandbox.agentDir, "settings.json")
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
  writeFileSync(settingsPath, `${JSON.stringify({ ...settings, packages: [sandboxPlugin] }, null, 2)}\n`)
  return sandboxPlugin
}

function sandboxDaemonPids(agentDir) {
  const root = join(agentDir, "rpc-host-daemon")
  if (!existsSync(root)) return []
  const pids = new Set()
  const recordPid = (filePath) => {
    if (!existsSync(filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"))
      if (typeof parsed?.pid === "number" && parsed.pid > 0 && parsed.pid !== process.pid) pids.add(parsed.pid)
      if (typeof parsed?.generation_dir === "string")
        recordPid(join(dirname(filePath), parsed.generation_dir, "host.pid"))
    } catch {
      // ignore torn or missing pid metadata during teardown
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const endpointDir = join(root, entry.name)
    recordPid(join(endpointDir, "host.pid"))
    const gensDir = join(endpointDir, "generations")
    if (!existsSync(gensDir)) continue
    for (const gen of readdirSync(gensDir, { withFileTypes: true })) {
      if (gen.isDirectory()) recordPid(join(gensDir, gen.name, "host.pid"))
    }
  }
  return [...pids]
}

function stopSandboxDaemon(agentDir) {
  const roots = sandboxDaemonPids(agentDir)
  if (roots.length === 0) return
  const targets = new Set(roots)
  if (process.platform !== "win32") {
    for (const pid of roots) {
      const children = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
      for (const line of (children.stdout ?? "").split(/\r?\n/)) {
        const childPid = Number(line.trim())
        if (Number.isInteger(childPid) && childPid > 0 && childPid !== process.pid) targets.add(childPid)
      }
    }
  }
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already exited
    }
  }
}

export function cleanupSandbox(sandbox) {
  if (sandbox?.agentDir !== undefined) stopSandboxDaemon(sandbox.agentDir)
  rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
}

export function resolveCommentCheckerBin() {
  try {
    const require = createRequire(join(repoRoot, "package.json"))
    return require.resolve("@code-yeongyu/comment-checker/cli.js")
  } catch {
    return null
  }
}

function runSelfTest() {
  const sandbox = createSandbox()
  try {
    seedSandbox(sandbox)
    const trust = JSON.parse(readFileSync(join(sandbox.agentDir, "trust.json"), "utf8"))
    if (trust[sandbox.canonicalCwd] !== true) throw new Error("trust.json missing canonical cwd")
    if (sandbox.agentDir === process.env.SENPI_CODING_AGENT_DIR) throw new Error("sandbox reused caller agent dir")
    if (sandbox.xdgConfigHome === process.env.XDG_CONFIG_HOME) throw new Error("sandbox reused caller xdg config home")
    if (!existsSync(sandbox.xdgConfigHome)) throw new Error("sandbox xdg config home missing")
    const before = digestDirectory(join(sandbox.root, "missing"))
    if (before !== "absent") throw new Error("missing directory digest should be absent")
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
}

function runSenpi(senpiBin, sandbox, prompt, script, extraEnv = {}) {
  writeFileSync(join(sandbox.cwd, "mock-script.json"), `${JSON.stringify(script, null, 2)}\n`)
  return spawnSync(
    senpiBin,
    [
      "-e",
      environmentReceiptEntry,
      "-e",
      mockProviderEntry,
      "-p",
      "--provider",
      "omo-mock",
      "--model",
      "mock-1",
      prompt,
    ],
    {
      cwd: sandbox.cwd,
      env: {
        ...isolatedChildEnv(process.env, sandbox.agentDir),
        ...extraEnv,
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
      },
      encoding: "utf8",
      timeout: 60_000,
    },
  )
}

function seedCertificationRoots(sandbox) {
  for (const agentDir of [join(sandbox.homeDir, ".senpi", "agent"), join(sandbox.homeDir, ".omo", "agent")]) {
    mkdirp(agentDir)
    for (const name of PROTECTED_STATE_FILES) writeFileSync(join(agentDir, name), "{}\n")
    writeFileSync(join(agentDir, "persistent-state.json"), "{}\n")
  }
  for (const root of [sandbox.xdgConfigHome, sandbox.xdgDataHome, sandbox.xdgCacheHome])
    writeFileSync(join(root, ".qa-sentinel"), "controlled\n")
}

function snapshotCertificationRoots(sandbox) {
  return [
    {
      name: "HOME_DEFAULT_SENPI_AGENT",
      path: join(sandbox.homeDir, ".senpi", "agent"),
    },
    {
      name: "HOME_DEFAULT_OMO_AGENT",
      path: join(sandbox.homeDir, ".omo", "agent"),
    },
    { name: "XDG_CONFIG_HOME", path: sandbox.xdgConfigHome },
    { name: "XDG_DATA_HOME", path: sandbox.xdgDataHome },
  ].map(({ name, path }) => ({
    name,
    path,
    snapshot: directoryIdentityAvailable()
      ? snapshotDirectory(path)
      : {
          snapshot: new Map(),
          complete: false,
          truncated: false,
          errors: [{ path: ".", code: "DIRECTORY_IDENTITY_UNAVAILABLE" }],
          bytesRead: 0,
          domain: "nonvolatile-home",
        },
  }))
}

function snapshotRealObserved(path) {
  if (directoryIdentityAvailable()) return snapshotDirectory(path)
  return {
    snapshot: new Map(),
    complete: false,
    truncated: false,
    errors: [{ path: ".", code: "DIRECTORY_IDENTITY_UNAVAILABLE" }],
    bytesRead: 0,
    domain: "nonvolatile-home",
  }
}

function certificationEnvironmentObserved(sandbox) {
  const receiptPath = join(sandbox.cwd, environmentReceiptFile)
  if (!existsSync(receiptPath)) return false
  let receipt
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
  if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) return false
  const expected = {
    HOME: sandbox.homeDir,
    USERPROFILE: sandbox.homeDir,
    XDG_CONFIG_HOME: sandbox.xdgConfigHome,
    XDG_DATA_HOME: sandbox.xdgDataHome,
    XDG_CACHE_HOME: sandbox.xdgCacheHome,
    SENPI_CODING_AGENT_DIR: sandbox.agentDir,
  }
  return Object.entries(expected).every(([name, value]) => receipt[name] === value)
}

function main() {
  const providedSenpiCodingAgentDir = process.env.SENPI_CODING_AGENT_DIR ? "IGNORED" : "unset"
  const isolationBefore = {
    senpiProtected: snapshotProtectedState(realSenpiAgentDir),
    omoProtected: snapshotProtectedState(realOmoAgentDir),
    senpiObserved: snapshotRealObserved(realSenpiAgentDir),
    omoObserved: snapshotRealObserved(realOmoAgentDir),
  }
  const sandbox = createSandbox()
  let certificationBefore
  let commentChecker = "NOT-RUN"
  let ultraworkInjected = false
  let result = "FAIL"
  let reason

  try {
    seedSandbox(sandbox)
    seedCertificationRoots(sandbox)
    certificationBefore = snapshotCertificationRoots(sandbox)

    const senpiBin = process.env.SENPI_BIN?.trim() || "senpi"
    if (senpiBin.includes("/") && !existsSync(senpiBin)) {
      result = "SKIP"
      reason = "senpi-binary-unavailable"
      return printResult({
        result,
        reason,
        ultraworkInjected,
        commentChecker,
        isolationBefore,
        certificationBefore,
        sandbox,
        providedSenpiCodingAgentDir,
      })
    }

    const resolvedSenpi = senpiBin.includes("/") ? senpiBin : findOnPath(senpiBin)
    if (resolvedSenpi === null) {
      result = "SKIP"
      reason = "senpi-binary-unavailable"
      return printResult({
        result,
        reason,
        ultraworkInjected,
        commentChecker,
        isolationBefore,
        certificationBefore,
        sandbox,
        providedSenpiCodingAgentDir,
      })
    }

    const ultrawork = runSenpi(resolvedSenpi, sandbox, "ulw please respond", {
      steps: [{ type: "text", text: "ultrawork scenario complete" }],
    })
    ultraworkInjected = ultrawork.status === 0 && readSandboxText(sandbox.agentDir).includes("<ultrawork-mode>")

    const checkerBin = resolveCommentCheckerBin()
    if (checkerBin === null) {
      commentChecker = "SKIPPED-no-binary"
    } else {
      const checker = runSenpi(
        resolvedSenpi,
        sandbox,
        "write qa slop",
        {
          steps: [
            {
              type: "tool_call",
              name: "write",
              arguments: {
                path: "qa-slop.ts",
                content:
                  "// this function adds two numbers\nexport function add(a: number, b: number) { return a + b }\n",
              },
            },
            { type: "text", text: "done" },
          ],
        },
        { OMO_COMMENT_CHECKER_BIN: checkerBin },
      )
      commentChecker =
        checker.status === 0 && readSandboxText(sandbox.agentDir).includes(commentCheckerHeader) ? "PASS" : "FAIL"
    }

    const scenario = runScenarioFile(resolvedSenpi, sandbox)
    result =
      ultraworkInjected &&
      (commentChecker === "PASS" || commentChecker === "SKIPPED-no-binary") &&
      (scenario === null || scenario.result === "PASS")
        ? "PASS"
        : "FAIL"
    return printResult({
      scenario,
      result,
      reason,
      ultraworkInjected,
      commentChecker,
      isolationBefore,
      certificationBefore,
      sandbox,
      providedSenpiCodingAgentDir,
    })
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
}

// `--scenario <file.json>` = {prompt, steps, expect: string[], transcriptOut?}: one extra scripted
// session in the same sandbox (for example a prompt that loads a bundled skill and runs its scripts);
// PASS when it exits 0 and every expected string appears in the sandbox agent-dir text.
function runScenarioFile(senpiBin, sandbox) {
  const index = process.argv.indexOf("--scenario")
  if (index < 0) return null
  const spec = JSON.parse(readFileSync(process.argv[index + 1], "utf8"))
  const run = runSenpi(senpiBin, sandbox, spec.prompt, { steps: spec.steps })
  const text = readSandboxText(sandbox.agentDir)
  if (spec.transcriptOut) writeFileSync(spec.transcriptOut, text)
  const missing = spec.expect.filter((needle) => !text.includes(needle))
  return {
    result: run.status === 0 && missing.length === 0 ? "PASS" : "FAIL",
    exitStatus: run.status,
    expected: spec.expect,
    missing,
    ...(spec.transcriptOut ? { transcriptOut: spec.transcriptOut } : {}),
  }
}

function printResult({
  scenario = null,
  result,
  reason,
  ultraworkInjected,
  commentChecker,
  isolationBefore,
  certificationBefore,
  sandbox,
  providedSenpiCodingAgentDir,
}) {
  const senpiProtectedAfter = snapshotProtectedState(realSenpiAgentDir)
  const omoProtectedAfter = snapshotProtectedState(realOmoAgentDir)
  const senpiObservedAfter = snapshotRealObserved(realSenpiAgentDir)
  const omoObservedAfter = snapshotRealObserved(realOmoAgentDir)
  const realSenpiObservedChangedPaths = changedSnapshotPaths(
    isolationBefore.senpiObserved.snapshot,
    senpiObservedAfter.snapshot,
  )
  const realOmoObservedChangedPaths = changedSnapshotPaths(
    isolationBefore.omoObserved.snapshot,
    omoObservedAfter.snapshot,
  )
  const senpiObserved = classifyObservedChanges(realSenpiObservedChangedPaths)
  const omoObserved = classifyObservedChanges(realOmoObservedChangedPaths)
  const senpiVerdict = isolationVerdict({
    beforeProtected: isolationBefore.senpiProtected,
    afterProtected: senpiProtectedAfter,
    beforeObserved: isolationBefore.senpiObserved,
    afterObserved: senpiObservedAfter,
    observedChangedPaths: realSenpiObservedChangedPaths,
  })
  const omoVerdict = isolationVerdict({
    beforeProtected: isolationBefore.omoProtected,
    afterProtected: omoProtectedAfter,
    beforeObserved: isolationBefore.omoObserved,
    afterObserved: omoObservedAfter,
    observedChangedPaths: realOmoObservedChangedPaths,
  })
  const certificationAfter = snapshotCertificationRoots(sandbox)
  const certificationVerdict = scopedIsolationVerdict(
    certificationBefore.map(({ name, snapshot }, index) => ({
      name,
      before: snapshot,
      after: certificationAfter[index].snapshot,
    })),
  )
  const environmentObserved = certificationEnvironmentObserved(sandbox)
  const realHomeIsolationCertified = directoryIdentityAvailable() && senpiVerdict.untouched && omoVerdict.untouched
  const payload = {
    result,
    ...(reason ? { reason } : {}),
    ultraworkInjected,
    commentChecker,
    ...(scenario ? { scenario } : {}),
    isolationCertified: result === "PASS" && environmentObserved && certificationVerdict.certified,
    realHomeIsolationCertified,
    certificationLane: "controlled-environment-roots",
    certificationEnvironmentObserved: environmentObserved,
    certificationRoots: certificationBefore.map(({ name }) => name),
    certificationRootsComplete: certificationVerdict.complete,
    certificationRootsTruncated: certificationVerdict.truncated,
    certificationChangedPaths: certificationVerdict.changedPaths,
    certificationErrors: certificationVerdict.errors,
    certificationBytesRead: certificationVerdict.bytesRead,
    certificationLimits: OBSERVATION_LIMITS,
    realSenpiUntouched: directoryIdentityAvailable() && senpiVerdict.untouched,
    realSenpiChangedPaths: senpiVerdict.changedPaths,
    realSenpiProtectedStateComplete: isolationBefore.senpiProtected.complete && senpiProtectedAfter.complete,
    realSenpiProtectedErrors: protectedErrors(isolationBefore.senpiProtected, senpiProtectedAfter),
    realOmoUntouched: directoryIdentityAvailable() && omoVerdict.untouched,
    realOmoChangedPaths: omoVerdict.changedPaths,
    realOmoProtectedStateComplete: isolationBefore.omoProtected.complete && omoProtectedAfter.complete,
    realOmoProtectedErrors: protectedErrors(isolationBefore.omoProtected, omoProtectedAfter),
    realSenpiObservedChangedPaths,
    realSenpiVolatileChangedPaths: senpiObserved.volatile,
    realSenpiProtectedObservedChangedPaths: senpiObserved.protectedState,
    realSenpiOtherObservedChangedPaths: senpiObserved.other,
    realOmoObservedChangedPaths,
    realOmoVolatileChangedPaths: omoObserved.volatile,
    realOmoProtectedObservedChangedPaths: omoObserved.protectedState,
    realOmoOtherObservedChangedPaths: omoObserved.other,
    realSenpiObservationDomain: senpiObservedAfter.domain,
    realSenpiNonvolatileObservationComplete:
      directoryIdentityAvailable() && isolationBefore.senpiObserved.complete && senpiObservedAfter.complete,
    realSenpiNonvolatileObservationTruncated: isolationBefore.senpiObserved.truncated || senpiObservedAfter.truncated,
    realSenpiNonvolatileObservationErrors: [...isolationBefore.senpiObserved.errors, ...senpiObservedAfter.errors],
    realSenpiNonvolatileObservationBytesRead: isolationBefore.senpiObserved.bytesRead + senpiObservedAfter.bytesRead,
    realOmoObservationDomain: omoObservedAfter.domain,
    realOmoNonvolatileObservationComplete:
      directoryIdentityAvailable() && isolationBefore.omoObserved.complete && omoObservedAfter.complete,
    realOmoNonvolatileObservationTruncated: isolationBefore.omoObserved.truncated || omoObservedAfter.truncated,
    realOmoNonvolatileObservationErrors: [...isolationBefore.omoObserved.errors, ...omoObservedAfter.errors],
    realOmoNonvolatileObservationBytesRead: isolationBefore.omoObserved.bytesRead + omoObservedAfter.bytesRead,
    protectedStateFiles: PROTECTED_STATE_FILES,
    observationLimits: OBSERVATION_LIMITS,
    realHomesChecked: [realSenpiAgentDir, realOmoAgentDir],
    providedSenpiCodingAgentDir,
    sandboxAgentDir: sandbox.agentDir,
    sandboxCwd: sandbox.cwd,
  }
  console.log(JSON.stringify(payload))
}

function protectedErrors(before, after) {
  return [
    ...before.errors.map((error) => ({ phase: "before", ...error })),
    ...after.errors.map((error) => ({ phase: "after", ...error })),
  ]
}

function collectFiles(root, files) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) collectFiles(path, files)
    else if (entry.isFile()) files.push(path)
  }
}

function readSandboxText(root) {
  if (!existsSync(root)) return ""
  const files = []
  collectFiles(root, files)
  return files
    .filter(
      (file) => file.endsWith(".json") || file.endsWith(".jsonl") || file.endsWith(".log") || file.endsWith(".md"),
    )
    .map((file) => readFileSync(file, "utf8"))
    .join("\n")
}

function mkdirp(path) {
  spawnSync("mkdir", ["-p", path])
}

function findOnPath(bin) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(dir || ".", bin)
    if (existsSync(candidate)) return candidate
  }
  return null
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--self-test")) {
    runSelfTest()
    console.log("SELF-TEST OK")
  } else {
    main()
  }
}
