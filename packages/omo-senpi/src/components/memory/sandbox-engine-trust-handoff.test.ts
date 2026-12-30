import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildTrustLaunchEnvironment, type EngineTrustMarker } from "@code-yeongyu/senpi/engine-trust"
import { createTrustDefaults, writeTrustGeneration } from "../../../../omo-native/trust-generation"
import { usePrivateTmpdir } from "../../../../omo-native/test/trust-private-tmpdir"
import { probeBwrapUsability } from "./sandbox-bwrap-probe"
import { rmSyncEfaultTolerant } from "./teardown.test-support"
import { spawnTimeout } from "../../../test-support/spawn-timeout"

usePrivateTmpdir()

const bwrap = process.platform === "linux" ? Bun.which("bwrap") : null
const bwrapUsable = bwrap !== null && (await probeBwrapUsability(bwrap)).usable
const repoRoot = realpathSync(join(import.meta.dir, "..", "..", "..", "..", ".."))
const caPemPath = join(repoRoot, "packages", "omo-native", "test", "fixtures", "ca-trust", "ca.pem")
// The probe runs from a temp directory, where the bare package name does not resolve.
const engineTrustPath = Bun.resolveSync("@code-yeongyu/senpi/engine-trust", import.meta.dir)
const trustStagePath = join(repoRoot, "packages", "omo-native", "trust-stage.ts")
const spawnPayloadPath = join(import.meta.dir, "worker", "spawn-payload.ts")
const sandboxPath = join(import.meta.dir, "sandbox.ts")
const memoryCorePath = join(repoRoot, "packages", "memory-core", "src", "index.ts")

