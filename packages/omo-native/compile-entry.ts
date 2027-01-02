// First, before anything reads or rewrites argv or the environment: senpi's OSC 7577 hand-off re-execs this same image
// (same pid) with the token moved off the environment, and everything evaluated before it would run twice, the second
// time on argv buildSenpiArgs already rewrote (senpi#7493, senpi#7537).
import "@code-yeongyu/senpi/program-resume-startup"
import { existsSync } from "node:fs"
import { omoHomeDir } from "../utils/src/home-directory"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  embeddedText,
  runningExecutablePath,
  selectRuntimeManifest,
  type EmbeddedFile,
  type EmbeddedManifest,
} from "./compile-runtime"
import {
  handOffToProvisionedRuntime,
  planProvisionedLaunch,
  PROVISIONED_HANDOFF_ENV,
  PROVISIONED_LAUNCHER_ENV,
  replaceWithServiceProgram,
  type ProvisionedLaunch,
} from "./provisioned-handoff"
import { installFixedProgram, overtakenProgram, serviceProgram } from "./fixed-program"
import { provisionLauncher } from "./launcher-provision"
import { parseBuildInfo, parseEngineBuildStamp, versionLines } from "./build-info"
import {
  compiledUpdate,
  fetchGitHubReleases,
  probePackageOwner,
  releaseAssetName,
  RELEASES_URL,
} from "./compiled-update"
import { startCompiledAutoUpdate } from "./compiled-auto-update"
import { fetchStableVersion } from "./compiled-update-channel"
import { releaseVersionOf } from "./compiled-update-install"
import { installUpdateChannel } from "./install-receipt"
import { migrateLegacyBunGlobalManifest } from "./bin/lib/legacy-bun-global-migration.js"
import { cleanupLegacyServiceCredentials } from "./bin/lib/legacy-service-credentials.js"
import { adoptLegacyFlatState, applyOmoHomeFlag, canonicalAgentDir, OmoHomeFlagError } from "./bin/lib/agent-dir.js"
import { readJson, releaseBanner } from "./bin/lib/package-paths.js"
import { remapSenpiEnvironment } from "./compiled-environment"
import { SERVICE_ACCOUNTS_OPEN } from "../account-core/src/accounts-gate"
import { operatorHostLaunch, RAW_HOST_LAUNCH_ENV, takeRawHostLaunch } from "./bin/lib/host-launch.js"
import { adoptedTrustLaunchEnvironment, launchOperatorHost, observeCompiledHost } from "./operator-host-launch"
import { isHostStatusAll, runHostStatusAll, sessionActivityReader } from "./bin/lib/host-status.js"
import { reportFatal, reportSetupFatal } from "./bin/lib/fatal.js"
import { version } from "./bin/lib/install-calls.js"
import { isSelfUpdate, updateUsageAnswer } from "./bin/lib/update-args.js"
import { runTelemetryCommand } from "./bin/lib/telemetry-command.js"
import type { CompiledDoctorOptions } from "./compiled-doctor"
import { isInternalSupervisorLaunch, runInternalSupervisor } from "./supervisor-fast-path"
import { enterOwnHostScope } from "./host-scope"
import { hostProcessRole, recordHostExits } from "./host-exit-record"
import { registerEngineRuntimeModules } from "./engine-runtime-modules"
import { applyCachedClaudeCode } from "../omo-senpi/src/components/claude-code/index"
import { buildSenpiArgs, shouldPrintCompiledBanner, trustLaunchKind } from "./compile-args"
import { registerHelperCandidates } from "../account-core/src/keychain-helper/darwin-backend"
import { spawnSync } from "node:child_process"
import { refuseRetiredCommand } from "./bin/lib/retired-command.js"
import { ExtraCaCertificatesError, parseExtraCaCertificates } from "./compiled-ca-trust"
import { adoptedEngineTrust, buildTrustLaunchEnvironment } from "@code-yeongyu/senpi/engine-trust"
import { runTrustStage } from "./trust-stage"
import { showStartupBanner, takeStartupBannerShown } from "./startup-banner"
import { resolveEngineTrustHelperPath } from "./engine-trust-helper-path"
import { claimMemorySyncAtBoot } from "./memory-sync-boot"
import { hostHelp } from "./bin/lib/host-help.js"
import { useShippedShell } from "./bin/lib/windows-shell.js"

