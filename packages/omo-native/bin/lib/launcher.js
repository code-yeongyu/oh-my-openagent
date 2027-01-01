import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isEngineCommand } from "./engine-commands.js"
import { observedLaunch, operatorHostLaunch, withProductLaunchSpec } from "./host-launch.js"
import { propagateResult, runChild, spawnNode } from "./child-process.js"
import { ownRuntimeArgs } from "./own-runtime.js"
import { capturedStdoutHandoff, privateFdHandoff } from "./private-fds.js"
import { launchClaimsMemorySyncAtBoot } from "./memory-sync-boot.js"
import { isHostStatusAll } from "./host-status-args.js"
import { preparedSenpi } from "./prepared-senpi.js"
import { migrateLegacyBunGlobalManifest } from "./legacy-bun-global-migration.js"
import { cleanupLegacyServiceCredentials } from "./legacy-service-credentials.js"
import { adoptLegacyFlatState, canonicalAgentDir } from "./agent-dir.js"
import { senpiEnvironment } from "./engine-environment.js"
import { withHerdrAgentHint } from "./herdr-agent-hint.js"
import { version } from "./install-calls.js"
import { withPinnedColdStart } from "./pinned-session-host.js"
import { isEngineProtocolMode } from "./mode-flags.js"
import { packageRoot, releaseBanner, updateTarget } from "./package-paths.js"
import { isSelfUpdate } from "./update-args.js"
import { readSetupSuggestionCache, spawnSetupSuggestionRefresh } from "./setup-detect-cache.js"
import { refuseRetiredCommand } from "./retired-command.js"
import { refuseSignInPrompt } from "./sign-in-hint.js"
import { useShippedShell } from "./windows-shell.js"

// A memory-sync launch reaches the engine through this entry, which claims before senpi's CLI loads (#11997).
const ENGINE_BOOT_ENTRY = join(packageRoot, "bin", "lib", "engine-boot.js")
const DEVICE_ACCOUNT_SIDECAR = join(packageRoot, "plugin", "extensions", "omo-device-account.js")

