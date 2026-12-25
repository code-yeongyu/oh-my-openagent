// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Startup / update / install-repair machinery (S6-K01..K10, W10) as
// real state machines over injected deps. Nothing here spawns a
// process, opens a socket, or runs a timer: the update runner, the
// fetcher, and the detached-spawn dep are injected by the host/lead,
// and file state lives under the injected dataDir. Absent deps refuse
// by exact name instead of pretending to mutate the install.
//
// Rows: K01 fast version report, K02 boot bootstrap identity record,
// K03 startup debt recovery, K04 install repair (journaled,
// idempotent), K05 retired venv-blocker compat shape, K06 update
// takeover handoff, K07 update pipeline (snapshot -> download ->
// apply -> verify -> receipt), K08 image-managed install refusal
// contract, K09 generation-based package-manager sync shape,
// K10 relaunch argv builder + detached spawn dep.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export interface HermesCommandRunner {
  run(argv: readonly string[], opts?: { cwd?: string; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }> | { exitCode: number; stdout: string; stderr: string }
}

export interface HermesUpdateFetcher {
  fetchLatestVersion(): Promise<string> | string
  downloadVersion(version: string): Promise<{ stagingDir: string }> | { stagingDir: string }
}

export interface HermesDetachedSpawner {
  spawnDetached(argv: readonly string[], opts?: { cwd?: string }): Promise<{ pid: number }> | { pid: number }
}

export interface HermesStartupUpdateDeps {
  dataDir: string
  runner?: HermesCommandRunner
  fetcher?: HermesUpdateFetcher
  spawnDetached?: HermesDetachedSpawner
  readGitHead?: () => string | undefined
  nowMs?: () => number
  env?: NodeJS.ProcessEnv
  version?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hermesDir(dataDir: string): string {
  return join(dataDir, "hermes")
}

function identityRecordPath(dataDir: string): string {
  return join(hermesDir(dataDir), ".hermes-bootstrap.json")
}

// ---------------------------------------------------------------------------
// K01 fast version report (stdlib-only shape, computed from deps)
// ---------------------------------------------------------------------------

export interface HermesFastVersionReport {
  version: string
  installDir: string
  installMethod: string
  isContainer: boolean
  activeProfile: string | null
  updateStatus: { state: "unknown" | "current" | "behind" | "refused"; latestVersion?: string; behindBy?: number }
}

export function hermesFastVersionReport(input: {
  version: string
  installDir: string
  installMethod?: string
  env?: NodeJS.ProcessEnv
  latestVersion?: string
  compareVersions?: (a: string, b: string) => number
}): HermesFastVersionReport {
  const env = input.env ?? {}
  const isContainer =
    env["container"] !== undefined || existsSync("/.dockerenv") || env["HERMES_CONTAINER"] !== undefined
  const updateStatus: HermesFastVersionReport["updateStatus"] =
    input.latestVersion === undefined
      ? { state: "unknown" }
      : compareSemver(input.version, input.latestVersion) < 0
        ? { state: "behind", latestVersion: input.latestVersion }
        : { state: "current", latestVersion: input.latestVersion }
  return {
    version: input.version,
    installDir: input.installDir,
    installMethod: input.installMethod ?? "standalone",
    isContainer,
    activeProfile: typeof env["HERMES_PROFILE"] === "string" && env["HERMES_PROFILE"] !== "" ? env["HERMES_PROFILE"] : null,
    updateStatus,
  }
}

/** Numeric dotted-version compare: negative when a < b. Non-numeric segments compare lexically per segment. */
export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".")
  const pb = b.replace(/^v/, "").split(".")
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i] ?? "0"
    const sb = pb[i] ?? "0"
    const na = Number(sa)
    const nb = Number(sb)
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na < nb ? -1 : 1
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1
    }
  }
  return 0
}

// ---------------------------------------------------------------------------
// K02 boot bootstrap identity record + K03 debt recovery
// ---------------------------------------------------------------------------

export interface HermesBootStep {
  id: string
  status: "ok" | "owed" | "recovered" | "skipped" | "refused"
  detail: string
}

export interface HermesBootSequenceResult {
  versionReport: HermesFastVersionReport
  steps: HermesBootStep[]
  needsBootstrap: boolean
  identity: { gitHead?: string; version: string; updatedAtMs: number } | undefined
}

interface IdentityRecord {
  gitHead?: string
  version: string
  updatedAtMs: number
}

function readIdentityRecord(dataDir: string): IdentityRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(identityRecordPath(dataDir), "utf8")) as IdentityRecord
    if (typeof raw.version !== "string") return undefined
    return raw
  } catch {
    return undefined
  }
}