// The engine is imported through senpi's exported subpaths (`@code-yeongyu/senpi/cli`,
// `/host-probe`, `/kill-guard-command`), each written as a string LITERAL at its import site.
// The literal is load-bearing: bun's bundler only traces import() whose argument is a literal,
// and a module-level const or a runtime-resolved URL (import.meta.resolve + pathToFileURL)
// drops the entire engine graph from the binary (1 module bundled instead of ≈4000); the latter
// also fails to resolve inside $bunfs. Do NOT refactor these literals into an indirection.
// The commands a terminal start never runs are imported by their branch for the same reason the engine is: a static
// import would evaluate their graphs in both processes of every start.
// Exported subpaths, never files under senpi's dist/: senpi stops shipping its per-file tree.
// Probe receipts: .omo/evidence/20260825-bun-compile-release-binaries/

export { buildSenpiArgs, shouldPrintCompiledBanner } from "./compile-args"

export function versionLine(
  packageJson: { version: string; omoBuild?: unknown; engineBuild?: unknown },
  enginePin: string,
): string {
  const info = parseBuildInfo(packageJson.omoBuild)
  if (info !== undefined) return versionLines(info).join("\n")
  const stamp = parseEngineBuildStamp(packageJson.engineBuild)
  if (stamp?.scheme === "epoch") {
    return `omo ${packageJson.version} (engine: senpi ${enginePin}+${stamp.epoch}.${stamp.sha7}; scheme epoch)`
  }
  return `omo ${packageJson.version} (engine: senpi ${enginePin}; scheme nodef)`
}

/** `omo --version` in the compiled edition: install.version's answer, with the stamps it carries, as `versionLine` renders it. */
function compiledVersionText(
  stamped: { version: string; omoBuild?: unknown; engineBuild?: unknown },
  enginePin: string,
): string {
  const omoBuild = parseBuildInfo(stamped.omoBuild)
  const engineBuild = parseEngineBuildStamp(stamped.engineBuild)
  const { value } = version(
    {},
    {
      read: () => ({
        version: stamped.version,
        engine: enginePin,
        ...(omoBuild === undefined ? {} : { omo_build: omoBuild }),
        ...(engineBuild === undefined ? {} : { engine_build: engineBuild }),
      }),
    },
  )
  return versionLine(
    { version: value.version, omoBuild: value.omo_build, engineBuild: value.engine_build },
    value.engine,
  )
}

/**
 * A dev build is refreshed by rebuilding it. A release binary resolves its update in `main()` from the
 * embedded manifest (see compiled-update.ts); any other caller has no binary to replace.
 */
export function updateHint(
  rawBuildInfo: unknown,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const info = parseBuildInfo(rawBuildInfo)
  if (info !== undefined) return `rebuild with: bun run ${info.command}`
  return `omo update runs from the compiled omo binary; download ${releaseAssetName(undefined, platform, arch)} from ${RELEASES_URL}`
}

export { remapSenpiEnvironment } from "./compiled-environment"

type CompiledLauncherOptions = CompiledDoctorOptions & {
  readonly runSetup?: (args: string[], options: Record<string, unknown>) => Promise<void>
}

export function compiledUpdateCommand(rawBuildInfo: unknown): string {
  const info = parseBuildInfo(rawBuildInfo)
  return info === undefined ? "omo update" : `rebuild with: bun run ${info.command}`
}

function answerUpdateHint(args: string[], rawBuildInfo: unknown): void {
  const usage = updateUsageAnswer(args)
  if (usage === undefined) {
    console.log(updateHint(rawBuildInfo))
    return
  }
  ;(usage.stream === "stderr" ? console.error : console.log)(usage.text)
  process.exitCode = usage.exitCode
}