type BoundaryOutcome = {
  readonly ok: boolean
  readonly parentAction?: string
  readonly parentScrubbedMarker?: boolean
  readonly childCode?: number
  readonly childStderr?: string
  readonly childOutcome?: {
    readonly ok: boolean
    readonly action?: string
    readonly adoptedSha256?: string | null
    readonly execCalled?: boolean
    readonly writeProbeCode?: string | null
    readonly errorCode?: string | null
    readonly errorMessage?: string
  }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const childProbeSource = `import { open } from "node:fs/promises"
import { join } from "node:path"
import { adoptedEngineTrust } from ${JSON.stringify(engineTrustPath)}
import { runTrustStage } from ${JSON.stringify(trustStagePath)}
const trustDir = process.env.OMO_TEST_TRUST_DIR ?? ""
let writeProbeCode = null
try {
  const handle = await open(join(trustDir, ".confinement-probe"), "wx", 0o600)
  await handle.close()
  writeProbeCode = "WRITABLE"
} catch (error) {
  writeProbeCode = error instanceof Error && "code" in error ? String(error.code) : String(error)
}
let execCalled = false
try {
  const result = await runTrustStage({
    args: ["-p", "reflect"],
    env: { ...process.env },
    platform: process.platform,
    acquire: async () => ({ certificates: [], fallbackReason: "helper-missing", codes: [] }),
    exec: async () => { execCalled = true },
  })
  process.stdout.write(JSON.stringify({ ok: true, action: result.action, adoptedSha256: adoptedEngineTrust()?.sha256 ?? null, execCalled, writeProbeCode }))
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, writeProbeCode, errorCode: error instanceof Error && "code" in error ? String(error.code) : null, errorMessage: error instanceof Error ? error.message : String(error) }))
}`

const parentDriverSource = `import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { GitMemoryRepo, createReflectionWorktree, discardReflectionWorktree } from ${JSON.stringify(memoryCorePath)}
import { runTrustStage } from ${JSON.stringify(trustStagePath)}
import { prepareReflectionSpawn } from ${JSON.stringify(spawnPayloadPath)}
import { buildSandboxTransform } from ${JSON.stringify(sandboxPath)}
const root = process.env.OMO_TEST_ROOT ?? ""
const scratchHome = process.env.OMO_TEST_HOME ?? ""
const trustDir = process.env.OMO_TEST_TRUST_DIR ?? ""
const agentDir = process.env.OMO_TEST_AGENT_DIR ?? ""
const childProbe = process.env.OMO_TEST_CHILD_PROBE ?? ""
const repoRootDir = process.env.OMO_TEST_REPO_ROOT ?? ""
const parentTrust = process.env.OMO_TEST_PARENT_ADOPTS === "0" ? { action: "none" } : await runTrustStage({
  args: ["-p", "parent"],
  env: process.env,
  platform: process.platform,
  exec: async () => { throw new Error("parent unexpectedly re-executed instead of adopting") },
})
const parentScrubbedMarker = !("SENPI_ENGINE_TRUST" in process.env)
const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "trust-handoff-17681" })
await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\\ndescription: Persona\\n---\\nFixture persona.\\n" }] })
const worktree = await createReflectionWorktree(repo, "trust-handoff-17681", join(root, "worktrees"))
const sessionsDir = join(root, "sessions")
mkdirSync(sessionsDir, { recursive: true })
try {
  const prepared = await prepareReflectionSpawn({
    run: { runId: "reflection-17681", request: { trigger: "manual", conversationIds: [], snapshots: [] } },
    worktree,
    reflectionSessionsDir: sessionsDir,
    category: "quick",
    model: "fixture/model",
    env: { ...process.env, HOME: scratchHome, OMO_HOME: join(scratchHome, ".omo"), OMO_CODING_AGENT_DIR: agentDir, OMO_TEST_TRUST_DIR: trustDir },
    mergePolicy: "auto",
    skillsUsageSource: join(root, "skills.json"),
    memoryUsageSource: join(root, "usage.json"),
    dreamStateSource: join(root, "dream.json"),
    peoplePolicy: { enabled: false, max_entries: 40, max_entry_chars: 200 },
    systemTokenBudget: 30_000,
    systemTokenTarget: 24_000,
    senpiCommand: process.execPath,
    senpiPrefixArgs: [childProbe],
  })
  const transform = buildSandboxTransform({
    policy: "required",
    worktreeDir: prepared.paths.worktree,
    payloadPaths: [prepared.paths.transcript],
    runtimeWrites: [prepared.paths.sessionDir, agentDir],
    command: prepared.command,
    env: prepared.env,
    platform: process.platform,
  })
  const sandboxed = await transform(prepared)
  const args = process.platform === "linux"
    ? (() => {
        const tmpIdx = sandboxed.args.indexOf("--tmpfs")
        const insertAt = tmpIdx === -1 ? sandboxed.args.indexOf("--") : tmpIdx + 2
        return [
          ...sandboxed.args.slice(0, insertAt),
          "--ro-bind", repoRootDir, repoRootDir,
          "--ro-bind", scratchHome, scratchHome,
          "--ro-bind", childProbe, childProbe,
          ...sandboxed.args.slice(insertAt),
        ]
      })()
    : [...sandboxed.args]
  const child = Bun.spawn([sandboxed.command, ...args], { cwd: sandboxed.cwd, env: sandboxed.env, stdout: "pipe", stderr: "pipe" })
  const [childCode, childOut, childStderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  let childOutcome
  try { childOutcome = JSON.parse(childOut) } catch { childOutcome = { ok: false, errorCode: null, errorMessage: childOut || childStderr } }
  process.stdout.write(JSON.stringify({ ok: true, parentAction: parentTrust.action, parentScrubbedMarker, childCode, childStderr, childOutcome }))
} finally {
  await discardReflectionWorktree(repo, worktree.dir, worktree.branch)
}`

function launchEnvironment(env: NodeJS.ProcessEnv, marker: EngineTrustMarker | undefined): NodeJS.ProcessEnv {
  return marker === undefined
    ? env
    : buildTrustLaunchEnvironment(env, { marker, hop: false, platform: process.platform })
}

async function runParentToReflectionChild(parentAdopts: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-17681-trust-")))
  roots.push(root)
  const scratchHome = join(root, "home")
  const omoHome = join(scratchHome, ".omo")
  const trustDir = join(omoHome, "engine-trust")
  const agentDir = join(omoHome, "agent")
  for (const dir of [root, scratchHome, omoHome, trustDir, agentDir]) {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o700)
  }
  const caPem = readFileSync(caPemPath, "utf8")
  const defaults = await createTrustDefaults(trustDir)
  const generation = await writeTrustGeneration(trustDir, [caPem], [], [])
  const parentMarker: EngineTrustMarker = {
    v: 1,
    file: generation.file,
    sha256: generation.sha256,
    user: generation.user,
    automatic: "os",
    fallbackReason: null,
    defaults,
    owner: "standalone",
    restore: {
      NODE_EXTRA_CA_CERTS: null,
      NODE_USE_SYSTEM_CA: null,
      SSL_CERT_FILE: null,
      SSL_CERT_DIR: null,
    },
  }
  const childProbe = join(root, "child-probe.ts")
  const parentDriver = join(root, "parent-driver.ts")
  writeFileSync(childProbe, childProbeSource)
  writeFileSync(parentDriver, parentDriverSource)
  const parentEnv = launchEnvironment(
    {
      PATH: process.env.PATH,
      HOME: scratchHome,
      OMO_HOME: omoHome,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      OMO_TEST_ROOT: root,
      OMO_TEST_HOME: scratchHome,
      OMO_TEST_TRUST_DIR: trustDir,
      OMO_TEST_AGENT_DIR: agentDir,
      OMO_TEST_CHILD_PROBE: childProbe,
      OMO_TEST_REPO_ROOT: repoRoot,
      OMO_TEST_PARENT_ADOPTS: parentAdopts ? "1" : "0",
    },
    parentAdopts ? parentMarker : undefined,
  )
  const parent = Bun.spawn([process.execPath, parentDriver], {
    cwd: repoRoot,
    env: parentEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: spawnTimeout(),
  })
  const [code, stdout, stderr] = await Promise.all([
    parent.exited,
    new Response(parent.stdout).text(),
    new Response(parent.stderr).text(),
  ])
  if (code !== 0) {
    throw new Error(
      `parent driver exited ${code}; stderr: ${stderr.slice(0, 2_000)}; stdout: ${stdout.slice(0, 2_000)}`,
    )
  }
  return { trustDir, parentMarker, outcome: JSON.parse(stdout) as BoundaryOutcome }
}