function writeIdentityRecord(dataDir: string, record: IdentityRecord): void {
  mkdirSync(hermesDir(dataDir), { recursive: true })
  writeFileSync(identityRecordPath(dataDir), JSON.stringify(record, null, 2))
}

/**
 * Boot sequence state machine (parent-watchdog shape): fast version
 * probe -> identity read -> owed-bootstrap decision -> debt recovery
 * (pending fleet-restart warning record, quarantined `.old`
 * leftovers sweep) -> identity write. Every step is reported; a
 * missing dep degrades that step to skipped, never throws.
 * The `update` verb skips the bootstrap entirely (upstream parity).
 */
export async function runHermesBootSequence(deps: HermesStartupUpdateDeps & { skipBootstrap?: boolean; installDir?: string }): Promise<HermesBootSequenceResult> {
  const now = deps.nowMs ?? Date.now
  const version = deps.version ?? "0.1.0"
  const env = deps.env ?? process.env
  const steps: HermesBootStep[] = []
  const gitHead = deps.readGitHead?.()
  const identity = readIdentityRecord(deps.dataDir)
  const needsBootstrap =
    deps.skipBootstrap !== true &&
    (identity === undefined || (gitHead !== undefined && identity.gitHead !== gitHead) || identity.version !== version)
  steps.push({
    id: "fast-version",
    status: "ok",
    detail: `version ${version} probed before heavy imports`,
  })
  steps.push({
    id: "identity",
    status: identity === undefined ? "owed" : "ok",
    detail: identity === undefined ? "no bootstrap identity record" : `recorded head ${identity.gitHead ?? "(none)"} version ${identity.version}`,
  })
  if (deps.skipBootstrap === true) {
    steps.push({ id: "boot-bootstrap", status: "skipped", detail: "skipped for the update verb (upstream parity)" })
  } else if (needsBootstrap) {
    steps.push({ id: "boot-bootstrap", status: "owed", detail: "owed post-update/config-migration steps recorded for the host to run once" })
  } else {
    steps.push({ id: "boot-bootstrap", status: "ok", detail: "identity current; no owed steps" })
  }
  // K03: pending fleet-restart warning record.
  const fleetRecord = join(hermesDir(deps.dataDir), "pending-fleet-restart.json")
  if (existsSync(fleetRecord)) {
    steps.push({ id: "fleet-restart-warning", status: "recovered", detail: "pending fleet-restart warning surfaced from a previous update" })
  } else {
    steps.push({ id: "fleet-restart-warning", status: "ok", detail: "no pending fleet restart" })
  }
  // K03: quarantined leftover sweep (`.old` siblings of the install dir).
  const installDir = deps.installDir ?? deps.dataDir
  let quarantined = 0
  try {
    for (const name of readdirSync(installDir)) {
      if (name.includes(".old")) quarantined += 1
    }
  } catch {
    quarantined = 0
  }
  steps.push({
    id: "quarantine-sweep",
    status: quarantined > 0 ? "recovered" : "ok",
    detail: quarantined > 0 ? `${quarantined} quarantined leftover(s) present; host cleanup owns removal` : "no quarantined leftovers",
  })
  steps.push({
    id: "install-repair-probe",
    status: deps.runner === undefined ? "skipped" : "ok",
    detail: deps.runner === undefined ? "no runner dep; repair probe skipped" : "runner dep present; repair available on demand",
  })
  const nextIdentity: IdentityRecord = {
    ...(gitHead !== undefined ? { gitHead } : {}),
    version,
    updatedAtMs: now(),
  }
  if (deps.skipBootstrap !== true) {
    try {
      writeIdentityRecord(deps.dataDir, nextIdentity)
    } catch (err) {
      steps.push({ id: "identity-write", status: "refused", detail: `identity write failed: ${errText(err)}` })
    }
  }
  return {
    versionReport: hermesFastVersionReport({ version, installDir, env }),
    steps,
    needsBootstrap,
    identity: nextIdentity,
  }
}

/** Parent-watchdog predicate (no timer here; the daemon owns cadence). */
export function evaluateHermesParentWatchdog(input: {
  pid: number
  ppid: number
  parentAlive: boolean
  unsupervisedPid1?: boolean
}): { action: "continue" | "exit"; reason: string } {
  if (input.unsupervisedPid1 === true && input.ppid === 1) {
    return { action: "continue", reason: "pid 1 parent is expected for a detached daemon; only a warning is warranted" }
  }
  if (input.ppid <= 1) return { action: "continue", reason: "parent is init/launcher; no watchdog action" }
  if (!input.parentAlive) return { action: "exit", reason: `parent pid ${input.ppid} is gone; exiting instead of orphaning the session` }
  return { action: "continue", reason: "parent alive" }
}