export function answerCompiledFastPath(
  args: string[],
  manifest: Pick<EmbeddedManifest, "omoAiVersion" | "enginePin" | "buildInfo" | "engineBuild">,
): boolean {
  if ((args[0] === "--version" || args[0] === "-v") && args.length === 1) {
    console.log(
      compiledVersionText(
        { version: manifest.omoAiVersion, omoBuild: manifest.buildInfo, engineBuild: manifest.engineBuild },
        manifest.enginePin,
      ),
    )
    return true
  }
  if (isSelfUpdate(args)) {
    answerUpdateHint(args, manifest.buildInfo)
    return true
  }
  // `omo telemetry` is a static launch: without this the compiled binary hands it to the service-auth program.
  if (args[0] === "telemetry") {
    process.exitCode = runTelemetryCommand(args.slice(1))
    return true
  }
  return false
}

/**
 * The startup banner's provenance lines. A stamped dev build renders the same full SHAs,
 * ISO commit dates and branches as `--version` and `doctor`; anything else keeps the
 * release one-liner.
 */
export function compiledBannerLines(manifest: Pick<EmbeddedManifest, "omoAiVersion" | "buildInfo">): string[] {
  const info = parseBuildInfo(manifest.buildInfo)
  return info === undefined ? [releaseBanner(manifest.omoAiVersion)] : versionLines(info)
}

/** Test seam: the thread SDK `omo daemon adopt` locates and releases through (the plugin's by default). */
type CompiledLauncherSeams = {
  readonly threadSdk?: (options: Record<string, unknown>) => Promise<{ sdk?: unknown; error?: string }>
}

/** RULING-74: the runtime's keychain helper sits directly beside the binary (the desktop layout); every command uses it first. */
export function compiledKeychainHelper(execDir: string): string {
  return join(execDir, "omo-keychain")
}