const sandboxRuns = process.platform === "darwin" || bwrapUsable

test.skipIf(!sandboxRuns)(
  "#given a parent that adopted engine trust #when a reflection child runs in the real OS sandbox #then it adopts that generation and cannot write the trust directory (#17681)",
  async () => {
    // given / when
    const { trustDir, parentMarker, outcome } = await runParentToReflectionChild(true)

    // then
    expect(outcome).toEqual({
      ok: true,
      parentAction: "adopt",
      parentScrubbedMarker: true,
      childCode: 0,
      childStderr: "",
      childOutcome: {
        ok: true,
        action: "adopt",
        adoptedSha256: parentMarker.sha256,
        execCalled: false,
        writeProbeCode: process.platform === "darwin" ? "EPERM" : "EROFS",
      },
    })
    expect(readdirSync(trustDir).filter((name) => name.endsWith(".pem"))).toEqual([`${parentMarker.sha256}.pem`])
  },
)

test.skipIf(!sandboxRuns)(
  "#given a parent with no engine trust to hand over #when a reflection child runs in the real OS sandbox #then it imports into its private temp directory instead of dying on the refused write (#17681)",
  async () => {
    // given / when
    const { trustDir, parentMarker, outcome } = await runParentToReflectionChild(false)

    // then
    expect(outcome.childOutcome).toEqual({
      ok: true,
      action: "import-exec",
      adoptedSha256: null,
      execCalled: true,
      writeProbeCode: process.platform === "darwin" ? "EPERM" : "EROFS",
    })
    expect(readdirSync(trustDir).filter((name) => name.endsWith(".pem"))).toEqual([`${parentMarker.sha256}.pem`])
  },
)
