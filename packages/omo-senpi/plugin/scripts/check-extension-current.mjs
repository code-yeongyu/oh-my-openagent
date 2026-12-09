import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { artifactsMatch } from "./build-artifact.mjs"
import {
  buildExtension,
  COMPUTER_PRELUDE_ASSET_NAME,
  COMPUTER_RUN_WASM_NAME,
  COMPUTER_RUN_WORKER_NAME,
  computerRunWasmSourcePath,
  extensionBuildPaths,
  GATEWAY_STORE_WORKER_NAME,
  memorySyncAssetSources,
  resolveOutputs,
  sdkRuntimeStampPath,
  THREAD_SDK_RELATIVE_PATH,
} from "./build-extension-core.mjs"
import { findStaleRuntimePersona } from "./persona-artifacts.mjs"
import { SDK_RUNTIME_CHUNK_FILE, sdkRuntimeChunkPaths } from "./runtime-files.mjs"

/**
 * Compares the current outputs against an independent reproduction of the build. By default the
 * reproduction is built into a fresh temp root and removed afterwards (the CLI `--check` path).
 * `options.expectedRoot` names an already-built reproduction root (laid out like a build into an
 * empty directory) so callers that check many output trees against the same sources build it once;
 * that root is read only and left in place.
 */
export async function checkExtensionCurrent(options = {}) {
  const {
    output,
    taskOutput,
    memberOutput,
    supervisorOutput,
    advisorRuntimeOutput,
    sidePanelRuntimeOutput,
    onboardingScanRuntimeOutput,
    toolkitSdkOutput,
    bunshinTsOutput,
    rollbackRuntimeOutput,
    computerUseOutput,
    memoryDoctorOutput,
    memoryMemfsOutput,
    memoryPalaceOutput,
    deviceAccountOutput,
    memoryCommandsOutput,
    sessionHistoryOutput,
    recallStoreOutput,
    deviceServiceOutput,
    claudeCodeOutput,
    telemetryPosthogOutput,
    telemetryOtlpOutput,
    memorySyncOutput,
    memorySyncRpcOutput,
    threadClientOutput,
    wakeOutput,
    telemetryRecoveryOutput,
    feedbackOutput,
    desktopToolkitOutput,
    claimReceiptOutput,
    gatewayStoreWorkerOutput,
    threadSdkOutput,
    sdkRuntimeOutputs,
  } = resolveOutputs(options)
  const currentToolkitSdk = await readBuiltEntry(toolkitSdkOutput)
  if (currentToolkitSdk === undefined) return { ok: false, reason: "missing-output", output: toolkitSdkOutput }
  const currentBunshinTs = await readBuiltEntry(bunshinTsOutput)
  if (currentBunshinTs === undefined) return { ok: false, reason: "missing-output", output: bunshinTsOutput }
  const currentRollbackRuntime = await readBuiltEntry(rollbackRuntimeOutput)
  if (currentRollbackRuntime === undefined)
    return { ok: false, reason: "missing-output", output: rollbackRuntimeOutput }
  const currentMain = await readBuiltEntry(output)
  if (currentMain === undefined) return { ok: false, reason: "missing-output", output }
  const currentTask = await readBuiltEntry(taskOutput)
  if (currentTask === undefined) return { ok: false, reason: "missing-output", output: taskOutput }
  const currentMember = await readBuiltEntry(memberOutput)
  if (currentMember === undefined) return { ok: false, reason: "missing-output", output: memberOutput }
  const currentSupervisor = await readBuiltEntry(supervisorOutput)
  if (currentSupervisor === undefined) return { ok: false, reason: "missing-output", output: supervisorOutput }
  const currentAdvisorRuntime = await readBuiltEntry(advisorRuntimeOutput)
  if (currentAdvisorRuntime === undefined) return { ok: false, reason: "missing-output", output: advisorRuntimeOutput }
  const currentSidePanelRuntime = await readBuiltEntry(sidePanelRuntimeOutput)
  if (currentSidePanelRuntime === undefined)
    return { ok: false, reason: "missing-output", output: sidePanelRuntimeOutput }
  const currentOnboardingScanRuntime = await readBuiltEntry(onboardingScanRuntimeOutput)
  if (currentOnboardingScanRuntime === undefined)
    return { ok: false, reason: "missing-output", output: onboardingScanRuntimeOutput }
  const currentMemoryDoctor = await readBuiltEntry(memoryDoctorOutput)
  const currentMemoryMemfs = await readBuiltEntry(memoryMemfsOutput)
  const currentMemoryPalace = await readBuiltEntry(memoryPalaceOutput)
  const currentDeviceAccount = await readBuiltEntry(deviceAccountOutput)
  const currentMemoryCommands = await readBuiltEntry(memoryCommandsOutput)
  const currentSessionHistory = await readBuiltEntry(sessionHistoryOutput)
  const currentRecallStore = await readBuiltEntry(recallStoreOutput)
  const currentDeviceService = await readBuiltEntry(deviceServiceOutput)
  const currentClaudeCode = await readBuiltEntry(claudeCodeOutput)
  const currentTelemetryPosthog = await readBuiltEntry(telemetryPosthogOutput)
  const currentTelemetryOtlp = await readBuiltEntry(telemetryOtlpOutput)
  const currentThreadClient = await readBuiltEntry(threadClientOutput)
  const currentFeedback = await readBuiltEntry(feedbackOutput)
  const currentDesktopToolkit = await readBuiltEntry(desktopToolkitOutput)
  const currentClaimReceipt = await readBuiltEntry(claimReceiptOutput)
  const currentMemorySync = await readBuiltEntry(memorySyncOutput)
  if (currentMemorySync === undefined) return { ok: false, reason: "missing-output", output: memorySyncOutput }
  const currentMemorySyncRpc = await readBuiltEntry(memorySyncRpcOutput)
  if (currentMemorySyncRpc === undefined) return { ok: false, reason: "missing-output", output: memorySyncRpcOutput }
  // Each committed sidecar asset must be byte-identical to its source: the wasm to the INSTALLED Loro
  // package's (a Loro bump without a rebuild would leave a stale binary beside new glue).
  for (const [name, source] of Object.entries(memorySyncAssetSources())) {
    const assetOutput = join(dirname(memorySyncOutput), name)
    const current = await readFile(assetOutput).catch(() => undefined)
    if (current === undefined) return { ok: false, reason: "missing-output", output: assetOutput }
    if (sha256(current) !== sha256(await readFile(source)))
      return { ok: false, reason: "stale-output", output: assetOutput }
  }
  if (currentMemoryDoctor === undefined) return { ok: false, reason: "missing-output", output: memoryDoctorOutput }
  if (currentMemoryMemfs === undefined) return { ok: false, reason: "missing-output", output: memoryMemfsOutput }
  if (currentMemoryPalace === undefined) return { ok: false, reason: "missing-output", output: memoryPalaceOutput }
  if (currentDeviceAccount === undefined) return { ok: false, reason: "missing-output", output: deviceAccountOutput }
  if (currentMemoryCommands === undefined) return { ok: false, reason: "missing-output", output: memoryCommandsOutput }
  if (currentSessionHistory === undefined) return { ok: false, reason: "missing-output", output: sessionHistoryOutput }
  if (currentRecallStore === undefined) return { ok: false, reason: "missing-output", output: recallStoreOutput }
  if (currentDeviceService === undefined) return { ok: false, reason: "missing-output", output: deviceServiceOutput }
  if (currentClaudeCode === undefined) return { ok: false, reason: "missing-output", output: claudeCodeOutput }
  if (currentTelemetryPosthog === undefined)
    return { ok: false, reason: "missing-output", output: telemetryPosthogOutput }
  if (currentTelemetryOtlp === undefined) return { ok: false, reason: "missing-output", output: telemetryOtlpOutput }
  if (currentThreadClient === undefined) return { ok: false, reason: "missing-output", output: threadClientOutput }
  const currentWake = await readBuiltEntry(wakeOutput)
  if (currentWake === undefined) return { ok: false, reason: "missing-output", output: wakeOutput }
  const currentTelemetryRecovery = await readBuiltEntry(telemetryRecoveryOutput)
  if (currentTelemetryRecovery === undefined)
    return { ok: false, reason: "missing-output", output: telemetryRecoveryOutput }
  if (currentFeedback === undefined) return { ok: false, reason: "missing-output", output: feedbackOutput }
  if (currentDesktopToolkit === undefined) return { ok: false, reason: "missing-output", output: desktopToolkitOutput }
  if (currentClaimReceipt === undefined) return { ok: false, reason: "missing-output", output: claimReceiptOutput }
  const currentComputerUse = await readBuiltEntry(computerUseOutput)
  if (currentComputerUse === undefined) return { ok: false, reason: "missing-output", output: computerUseOutput }
  const computerRunWorkerOutput = join(dirname(computerUseOutput), COMPUTER_RUN_WORKER_NAME)
  const currentComputerRunWorker = await readBuiltEntry(computerRunWorkerOutput)
  if (currentComputerRunWorker === undefined)
    return { ok: false, reason: "missing-output", output: computerRunWorkerOutput }
  const computerRunWasmOutput = join(dirname(computerUseOutput), COMPUTER_RUN_WASM_NAME)
  const currentComputerRunWasm = await readFile(computerRunWasmOutput).catch(() => undefined)
  if (currentComputerRunWasm === undefined)
    return { ok: false, reason: "missing-output", output: computerRunWasmOutput }
  if (sha256(currentComputerRunWasm) !== sha256(await readFile(computerRunWasmSourcePath()))) {
    return { ok: false, reason: "stale-output", output: computerRunWasmOutput }
  }
  const currentGatewayStoreWorker = await readBuiltEntry(gatewayStoreWorkerOutput)
  if (currentGatewayStoreWorker === undefined)
    return { ok: false, reason: "missing-output", output: gatewayStoreWorkerOutput }
  const currentThreadSdk = await readBuiltEntry(threadSdkOutput)
  if (currentThreadSdk === undefined) return { ok: false, reason: "missing-output", output: threadSdkOutput }

  for (const path of Object.values(sdkRuntimeOutputs))
    if ((await readBuiltEntry(path)) === undefined) return { ok: false, reason: "missing-output", output: path }

  const ownsReproduction = options.expectedRoot === undefined
  const tempRoot = ownsReproduction ? await mkdtemp(join(tmpdir(), "omo-senpi-build-check-")) : options.expectedRoot
  const expected = {
    outputPath: join(tempRoot, "omo.js"),
    taskOutputPath: join(tempRoot, "omo-task.js"),
    memberOutputPath: join(tempRoot, "omo-member.js"),
    supervisorOutputPath: join(tempRoot, "memory-run-supervisor.mjs"),
    advisorRuntimeOutputPath: join(tempRoot, "omo-init-deep-advisor.js"),
    sidePanelRuntimeOutputPath: join(tempRoot, "omo-side-panel.js"),
    onboardingScanRuntimeOutputPath: join(tempRoot, "omo-onboarding-scan.js"),
    toolkitSdkOutputPath: join(tempRoot, "runtime", "agent-toolkit-sdk", "sdk.js"),
    bunshinTsOutputPath: join(tempRoot, "runtime", "bunshin-ts", "sdk.js"),
    sdkRuntimeRoot: tempRoot,
    rollbackRuntimeOutputPath: join(tempRoot, "runtime", "rollback-migrate.js"),
    memoryDoctorOutputPath: join(tempRoot, "omo-memory-doctor.js"),
    memoryMemfsOutputPath: join(tempRoot, "omo-memory-memfs.js"),
    memoryPalaceOutputPath: join(tempRoot, "omo-memory-palace.js"),
    deviceAccountOutputPath: join(tempRoot, "omo-device-account.js"),
    memoryCommandsOutputPath: join(tempRoot, "omo-memory-commands.js"),
    sessionHistoryOutputPath: join(tempRoot, "omo-session-history.js"),
    recallStoreOutputPath: join(tempRoot, "omo-recall-store.js"),
    deviceServiceOutputPath: join(tempRoot, "omo-device-service.js"),
    claudeCodeOutputPath: join(tempRoot, "omo-claude-code.js"),
    telemetryPosthogOutputPath: join(tempRoot, "omo-telemetry-posthog.js"),
    telemetryOtlpOutputPath: join(tempRoot, "omo-telemetry-otlp.js"),
    memorySyncOutputPath: join(tempRoot, "omo-memory-sync.js"),
    memorySyncRpcOutputPath: join(tempRoot, "omo-memory-sync-rpc.js"),
    threadClientOutputPath: join(tempRoot, "omo-thread-client.js"),
    wakeOutputPath: join(tempRoot, "omo-wake.js"),
    telemetryRecoveryOutputPath: join(tempRoot, "omo-telemetry-recovery.js"),
    feedbackOutputPath: join(tempRoot, "omo-feedback.js"),
    desktopToolkitOutputPath: join(tempRoot, "omo-desktop-toolkit.js"),
    claimReceiptOutputPath: join(tempRoot, "omo-claim-receipt.js"),
    computerUseOutputPath: join(tempRoot, "omo-computer-use.js"),
    gatewayStoreWorkerOutputPath: join(tempRoot, GATEWAY_STORE_WORKER_NAME),
    threadSdkOutputPath: join(tempRoot, THREAD_SDK_RELATIVE_PATH),
  }
  try {
    if (ownsReproduction) await buildExtension(expected)
    const sdkRuntimes = await sdkRuntimeFilesCurrent(sdkRuntimeOutputs, resolveOutputs(expected).sdkRuntimeOutputs)
    if (!sdkRuntimes.ok) return sdkRuntimes
    for (const [current, built, outputFile] of [
      [currentRollbackRuntime, expected.rollbackRuntimeOutputPath, rollbackRuntimeOutput],
      [currentToolkitSdk, expected.toolkitSdkOutputPath, toolkitSdkOutput],
      [currentBunshinTs, expected.bunshinTsOutputPath, bunshinTsOutput],
      [currentMain, expected.outputPath, output],
      [currentTask, expected.taskOutputPath, taskOutput],
      [currentMember, expected.memberOutputPath, memberOutput],
      [currentSupervisor, expected.supervisorOutputPath, supervisorOutput],
      [currentAdvisorRuntime, expected.advisorRuntimeOutputPath, advisorRuntimeOutput],
      [currentSidePanelRuntime, expected.sidePanelRuntimeOutputPath, sidePanelRuntimeOutput],
      [currentOnboardingScanRuntime, expected.onboardingScanRuntimeOutputPath, onboardingScanRuntimeOutput],
      [currentMemoryDoctor, expected.memoryDoctorOutputPath, memoryDoctorOutput],
      [currentMemoryMemfs, expected.memoryMemfsOutputPath, memoryMemfsOutput],
      [currentMemoryPalace, expected.memoryPalaceOutputPath, memoryPalaceOutput],
      [currentDeviceAccount, expected.deviceAccountOutputPath, deviceAccountOutput],
      [currentMemoryCommands, expected.memoryCommandsOutputPath, memoryCommandsOutput],
      [currentSessionHistory, expected.sessionHistoryOutputPath, sessionHistoryOutput],
      [currentRecallStore, expected.recallStoreOutputPath, recallStoreOutput],
      [currentDeviceService, expected.deviceServiceOutputPath, deviceServiceOutput],
      [currentClaudeCode, expected.claudeCodeOutputPath, claudeCodeOutput],
      [currentTelemetryPosthog, expected.telemetryPosthogOutputPath, telemetryPosthogOutput],
      [currentTelemetryOtlp, expected.telemetryOtlpOutputPath, telemetryOtlpOutput],
      [currentMemorySync, expected.memorySyncOutputPath, memorySyncOutput],
      [currentMemorySyncRpc, expected.memorySyncRpcOutputPath, memorySyncRpcOutput],
      [currentThreadClient, expected.threadClientOutputPath, threadClientOutput],
      [currentWake, expected.wakeOutputPath, wakeOutput],
      [currentTelemetryRecovery, expected.telemetryRecoveryOutputPath, telemetryRecoveryOutput],
      [currentFeedback, expected.feedbackOutputPath, feedbackOutput],
      [currentDesktopToolkit, expected.desktopToolkitOutputPath, desktopToolkitOutput],
      [currentClaimReceipt, expected.claimReceiptOutputPath, claimReceiptOutput],
      [currentComputerUse, expected.computerUseOutputPath, computerUseOutput],
      [
        currentComputerRunWorker,
        join(dirname(expected.computerUseOutputPath), COMPUTER_RUN_WORKER_NAME),
        computerRunWorkerOutput,
      ],
      [currentGatewayStoreWorker, expected.gatewayStoreWorkerOutputPath, gatewayStoreWorkerOutput],
      [currentThreadSdk, expected.threadSdkOutputPath, threadSdkOutput],
    ]) {
      if (!artifactsMatch(current, await readFile(built, "utf8"))) {
        return { ok: false, reason: "stale-output", output: outputFile }
      }
    }
    const stalePersona = await findStaleRuntimePersona(tempRoot, dirname(output), extensionBuildPaths.repoRoot)
    if (stalePersona !== undefined) return { ok: false, reason: "stale-output", output: stalePersona }
    const expectedPrelude = await readFile(join(tempRoot, COMPUTER_PRELUDE_ASSET_NAME), "utf8")
    const currentPrelude = await readFile(join(dirname(output), COMPUTER_PRELUDE_ASSET_NAME), "utf8").catch(
      () => undefined,
    )
    if (currentPrelude !== expectedPrelude) {
      return { ok: false, reason: "stale-output", output: join(dirname(output), COMPUTER_PRELUDE_ASSET_NAME) }
    }
    return {
      ok: true,
      output,
      taskOutput,
      memberOutput,
      advisorRuntimeOutput,
      sidePanelRuntimeOutput,
      computerUseOutput,
      gatewayStoreWorkerOutput,
      threadSdkOutput,
      wakeOutput,
    }
  } finally {
    if (ownsReproduction) await rm(tempRoot, { recursive: true, force: true })
  }
}