export async function runCompiledLauncher(
  args: string[],
  execDir: string,
  enginePin = "unknown",
  compiledPackageRoot?: string,
  migration: CompiledLauncherOptions = {},
  seams: CompiledLauncherSeams = {},
): Promise<boolean> {
  registerHelperCandidates([compiledKeychainHelper(execDir)])
  if (args[0] === "loro-smoke") {
    const { runLoroSmoke } = await import("./loro-smoke")
    process.exitCode = await runLoroSmoke()
    return true
  }
  if (["login", "logout", "whoami"].includes(args[0] ?? "")) {
    const { runServiceAuthCommand } = await import("./service-auth-command")
    await runServiceAuthCommand(args)
    return true
  }
  if (args[0] === "sync") {
    const { runSyncCommand } = await import("./sync-cli")
    await runSyncCommand(args)
    return true
  }
  if (args[0] === "telemetry") {
    process.exitCode = runTelemetryCommand(args.slice(1))
    return true
  }
  if (args[0] === "account") {
    const { runAccountCommand } = await import("./account-cli")
    await runAccountCommand(args)
    return true
  }
  if (args[0] === "remote" && args[1] === "attach") {
    // The compiled binary is the engine: the attach TUI runs in this process, beside the endpoint it attaches to.
    const { runRemoteAttachCommand } = await import("./remote-entry")
    const engineArgs = await runRemoteAttachCommand(args, compiledPackageRoot ?? execDir)
    if (engineArgs === undefined) return true
    process.argv.splice(2, process.argv.length - 2, ...engineArgs)
    return false
  }
  if (args[0] === "__device-service-bootstrap") {
    const { runDeviceServiceBootstrapCommand } = await import("./device-service-bootstrap-entry")
    await runDeviceServiceBootstrapCommand()
    return true
  }
  if (args[0] === "remote" && args[1] === "topic") {
    const { runRemoteTopicCommand } = await import("./remote-topic")
    await runRemoteTopicCommand(args)
    return true
  }
  if (args[0] === "remote") {
    // The staged plugin (and the gateway store's worker sidecar a remote send needs) lives in the provisioned runtime dir.
    const { runRemoteCommand } = await import("./remote-entry")
    await runRemoteCommand(args, compiledPackageRoot ?? execDir)
    return true
  }
  const packageJson = readJson(join(execDir, "package.json")) as { version: string; omoBuild?: unknown }
  migrateLegacyBunGlobalManifest(execDir)
  adoptLegacyFlatState()
  const command = args[0]
  // The toolkit CLI is no longer shipped in the Native payload: the loop runs in-process behind the
  // eval SDK the extension publishes. Answer with a named result instead of an ENOENT spawn failure.
  if (command === "ulw-loop") {
    process.stderr.write(
      'omo ulw-loop is unavailable in this build: use the agent toolkit SDK from an eval js cell: const { agentToolkit } = await import(`${env("OMO_AGENT_TOOLKIT_SDK_ROOT")}/sdk.js`); print(await agentToolkit.status()) (Codex keeps the standalone CLI).\n',
    )
    process.exitCode = 2
    return true
  }
  if (refuseRetiredCommand(args)) return true
  if (operatorHostLaunch(args, canonicalAgentDir())) {
    if (takeRawHostLaunch(process.env, process.ppid)) return false
    const answer = await launchOperatorHost(args, execDir)
    process.stdout.write(answer.stdout)
    process.exitCode = answer.exitCode
    return true
  }
  // The compiled binary IS the engine's process, so the host CLI is reached by re-running this
  // executable with `host ...` - an early command that goes to the engine untouched. Spawning a
  // node path here would re-enter omo itself and leave a phantom session behind.
  const engine = {
    run(engineArgs: string[], options: { env: Record<string, string | undefined> }) {
      const trusted = adoptedTrustLaunchEnvironment(options.env)
      // The caller (omo daemon) observes the host itself, as on npm, so its engine call goes straight to the engine.
      const env = operatorHostLaunch(engineArgs, canonicalAgentDir(), trusted)
        ? { ...trusted, [RAW_HOST_LAUNCH_ENV]: String(process.pid) }
        : trusted
      const result = spawnSync(process.execPath, engineArgs, { encoding: "utf8", env, windowsHide: true })
      return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
    },
  }
  if (command === "thread") {
    const { runThreadCommand } = await import("./bin/lib/thread.js")
    process.exitCode = await runThreadCommand(args.slice(1), {
      engine,
      reinstall: `Download this omo release again from ${RELEASES_URL}, then retry.`,
      pluginRoot: join(execDir, "plugin"),
      agentDir: canonicalAgentDir(),
      env: process.env,
      cwd: process.cwd(),
      stdout: process.stdout,
      stderr: process.stderr,
      platform: process.platform,
    })
    return true
  }
  // The engine call below re-runs this binary with the raw marker set, so it reaches the engine untouched.
  if (isHostStatusAll(args, process.env)) {
    process.exitCode = await runHostStatusAll(args, {
      engine,
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      readActivity: await sessionActivityReader(join(execDir, "plugin")),
    })
    return true
  }
  if (command === "daemon") {
    const { runDaemonCommand } = await import("./bin/lib/daemon.js")
    const { waitingHostCall } = await import("./bin/lib/waiting-host-call.js")
    const { compiledRollbackMigration } = await import("./compiled-rollback")
    const outcome = await runDaemonCommand(args.slice(1), {
      engine: {
        ...engine,
        runWaiting(
          engineArgs: string[],
          options: {
            env: Record<string, string | undefined>
            wait: Parameters<typeof waitingHostCall>[2]
          },
        ) {
          return waitingHostCall(engineArgs, adoptedTrustLaunchEnvironment(options.env), options.wait)
        },
      },
      migration: compiledRollbackMigration(),
      pluginRoot: join(execDir, "plugin"),
      agentDir: canonicalAgentDir(),
      observe: observeCompiledHost,
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      platform: process.platform,
      ...(seams.threadSdk === undefined ? {} : { threadSdk: seams.threadSdk }),
    })
    if (typeof outcome === "object" && "launch" in outcome) {
      // `omo daemon adopt`: the released session resumes here as a normal launch, in its own directory.
      process.argv.splice(2, process.argv.length - 2, ...outcome.launch)
      if (typeof outcome.cwd === "string" && existsSync(outcome.cwd)) process.chdir(outcome.cwd)
      return false
    }
    process.exitCode = outcome
    return true
  }
  if (command === "doctor") {
    const { detectHarnesses } = await import("./bin/lib/setup-detect.js")
    const inventory = await detectHarnesses()
    if (compiledPackageRoot) {
      const stamped = readJson(join(compiledPackageRoot, "package.json")) as {
        version: string
        omoBuild?: unknown
        engineBuild?: unknown
      }
      const { runCompiledDoctor } = await import("./compiled-doctor")
      await runCompiledDoctor({
        inventory,
        execDir: compiledPackageRoot,
        version: stamped.version,
        versionText: versionLine(stamped, enginePin),
        updateCommand: compiledUpdateCommand(stamped.omoBuild),
        engine,
        args: args.slice(1),
        options: migration,
      })
    } else {
      const { runDoctor } = await import("./bin/lib/doctor.js")
      await runDoctor(inventory, [], { daemonEngine: engine })
    }
    return true
  }
  // The same consent-gated import as `bin/omo.js`, with its coverage row answered by this binary.
  if (command === "setup") {
    try {
      const { compiledDiagnosticRuntimeLoader, loadCompiledCoverageEngine, loadCompiledModelCatalog } =
        await import("./compiled-diagnostic-runtime")
      const runSetup = migration.runSetup ?? (await import("./bin/lib/setup-import.js")).runSetup
      await runSetup(args.slice(1), {
        loadCoverageRuntime: compiledDiagnosticRuntimeLoader(compiledPackageRoot ?? execDir),
        loadCoverageEngine: loadCompiledCoverageEngine,
        loadModelCatalog: loadCompiledModelCatalog,
        pluginRoot: join(compiledPackageRoot ?? execDir, "plugin"),
      })
    } catch (error) {
      process.exitCode = reportSetupFatal(error)
    }
    return true
  }
  if ((command === "--version" || command === "-v") && args.length === 1) {
    console.log(compiledVersionText(packageJson, enginePin ?? "unknown"))
    return true
  }
  if (isSelfUpdate(args)) {
    answerUpdateHint(args, packageJson.omoBuild)
    return true
  }
  return false
}