// ---------------------------------------------------------------------------
// K08 update refusal contract + K07 update pipeline
// ---------------------------------------------------------------------------

export const HERMES_IMAGE_MANAGED_INSTALL_KINDS: readonly string[] = ["docker", "nix", "apt", "desktop-app", "launcher", "commit-build"]

export type HermesUpdatePlan =
  | {
      ok: true
      currentVersion: string
      targetVersion?: string
      stages: string[]
      installKind: string
    }
  | { ok: false; code: "image_managed_install" | "runner_not_configured" | "fetcher_not_configured"; error: string; remediation?: string; exitCode: 2; installKind?: string }

export function planHermesUpdate(input: {
  currentVersion: string
  latestVersion?: string
  installKind?: string
  deps?: Pick<HermesStartupUpdateDeps, "runner" | "fetcher">
  apply?: boolean
}): HermesUpdatePlan {
  const installKind = input.installKind ?? "standalone"
  if ((HERMES_IMAGE_MANAGED_INSTALL_KINDS as readonly string[]).includes(installKind)) {
    return {
      ok: false,
      code: "image_managed_install",
      error: `update refused: this install is image-managed (${installKind}); the image owner applies updates`,
      remediation:
        installKind === "docker"
          ? "rebuild or pull the container image (`docker compose pull && docker compose up -d`)"
          : installKind === "nix"
            ? "update via your Nix flake/home-manager generation"
            : installKind === "apt"
              ? "update via your package manager (`apt upgrade`)"
              : "update through the owning installer/launcher, then rerun `update --check`",
      exitCode: 2,
      installKind,
    }
  }
  if (input.apply === true) {
    if (input.deps?.runner === undefined) {
      return {
        ok: false,
        code: "runner_not_configured",
        error: "update apply refused: no 'runner' dep configured; the apply stages have no executor (exact-name refusal)",
        exitCode: 2,
        installKind,
      }
    }
    if (input.deps?.fetcher === undefined) {
      return {
        ok: false,
        code: "fetcher_not_configured",
        error: "update apply refused: no 'fetcher' dep configured; the download stage has no source (exact-name refusal)",
        exitCode: 2,
        installKind,
      }
    }
  }
  return {
    ok: true,
    currentVersion: input.currentVersion,
    targetVersion: input.latestVersion,
    stages: ["snapshot", "download", "sync-dependencies", "apply", "verify", "receipt"],
    installKind,
  }
}

export interface HermesUpdateReceipt {
  fromVersion: string
  toVersion: string
  startedAtMs: number
  finishedAtMs: number
  stages: Array<{ name: string; status: "ok" | "failed" | "skipped"; detail: string }>
  ok: boolean
}

/**
 * Executes the update pipeline stages through injected deps:
 * snapshot (backup hook dep), download (fetcher), dependency sync +
 * apply (runner argv), verify (version re-probe). Writes a receipt
 * record under dataDir/hermes/update-receipt.json. Any absent dep
 * refuses by exact name before any stage runs.
 */