/** Whether a launch that hands down a private-descriptor table claims memory sync at boot (the sidecar's gate). */
async function bootsWithMemorySyncClaim(args, env) {
  try {
    const { claimsMemorySyncAtBoot } = await import(pathToFileURL(DEVICE_ACCOUNT_SIDECAR).href)
    // spawnNode starts the engine entry on this runtime without exec arguments; engine-boot.js checks again in-process.
    return launchClaimsMemorySyncAtBoot(args, env, claimsMemorySyncAtBoot, { execArgv: [], versions: process.versions })
  } catch (error) {
    // Without the sidecar the memory component's registration still selects once when the first session opens.
    process.stderr.write(
      `omo: memory sync could not start at boot: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return false
  }
}

async function spawnSenpi(args, withExtension, captureStdout = false, operatorAgentDir = undefined) {
  const senpi = preparedSenpi()
  await useShippedShell(loadEngine)
  const finalArgs = withExtension ? ["--extension", join(packageRoot, "plugin"), ...args] : args
  const engineEnv = senpiEnvironment(senpi.packageRoot)
  const env = operatorAgentDir === undefined ? engineEnv : withPinnedColdStart(engineEnv, operatorAgentDir)
  if (withExtension) withHerdrAgentHint(env, args)
  const handoff = privateFdHandoff(env)
  if (!captureStdout && handoff === undefined && process.platform !== "win32" && typeof process.execve === "function") {
    try {
      process.execve(process.execPath, [process.execPath, ...ownRuntimeArgs(), senpi.cliPath, ...finalArgs], env)
      return
    } catch {
      // A failed replacement still uses the signal-aware child path below.
    }
  }
  const childArgs =
    handoff !== undefined && (await bootsWithMemorySyncClaim(finalArgs, handoff.env))
      ? [ENGINE_BOOT_ENTRY, senpi.cliPath, ...finalArgs]
      : [senpi.cliPath, ...finalArgs]
  if (captureStdout) {
    // The descriptors are the private-fd contract's (capturedStdoutHandoff); only reading stdout needs this child.
    const result = await runChild(process.execPath, [...ownRuntimeArgs(), ...childArgs], {
      ...capturedStdoutHandoff(env),
      captureStdout: true,
    })
    propagateResult(result)
    return { exitCode: result.status ?? 1, stdout: result.stdout }
  }
  await spawnNode(childArgs[0], childArgs.slice(1), { ...(handoff ?? { env }), runtimeArgs: ownRuntimeArgs() })
}

// `omo remote attach`: the engine's attach TUI runs as a signal-forwarding child, never an execve replacement,
// because this process serves the endpoint the TUI is attached to until the TUI exits.
export async function runAttachTui(args) {
  const senpi = preparedSenpi()
  await spawnNode(senpi.cliPath, args, {
    env: senpiEnvironment(senpi.packageRoot),
    runtimeArgs: ownRuntimeArgs(),
  })
}

// Routine launch notices go straight to stderr: Bun renders every console.error line red on a
// color terminal, which made a healthy startup look like a failure (#8442).
function notice(line) {
  process.stderr.write(`${line}\n`)
}

function isInteractiveDefault(args) {
  return (
    process.stderr.isTTY === true && !args.includes("-p") && !args.includes("--print") && !isEngineProtocolMode(args)
  )
}

/**
 * Engine state that predates the unified directory is carried forward once, so unifying the
 * location never presents itself to the user as one more round of erased settings.
 */
function reportLegacyFlatAdoption() {
  let result
  try {
    result = adoptLegacyFlatState()
  } catch (error) {
    console.error(`omo: could not adopt legacy state: ${error.message}`)
    return
  }
  if (!result.adopted) return
  const moved = [...result.copied, ...result.backfilled].join(", ")
  notice(`omo: carried forward settings from the legacy ~/.omo layout (${moved})`)
}

/**
 * The interactive banner's sibling-credential hint is advisory, so it must never gate the engine
 * spawn. It is answered synchronously from the suggestion cache; a stale or missing cache kicks
 * off a detached refresh (the launcher itself never writes the cache) and still answers this
 * launch from the cached or empty value. Any cache failure behaves as no-siblings: fail-open.
 */
function setupSuggestionForLaunch() {
  const cached = readSetupSuggestionCache()
  if (!cached.fresh) spawnSetupSuggestionRefresh()
  return cached.suggestion === true
}

export function rollbackMigrateCall(request) {
  const runtime = join(packageRoot, "plugin", "runtime", "rollback-migrate.js")
  const result = spawnSync(process.execPath, [...ownRuntimeArgs(), runtime], {
    encoding: "utf8",
    input: JSON.stringify(request),
    env: senpiEnvironment(preparedSenpi().packageRoot),
    windowsHide: true,
  })
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `rollback migration runtime exited ${result.status ?? 1}`)
  }
  return JSON.parse(result.stdout)
}

export async function runLauncher(args = process.argv.slice(2)) {
  migrateLegacyBunGlobalManifest()
  cleanupLegacyServiceCredentials(args)
  reportLegacyFlatAdoption()
  const command = args[0]
  // The toolkit CLI is no longer part of the Native payload; the loop is driven in-process by the
  // eval SDK the extension publishes. Report that plainly instead of failing on a missing file.
  if (command === "ulw-loop") {
    console.error(
      'omo ulw-loop is unavailable in this build: use the agent toolkit SDK from an eval js cell: const { agentToolkit } = await import(`${env("OMO_AGENT_TOOLKIT_SDK_ROOT")}/sdk.js`); print(await agentToolkit.status()) (Codex keeps the standalone CLI).',
    )
    process.exitCode = 2
    return
  }
  if (command === "thread") {
    await useShippedShell(loadEngine)
    const [{ runThreadCommand }, { engineHostCall }] = await Promise.all([
      import("./thread.js"),
      import("./engine-host-call.js"),
    ])
    process.exitCode = await runThreadCommand(args.slice(1), {
      engine: { run: engineHostCall },
      reinstall: `Reinstall omo with: ${updateTarget().command}, then retry.`,
      pluginRoot: join(packageRoot, "plugin"),
      agentDir: canonicalAgentDir(),
      env: process.env,
      cwd: process.cwd(),
      stdout: process.stdout,
      stderr: process.stderr,
      platform: process.platform,
    })
    return
  }
  // The daemon is the engine's to run; omo only supplies the launch spec, the task settings from
  // the omo config (daemon-config.js), and an exit code the caller can branch on.
  if (command === "daemon") {
    await useShippedShell(loadEngine)
    const [{ runDaemonCommand }, { engineHostCall }] = await Promise.all([
      import("./daemon.js"),
      import("./engine-host-call.js"),
    ])
    const outcome = await runDaemonCommand(args.slice(1), {
      engine: { run: engineHostCall },
      observe: observeProductHost,
      migration: { run: rollbackMigrateCall },
      pluginRoot: join(packageRoot, "plugin"),
      agentDir: canonicalAgentDir(),
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      platform: process.platform,
    })
    // `omo daemon adopt`: the host released the session, so it resumes here as a normal launch, in its own directory.
    if (typeof outcome === "object" && Array.isArray(outcome.launch)) {
      if (typeof outcome.cwd === "string" && existsSync(outcome.cwd)) process.chdir(outcome.cwd)
      await spawnSenpi(outcome.launch, true)
      return
    }
    process.exitCode = outcome
    return
  }
  if (command === "doctor") {
    // Doctor is a launch too: it reports only what the launch-time preparation could not fix.
    const [{ runDoctorModels }, { printDoctorFix, printDoctorReap, printDoctorReport }, { preparePluginLaunchSpec }] =
      await Promise.all([import("./model-chains.js"), import("./doctor.js"), import("./engine-prepare.js")])
    preparePluginLaunchSpec({ pluginRoot: join(packageRoot, "plugin") })
    if (args[1] === "--models") {
      process.exitCode = await runDoctorModels(args.slice(2), { agentDir: canonicalAgentDir() })
      return
    }
    if (args[1] === "--fix") process.exitCode = await printDoctorFix(args.slice(2))
    else if (args[1] === "--reap") process.exitCode = await printDoctorReap(args.slice(2))
    else process.exitCode = await printDoctorReport()
    return
  }
  if ((command === "--version" || command === "-v") && args.length === 1) {
    const answer = version()
    if (answer.kind === "ok") console.log(`omo ${answer.value.version} (engine: senpi ${answer.value.engine})`)
    process.exitCode = 0
    return
  }
  // The engine is pinned by this package, so a self-update would break the pairing; every
  // self-update spelling runs the product command instead of asking senpi to move the pin.
  if (isSelfUpdate(args)) {
    const { runSelfUpdate } = await import("./self-update.js")
    process.exitCode = await runSelfUpdate(args)
    return
  }
  if (refuseRetiredCommand(args) || refuseSignInPrompt(args)) return
  // `host status --all` stays the engine's answer; omo only adds each terminal row's last activity.
  if (isHostStatusAll(args, process.env)) {
    const [{ runHostStatusAll, sessionActivityReader }, { engineHostCall }] = await Promise.all([
      import("./host-status.js"),
      import("./engine-host-call.js"),
    ])
    process.exitCode = await runHostStatusAll(args, {
      engine: { run: engineHostCall },
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      readActivity: await sessionActivityReader(join(packageRoot, "plugin")),
    })
    return
  }
  // One-shot engine commands go over unchanged: the engine dispatches them on argv[0] (#9572).
  if (isEngineCommand(args)) {
    const pluginRoot = join(packageRoot, "plugin")
    const launch = withProductLaunchSpec(args, pluginRoot)
    const agentDir = canonicalAgentDir()
    if (operatorHostLaunch(args, agentDir)) {
      const result = await spawnSenpi(launch, false, true, agentDir)
      const answer = await observedLaunch(result, { args, agentDir, pluginRoot, observe: observeProductHost })
      process.stdout.write(answer.stdout)
      process.exitCode = answer.exitCode
    } else await spawnSenpi(launch, false)
    return
  }
  if (isInteractiveDefault(args)) {
    notice(releaseBanner())
    if (process.stdout.isTTY === true && setupSuggestionForLaunch()) {
      notice("omo: sibling credentials detected; run `omo setup` to review them")
    }
  }
  await spawnSenpi(args, true)
}

/** The engine's module; an install without one is reported in omo's own words first. */
async function loadEngine() {
  preparedSenpi()
  return import("@code-yeongyu/senpi")
}

async function observeProductHost(socket, timeout, options) {
  const { readHostStatus } = await import("@code-yeongyu/senpi")
  const status = await readHostStatus({ socket, agentDir: options.keyRoot }, { prune: false, timeoutMs: timeout })
  return { launch_profile: status.reachable ? status.launchProfile : undefined }
}