export { reexecProvisionedRuntime } from "./provisioned-handoff"

/**
 * Whether this launch prunes old runtimes: only the runtime a launcher handed a real launch to.
 * Never a static answer or self-update (the installers run `omo --version`), never the launcher
 * that is about to hand off, and never the engine's own re-runs of the runtime copy (no launcher).
 */
export function launchPrunesRuntimes(
  args: readonly string[],
  launch: Pick<ProvisionedLaunch, "handOff" | "launcher">,
): boolean {
  if (launch.launcher === undefined || launch.handOff) return false
  return trustLaunchKind(args) !== "static" && !isSelfUpdate([...args])
}

/** A refusal is 78 (5.2) and a malformed `trust` argv the launcher's usage status 2; an exec keeps the status it propagated. */
function setTrustExitCode(action: "static" | "import-exec" | "ensure" | "usage" | "refuse"): void {
  if (action === "refuse") process.exitCode = 78
  else if (action === "usage") process.exitCode = 2
}

const STATIC_HELP = `Usage: omo [options] [message...]
       omo <command> [args]

Commands: setup, doctor, update, daemon, thread, remote, login, logout, whoami, sync, account, telemetry
Options: --version, -v, --help, -p, --print, --mode <json|rpc>, --session <file>`

const HELP_WITHOUT_ENGINE = `Usage: omo [options] [message...]
       omo <command> [args]

Some commands: setup, doctor, update, daemon, thread${SERVICE_ACCOUNTS_OPEN ? ", login, logout, whoami" : ""}

The full command and option list, including what extensions add, needs the engine, which does
not start while OMO_EXTRA_CA_CERTIFICATES is invalid. Fix or unset it, then run omo --help again.`