export async function applyHermesUpdatePlan(input: {
  currentVersion: string
  targetVersion: string
  stagingArgv?: readonly string[]
  deps: HermesStartupUpdateDeps & { snapshot?: () => Promise<void> | void }
}): Promise<{ ok: true; receipt: HermesUpdateReceipt } | { ok: false; code: string; error: string }> {
  const { deps } = input
  if (deps.runner === undefined) {
    return { ok: false, code: "runner_not_configured", error: "update apply refused: no 'runner' dep configured (exact-name refusal)" }
  }
  if (deps.fetcher === undefined) {
    return { ok: false, code: "fetcher_not_configured", error: "update apply refused: no 'fetcher' dep configured (exact-name refusal)" }
  }
  const now = deps.nowMs ?? Date.now
  const startedAtMs = now()
  const stages: HermesUpdateReceipt["stages"] = []
  const fail = (name: string, detail: string): { ok: false; code: string; error: string } => {
    stages.push({ name, status: "failed", detail })
    return { ok: false, code: "update_stage_failed", error: `update stage '${name}' failed: ${detail}` }
  }
  try {
    if (deps.snapshot !== undefined) {
      await deps.snapshot()
      stages.push({ name: "snapshot", status: "ok", detail: "pre-update snapshot captured" })
    } else {
      stages.push({ name: "snapshot", status: "skipped", detail: "no snapshot dep configured" })
    }
    const downloaded = await deps.fetcher.downloadVersion(input.targetVersion)
    stages.push({ name: "download", status: "ok", detail: `staged at ${downloaded.stagingDir}` })
    const sync = await deps.runner.run(["hermes-pm", "sync", "--generation", input.targetVersion])
    if (sync.exitCode !== 0) return fail("sync-dependencies", sync.stderr.trim() || `exit ${sync.exitCode}`)
    stages.push({ name: "sync-dependencies", status: "ok", detail: "generation synced" })
    const applyArgv = input.stagingArgv ?? ["hermes-pm", "activate", "--generation", input.targetVersion]
    const applied = await deps.runner.run(applyArgv)
    if (applied.exitCode !== 0) return fail("apply", applied.stderr.trim() || `exit ${applied.exitCode}`)
    stages.push({ name: "apply", status: "ok", detail: "generation activated" })
    const verify = await deps.runner.run(["hermes-pm", "verify", "--generation", input.targetVersion])
    if (verify.exitCode !== 0) return fail("verify", verify.stderr.trim() || `exit ${verify.exitCode}`)
    stages.push({ name: "verify", status: "ok", detail: "post-update verification passed" })
  } catch (err) {
    return fail("pipeline", errText(err))
  }
  const receipt: HermesUpdateReceipt = {
    fromVersion: input.currentVersion,
    toVersion: input.targetVersion,
    startedAtMs,
    finishedAtMs: now(),
    stages: [...stages, { name: "receipt", status: "ok", detail: "receipt recorded" }],
    ok: true,
  }
  try {
    mkdirSync(hermesDir(deps.dataDir), { recursive: true })
    writeFileSync(join(hermesDir(deps.dataDir), "update-receipt.json"), JSON.stringify(receipt, null, 2))
  } catch {
    // Receipt persistence is best-effort; the returned receipt is authoritative for this call.
  }
  return { ok: true, receipt }
}

// ---------------------------------------------------------------------------
// K06 takeover handoff + K10 relaunch + K09 generation sync shape
// ---------------------------------------------------------------------------

export function buildHermesRelaunchArgv(argv: readonly string[], hermesBin: string): string[] {
  const out: string[] = [hermesBin]
  for (const arg of argv) {
    if (arg === hermesBin || arg === "hermes") continue
    out.push(arg)
  }
  return out
}

export async function relaunchHermes(input: {
  argv: readonly string[]
  hermesBin: string
  deps: Pick<HermesStartupUpdateDeps, "spawnDetached">
}): Promise<{ ok: true; pid: number; argv: string[] } | { ok: false; code: string; error: string }> {
  if (input.deps.spawnDetached === undefined) {
    return { ok: false, code: "spawn_not_configured", error: "relaunch refused: no 'spawnDetached' dep configured (exact-name refusal)" }
  }
  const argv = buildHermesRelaunchArgv(input.argv, input.hermesBin)
  const spawned = await input.deps.spawnDetached.spawnDetached(argv)
  return { ok: true, pid: spawned.pid, argv }
}

/** K06: arm the fleet-restart obligation BEFORE the first slow handoff step. */
export async function prepareHermesUpdateTakeover(input: {
  dataDir: string
  argv: readonly string[]
  hermesBin: string
  deps: Pick<HermesStartupUpdateDeps, "spawnDetached">
  nowMs?: () => number
}): Promise<{ ok: true; pid: number; obligationPath: string } | { ok: false; code: string; error: string }> {
  mkdirSync(hermesDir(input.dataDir), { recursive: true })
  const obligationPath = join(hermesDir(input.dataDir), "pending-fleet-restart.json")
  writeFileSync(obligationPath, JSON.stringify({ armedAtMs: (input.nowMs ?? Date.now)(), argv: [...input.argv] }, null, 2))
  const relaunched = await relaunchHermes({ argv: input.argv, hermesBin: input.hermesBin, deps: input.deps })
  if (!relaunched.ok) return relaunched
  return { ok: true, pid: relaunched.pid, obligationPath }
}

export async function syncHermesGeneration(input: {
  generation: string
  deps: Pick<HermesStartupUpdateDeps, "runner">
}): Promise<{ ok: true; generation: string } | { ok: false; code: string; error: string }> {
  if (input.deps.runner === undefined) {
    return { ok: false, code: "runner_not_configured", error: "generation sync refused: no 'runner' dep configured (exact-name refusal)" }
  }
  const result = await input.deps.runner.run(["hermes-pm", "sync", "--generation", input.generation])
  if (result.exitCode !== 0) {
    return { ok: false, code: "generation_sync_failed", error: `generation sync failed (exit ${result.exitCode}): ${result.stderr.trim()}` }
  }
  return { ok: true, generation: input.generation }
}