/**
 * Every SDK runtime file (runtime-files.mjs, one per row) against its reproduction: `current` and `expected` map each
 * row's name to its output path, so a row added to the table is checked like the others.
 */
export async function sdkRuntimeFilesCurrent(current, expected) {
  for (const [name, path] of Object.entries(current)) {
    const text = await readBuiltEntry(path)
    if (text === undefined) return { ok: false, reason: "missing-output", output: path }
    if (!artifactsMatch(text, await readFile(expected[name], "utf8")))
      return { ok: false, reason: "stale-output", output: path }
  }
  const stamp = sdkRuntimeStampPath(current)
  const stampText = await readBuiltEntry(stamp)
  if (stampText === undefined) return { ok: false, reason: "missing-output", output: stamp }
  const expectedStamp = await readFile(sdkRuntimeStampPath(expected), "utf8")
  if (stampText !== expectedStamp) return { ok: false, reason: "stale-output", output: stamp }
  // The chunks the files share (#15857): each one the reproduction's stamp.json lists, and no other chunk file.
  const currentDir = dirname(stamp)
  const expectedDir = dirname(sdkRuntimeStampPath(expected))
  const chunks = sdkRuntimeChunkPaths(expectedStamp).map((path) => basename(path))
  for (const name of chunks) {
    const text = await readBuiltEntry(join(currentDir, name))
    if (text === undefined) return { ok: false, reason: "missing-output", output: join(currentDir, name) }
    if (!artifactsMatch(text, await readFile(join(expectedDir, name), "utf8")))
      return { ok: false, reason: "stale-output", output: join(currentDir, name) }
  }
  const stray = (await readdir(currentDir)).find((name) => SDK_RUNTIME_CHUNK_FILE.test(name) && !chunks.includes(name))
  if (stray !== undefined) return { ok: false, reason: "stale-output", output: join(currentDir, stray) }
  return { ok: true }
}

function isErrno(error, code) {
  return error instanceof Error && "code" in error && error.code === code
}

async function readBuiltEntry(output) {
  try {
    return await readFile(output, "utf8")
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined
    throw error
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}