/** The exact argv `--version` or `--help`, answered from local data only; anything else returns false. */
async function answerUnderRefusedTrust(args: string[]): Promise<boolean> {
  if (args.length !== 1) return false
  if (args[0] === "--help") {
    console.log(HELP_WITHOUT_ENGINE)
    return true
  }
  if (args[0] !== "--version") return false
  const embedded = (globalThis as typeof globalThis & { Bun?: { embeddedFiles?: EmbeddedFile[] } }).Bun
    ?.embeddedFiles as EmbeddedFile[] | undefined
  const manifestFile = embedded?.length ? await selectRuntimeManifest(embedded) : undefined
  if (manifestFile) {
    const manifest = JSON.parse(await embeddedText(manifestFile)) as EmbeddedManifest
    console.log(
      versionLine(
        { version: manifest.omoAiVersion, omoBuild: manifest.buildInfo, engineBuild: manifest.engineBuild },
        manifest.enginePin,
      ),
    )
  } else {
    const packageJson = readJson(join(dirname(fileURLToPath(import.meta.url)), "package.json")) as {
      version: string
      omoBuild?: unknown
    }
    console.log(versionLine(packageJson, "unknown"))
  }
  return true
}

async function main(): Promise<void> {
  // #17049: first, so every step below - provisioning included - resolves the omo home the caller chose.
  try {
    applyOmoHomeFlag()
  } catch (error) {
    if (!(error instanceof OmoHomeFlagError)) throw error
    process.stderr.write(`omo: ${error.message}\n`)
    process.exitCode = 2
    return
  }
  // #13449: in a compiled binary the kill guard's shims ask THIS executable `__kill-guard check ...` before every kill,
  // so this branch hands it to the engine's judge before any boot step: on this route there is no handoff, no
  // migration and no agent-dir write. It is the one exception to the #10697 line below; every other start still runs
  // it. The literal specifier is load-bearing for the same reason as the engine import (see the note above).
  if (process.argv[2] === "__kill-guard") {
    const { dispatchKillGuardCommand } = await import("@code-yeongyu/senpi/kill-guard-command")
    await dispatchKillGuardCommand(process.argv.slice(2))
    return
  }
  // The #10697 plaintext file goes before ANY command, including the answers below that return early.
  cleanupLegacyServiceCredentials(process.argv.slice(2))
  const help = hostHelp(process.argv.slice(2))
  if (help !== undefined) {
    console.log(help)
    return
  }
  // Before anything opens TLS, and on every start: `host ensure`, the host daemon and the
  // provisioned handoff all re-enter here (#10215). A bad value refuses to start (exit 78). Only the
  // exact argv `--version` or `--help` is answered, from static local data, before anything else runs
  // (#10236): the engine's own help loads extensions, which can install packages over the network.
  try {
    const extras = process.env.OMO_EXTRA_CA_CERTIFICATES
    if (extras) parseExtraCaCertificates(extras)
  } catch (error) {
    if (!(error instanceof ExtraCaCertificatesError)) throw error
    if (await answerUnderRefusedTrust(process.argv.slice(2))) {
      process.stderr.write(`omo: ${error.message}; every other command refuses to start until it is fixed\n`)
      process.exitCode = 0
      return
    }
    process.stderr.write(`omo: ${error.message}; not starting with a trust set the caller did not intend\n`)
    process.exit(78)
  }
  const embedded = (globalThis as typeof globalThis & { Bun?: { embeddedFiles?: EmbeddedFile[] } }).Bun
    ?.embeddedFiles as EmbeddedFile[] | undefined
  if (!embedded?.length) {
    const execDir = dirname(fileURLToPath(import.meta.url))
    const args = process.argv.slice(2)
    if (args.length === 1 && args[0] === "--help") {
      console.log(STATIC_HELP)
      return
    }
    // Design 5.2 step 3: a static answer never reaches the trust stage.
    if (trustLaunchKind(args) === "static") {
      await runCompiledLauncher(args, execDir)
      return
    }
    const trust = await runTrustStage({ args, argv: process.argv.slice(1) })
    if (trust.action !== "adopt") {
      setTrustExitCode(trust.action)
      return
    }
    if (await runCompiledLauncher(process.argv.slice(2), execDir)) return
    process.argv.splice(2, process.argv.length - 2, ...buildSenpiArgs(process.argv.slice(2), execDir))
    Object.assign(process.env, remapSenpiEnvironment(process.env, execDir))
    await claimMemorySyncAtBoot(process.argv.slice(2))
    await registerEngineRuntimeModules()
    await useShippedShell(() => import("@code-yeongyu/senpi"))
    await import("@code-yeongyu/senpi/cli") // literal: see import note above
    return
  }
  const manifestFile = await selectRuntimeManifest(embedded)
  if (!manifestFile) throw new Error("embedded runtime-manifest.json is missing")
  const manifest = JSON.parse(await embeddedText(manifestFile)) as EmbeddedManifest
  const runningExecutable = runningExecutablePath()
  const expected = join(
    omoHomeDir(),
    "binary-runtime",
    manifest.omoAiVersion,
    process.platform === "win32" ? "omo.exe" : "omo",
  )
  const meant = process.env[PROVISIONED_HANDOFF_ENV]
  const overtaken = overtakenProgram({ running: runningExecutable, expected, omoHome: omoHomeDir(), meant })
  if (overtaken !== undefined) {
    // The hand-off, not a bare execve: a start can carry private descriptors that only a child process keeps.
    await handOffToProvisionedRuntime(overtaken, { launcher: process.env[PROVISIONED_LAUNCHER_ENV] })
    return
  }
  showStartupBanner({
    args: process.argv.slice(2),
    lines: compiledBannerLines(manifest),
    terminal: {
      stdin: process.stdin.isTTY === true,
      stdout: process.stdout.isTTY === true,
      stderr: process.stderr.isTTY === true,
    },
    env: process.env,
    // Not console.error: Bun renders that red, and the banner is not an error (#8442).
    write: (text) => process.stderr.write(text),
  })
  const handedOff = meant === expected
  const launch = planProvisionedLaunch(runningExecutable, expected)
  const service =
    handedOff || launch.handOff
      ? undefined
      : serviceProgram({ version: manifest.omoAiVersion, omoHome: omoHomeDir(), env: process.env })
  if (service !== undefined) replaceWithServiceProgram(service, expected)
  // Provision BEFORE answering the informational fast-path (launcher-provision.ts says why). Provisioning used to
  // be a side effect of the (now-skipped) re-exec; only the re-exec (relocate) is deferred here, so an
  // already-provisioned install keeps the fast-path's no-re-exec speed.
  if (launch.provision) {
    await provisionLauncher({
      manifest,
      embedded,
      launcher: runningExecutable,
      runtime: expected,
      omoHome: omoHomeDir(),
    })
  }
  // Started from the fixed path (fixed-program.ts), which the next update replaces: everything this process starts
  // from its own executable must stay on its own version.
  if (!launch.handOff && process.platform === "darwin") process.execPath = expected
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === "--help") {
    console.log(STATIC_HELP)
    return
  }
  // Design 5.2 step 3: a static answer never reaches the trust stage; the rest is a closed account command.
  if (trustLaunchKind(args) === "static") {
    if (!answerCompiledFastPath(args, manifest)) {
      const { runServiceAuthCommand } = await import("./service-auth-command")
      await runServiceAuthCommand(args)
    }
    return
  }
  const program = launch.handOff
    ? installFixedProgram({ runtime: expected, version: manifest.omoAiVersion, omoHome: omoHomeDir() })
    : undefined
  const helperPath = resolveEngineTrustHelperPath({ OMO_PACKAGE_DIR: dirname(expected) })
  const helperEntry =
    helperPath === null
      ? undefined
      : manifest.entries.find((entry) => join(dirname(expected), entry.relPath) === helperPath)
  const trust = await runTrustStage({
    args,
    executable: launch.handOff ? expected : process.execPath,
    helper:
      helperPath !== null && helperEntry !== undefined ? { path: helperPath, sha256: helperEntry.sha256 } : undefined,
    ...(launch.handOff
      ? {
          exec: (file: string, argv: string[], env: NodeJS.ProcessEnv) =>
            handOffToProvisionedRuntime(file, { argv, env, launcher: launch.launcher, program }),
        }
      : {}),
  })
  if (trust.action !== "adopt") {
    setTrustExitCode(trust.action)
    return
  }
  if (isSelfUpdate(process.argv.slice(2)) && parseBuildInfo(manifest.buildInfo) === undefined) {
    // The handed-off runtime copy answers here; the binary to replace is the one the user launched.
    const destination = launch.launcher ?? runningExecutable
    const result = await compiledUpdate({
      omoAiVersion: manifest.omoAiVersion,
      releaseTarget: manifest.releaseTarget,
      destination,
      provisioned: expected,
      platform: process.platform,
      arch: process.arch,
      channel: installUpdateChannel({
        launcher: destination,
        omoHome: omoHomeDir(),
        version: releaseVersionOf(manifest.omoAiVersion),
      }),
      fetchReleases: fetchGitHubReleases,
      fetchStableVersion,
      args: process.argv.slice(2),
      probeOwner: probePackageOwner,
    })
    ;(result.stream === "stderr" ? console.error : console.log)(result.output)
    process.exitCode = result.exitCode
    return
  }
  if (answerCompiledFastPath(process.argv.slice(2), manifest)) return
  if (launchPrunesRuntimes(process.argv.slice(2), launch) && launch.launcher !== undefined) {
    const { pruneRuntimesAtLaunch } = await import("./launch-prune")
    await pruneRuntimesAtLaunch({
      root: dirname(dirname(expected)),
      version: manifest.omoAiVersion,
      launcher: launch.launcher,
    })
  }
  if (launch.handOff) {
    const marker = adoptedEngineTrust()
    if (marker === undefined) throw new Error("trust stage did not record its adopted generation")
    await handOffToProvisionedRuntime(expected, {
      env: buildTrustLaunchEnvironment(process.env, { marker, hop: false, platform: process.platform }),
      launcher: launch.launcher,
      program,
    })
    return
  }
  const bannerShown = takeStartupBannerShown(process.env)
  const execDir = launch.execDir
  // Inspector and custom execArgv isolation is unsupported in compiled binaries; the provisioned
  // executable delegates to the engine in-process as required by the native startup contract.
  if (await runCompiledLauncher(process.argv.slice(2), execDir, manifest.enginePin, execDir)) return
  void startCompiledAutoUpdate({
    args: process.argv.slice(2),
    interactive: process.stderr.isTTY === true,
    release: parseBuildInfo(manifest.buildInfo) === undefined,
    launcher: launch.launcher,
    env: process.env,
  })
  if (!bannerShown && shouldPrintCompiledBanner(process.argv.slice(2), process.stderr.isTTY === true)) {
    for (const line of compiledBannerLines(manifest)) process.stderr.write(`${line}\n`)
  }
  process.argv.splice(2, process.argv.length - 2, ...buildSenpiArgs(process.argv.slice(2), execDir))
  Object.assign(process.env, remapSenpiEnvironment(process.env, execDir, launch.launcher))
  applyCachedClaudeCode(process.env, execDir)
  const hostRole = hostProcessRole(process.argv.slice(2))
  const agentDir = process.env.OMO_CODING_AGENT_DIR
  if (hostRole !== undefined && agentDir !== undefined)
    recordHostExits({ role: hostRole, args: process.argv.slice(2), agentDir, version: manifest.omoAiVersion })
  if (isInternalSupervisorLaunch(process.argv.slice(2))) {
    // #14341: before the supervisor spawns its host, so the host and its tool children are born in the scope.
    await enterOwnHostScope(process.argv.slice(2))
    if (await runInternalSupervisor(process.argv.slice(2))) return
  }
  await claimMemorySyncAtBoot(process.argv.slice(2))
  await registerEngineRuntimeModules()
  await useShippedShell(() => import("@code-yeongyu/senpi"))
  await import("@code-yeongyu/senpi/cli") // literal: see import note above
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    process.exitCode = reportFatal(error)
  }
}