// ---------------------------------------------------------------------------
// K04 install repair (idempotent, journaled) + K05 retired compat shape
// ---------------------------------------------------------------------------

export interface HermesRepairStep {
  id: string
  status: "ok" | "skipped" | "failed"
  detail: string
}

export async function repairHermesInstall(input: {
  deps: HermesStartupUpdateDeps
  configuredFeatures?: readonly string[]
}): Promise<{ ok: boolean; steps: HermesRepairStep[]; journalPath: string }> {
  const { deps } = input
  const steps: HermesRepairStep[] = []
  const repair = async (id: string, argv: readonly string[], detail: string): Promise<void> => {
    if (deps.runner === undefined) {
      steps.push({ id, status: "skipped", detail: `${detail} (no 'runner' dep configured)` })
      return
    }
    const result = await deps.runner.run(argv)
    steps.push({
      id,
      status: result.exitCode === 0 ? "ok" : "failed",
      detail: result.exitCode === 0 ? detail : `${detail} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
    })
  }
  await repair("ensure-launchers", ["hermes-repair", "ensure-launchers"], "bin launchers ensured (idempotent)")
  await repair("migrate-path", ["hermes-repair", "migrate-path"], "PATH entries migrated (idempotent)")
  for (const feature of input.configuredFeatures ?? []) {
    await repair(`feature-deps:${feature}`, ["hermes-repair", "install-feature-deps", feature], `missing deps for configured feature '${feature}' re-installed`)
  }
  const journalPath = join(hermesDir(deps.dataDir), "install-repair-journal.json")
  try {
    mkdirSync(hermesDir(deps.dataDir), { recursive: true })
    const prior = existsSync(journalPath)
      ? (() => {
          try {
            const raw = JSON.parse(readFileSync(journalPath, "utf8")) as unknown
            return isRecord(raw) && Array.isArray(raw["runs"]) ? (raw["runs"] as unknown[]).length : 0
          } catch {
            return 0
          }
        })()
      : 0
    writeFileSync(
      journalPath,
      JSON.stringify({ runs: prior + 1, lastRunMs: (deps.nowMs ?? Date.now)(), steps }, null, 2),
    )
  } catch {
    // Journal persistence is best-effort; steps are returned regardless.
  }
  return { ok: steps.every((s) => s.status !== "failed"), steps, journalPath }
}

/** K05: retired venv-blocker compat shim — historical JSON, never scans, never stops anything. */
export function hermesVenvBlockerCompatScan(): { retired: true; blocked: false } {
  return { retired: true, blocked: false }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesStartupUpdateService {
  fastVersionReport: typeof hermesFastVersionReport
  runBootSequence: typeof runHermesBootSequence
  evaluateParentWatchdog: typeof evaluateHermesParentWatchdog
  planUpdate: typeof planHermesUpdate
  applyUpdate: typeof applyHermesUpdatePlan
  repairInstall: typeof repairHermesInstall
  relaunch: typeof relaunchHermes
  prepareTakeover: typeof prepareHermesUpdateTakeover
  syncGeneration: typeof syncHermesGeneration
  venvBlockerCompatScan: typeof hermesVenvBlockerCompatScan
}

export function createHermesStartupUpdateService(deps: HermesStartupUpdateDeps): HermesStartupUpdateService {
  return {
    fastVersionReport: hermesFastVersionReport,
    runBootSequence: (input) => runHermesBootSequence({ ...deps, ...input, dataDir: input.dataDir ?? deps.dataDir }),
    evaluateParentWatchdog: evaluateHermesParentWatchdog,
    planUpdate: planHermesUpdate,
    applyUpdate: applyHermesUpdatePlan,
    repairInstall: (input) => repairHermesInstall({ deps: { ...deps, ...input.deps }, configuredFeatures: input.configuredFeatures }),
    relaunch: relaunchHermes,
    prepareTakeover: prepareHermesUpdateTakeover,
    syncGeneration: syncHermesGeneration,
    venvBlockerCompatScan: hermesVenvBlockerCompatScan,
  }
}

export function createHermesStartupUpdateFeature(deps: Partial<HermesStartupUpdateDeps> = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-startup-update",
    apiVersion: 1,
    provides: ["hermes-startup-update"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-startup-update", createHermesStartupUpdateService({ ...deps, dataDir: deps.dataDir ?? ctx.paths.dataDir }))
      ctx.log("hermes-startup-update ready", { dataDir: deps.dataDir ?? ctx.paths.dataDir })
      return {}
    },
  })
}
