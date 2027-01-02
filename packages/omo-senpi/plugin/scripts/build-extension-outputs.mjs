import { dirname, join } from "node:path"

import {
  COMPUTER_PRELUDE_ASSET_NAME,
  COMPUTER_RUN_WASM_NAME,
  COMPUTER_RUN_WORKER_NAME,
  COMPUTER_SKILL_ASSET_NAME,
  MEMORY_SYNC_ASSET_NAMES,
} from "./build-extension-asset-sources.mjs"
import {
  extensionBuildPaths,
  memorySyncRpcOutputPath,
  GATEWAY_STORE_WORKER_NAME,
  MCP_SEED_CATALOGS_FILE_NAME,
  THREAD_SDK_RELATIVE_PATH,
  REMOTE_SDK_RELATIVE_PATH,
} from "./build-extension-locations.mjs"
import { runtimePersonaSources } from "./persona-artifacts.mjs"
import { sdkRuntimeOutputPaths } from "./runtime-files.mjs"

const {
  repoRoot,
  outputPath,
  taskOutputPath,
  memberOutputPath,
  supervisorOutputPath,
  toolkitSdkOutputPath,
  bunshinTsOutputPath,
  sdkRuntimeRootPath,
  threadSdkOutputPath,
  remoteSdkOutputPath,
  advisorRuntimeOutputPath,
  sidePanelRuntimeOutputPath,
  onboardingScanRuntimeOutputPath,
  rollbackRuntimeOutputPath,
  computerUseOutputPath,
  memoryDoctorOutputPath,
  memoryMemfsOutputPath,
  memoryPalaceOutputPath,
  deviceAccountOutputPath,
  memoryCommandsOutputPath,
  sessionHistoryOutputPath,
  recallStoreOutputPath,
  builtinMcpsRuntimeOutputPath,
  deviceServiceOutputPath,
  claudeCodeOutputPath,
  telemetryPosthogOutputPath,
  telemetryOtlpOutputPath,
  memorySyncOutputPath,
  threadClientOutputPath,
  wakeOutputPath,
  telemetryRecoveryOutputPath,
  feedbackOutputPath,
  desktopToolkitOutputPath,
  claimReceiptOutputPath,
  gatewayStoreWorkerOutputPath,
} = extensionBuildPaths

// An explicit path wins; with only `outputPath` set, every sidecar lands beside it.
export function resolveOutputs(options) {
  const output = options.outputPath ?? outputPath
  const sibling = (explicit, fallback, relativePath) =>
    explicit ?? (options.outputPath === undefined ? fallback : join(dirname(output), relativePath))
  const memorySyncOutput = sibling(options.memorySyncOutputPath, memorySyncOutputPath, "omo-memory-sync.js")
  const computerUseOutput = sibling(options.computerUseOutputPath, computerUseOutputPath, "omo-computer-use.js")
  return {
    companionOutputs: companionOutputs(output, memorySyncOutput, computerUseOutput),
    output,
    taskOutput: sibling(options.taskOutputPath, taskOutputPath, "omo-task.js"),
    memberOutput: sibling(options.memberOutputPath, memberOutputPath, "omo-member.js"),
    supervisorOutput: sibling(options.supervisorOutputPath, supervisorOutputPath, "memory-run-supervisor.mjs"),
    advisorRuntimeOutput: sibling(
      options.advisorRuntimeOutputPath,
      advisorRuntimeOutputPath,
      "omo-init-deep-advisor.js",
    ),
    sidePanelRuntimeOutput: sibling(
      options.sidePanelRuntimeOutputPath,
      sidePanelRuntimeOutputPath,
      "omo-side-panel.js",
    ),
    onboardingScanRuntimeOutput: sibling(
      options.onboardingScanRuntimeOutputPath,
      onboardingScanRuntimeOutputPath,
      "omo-onboarding-scan.js",
    ),
    toolkitSdkOutput: sibling(
      options.toolkitSdkOutputPath,
      toolkitSdkOutputPath,
      join("runtime", "agent-toolkit-sdk", "sdk.js"),
    ),
    bunshinTsOutput: sibling(options.bunshinTsOutputPath, bunshinTsOutputPath, join("runtime", "bunshin-ts", "sdk.js")),
    // Named explicitly or, with only `outputPath` set, beside it; never derived from another file's path.
    sdkRuntimeOutputs: sdkRuntimeOutputPaths(
      options.sdkRuntimeRoot ?? (options.outputPath === undefined ? sdkRuntimeRootPath : dirname(output)),
    ),
    threadSdkOutput: sibling(options.threadSdkOutputPath, threadSdkOutputPath, THREAD_SDK_RELATIVE_PATH),
    remoteSdkOutput: sibling(options.remoteSdkOutputPath, remoteSdkOutputPath, REMOTE_SDK_RELATIVE_PATH),
    rollbackRuntimeOutput: sibling(
      options.rollbackRuntimeOutputPath,
      rollbackRuntimeOutputPath,
      join("runtime", "rollback-migrate.js"),
    ),
    memoryDoctorOutput: sibling(options.memoryDoctorOutputPath, memoryDoctorOutputPath, "omo-memory-doctor.js"),
    memoryMemfsOutput: sibling(options.memoryMemfsOutputPath, memoryMemfsOutputPath, "omo-memory-memfs.js"),
    memoryPalaceOutput: sibling(options.memoryPalaceOutputPath, memoryPalaceOutputPath, "omo-memory-palace.js"),
    deviceAccountOutput: sibling(options.deviceAccountOutputPath, deviceAccountOutputPath, "omo-device-account.js"),
    memoryCommandsOutput: sibling(options.memoryCommandsOutputPath, memoryCommandsOutputPath, "omo-memory-commands.js"),
    sessionHistoryOutput: sibling(options.sessionHistoryOutputPath, sessionHistoryOutputPath, "omo-session-history.js"),
    recallStoreOutput: sibling(options.recallStoreOutputPath, recallStoreOutputPath, "omo-recall-store.js"),
    builtinMcpsRuntimeOutput: sibling(
      options.builtinMcpsRuntimeOutputPath,
      builtinMcpsRuntimeOutputPath,
      "omo-builtin-mcps.js",
    ),
    deviceServiceOutput: sibling(options.deviceServiceOutputPath, deviceServiceOutputPath, "omo-device-service.js"),
    claudeCodeOutput: sibling(options.claudeCodeOutputPath, claudeCodeOutputPath, "omo-claude-code.js"),
    telemetryPosthogOutput: sibling(
      options.telemetryPosthogOutputPath,
      telemetryPosthogOutputPath,
      "omo-telemetry-posthog.js",
    ),
    telemetryOtlpOutput: sibling(options.telemetryOtlpOutputPath, telemetryOtlpOutputPath, "omo-telemetry-otlp.js"),
    memorySyncOutput,
    memorySyncRpcOutput: sibling(options.memorySyncRpcOutputPath, memorySyncRpcOutputPath, "omo-memory-sync-rpc.js"),
    threadClientOutput: sibling(options.threadClientOutputPath, threadClientOutputPath, "omo-thread-client.js"),
    wakeOutput: sibling(options.wakeOutputPath, wakeOutputPath, "omo-wake.js"),
    telemetryRecoveryOutput: sibling(
      options.telemetryRecoveryOutputPath,
      telemetryRecoveryOutputPath,
      "omo-telemetry-recovery.js",
    ),
    feedbackOutput: sibling(options.feedbackOutputPath, feedbackOutputPath, "omo-feedback.js"),
    desktopToolkitOutput: sibling(options.desktopToolkitOutputPath, desktopToolkitOutputPath, "omo-desktop-toolkit.js"),
    claimReceiptOutput: sibling(options.claimReceiptOutputPath, claimReceiptOutputPath, "omo-claim-receipt.js"),
    computerUseOutput,
    gatewayStoreWorkerOutput: sibling(
      options.gatewayStoreWorkerOutputPath,
      gatewayStoreWorkerOutputPath,
      GATEWAY_STORE_WORKER_NAME,
    ),
  }
}

/**
 * Files the build writes beside an entry instead of as an entry of their own, by file name, each in the directory of
 * the output it ships with: the staged personas, the computer-use prelude, the binding's skill and the MCP seed catalog
 * sidecar beside the main entry, the sync sidecar's file-loader assets beside it, and the computer.run worker and its wasm
 * beside omo-computer-use.js, which
 * `senpi-desktop-service`'s sandbox resolves from its own module location. A relocated owner moves its companions, so
 * the freshness check compares the copy the build actually wrote (#9568).
 */
function companionOutputs(output, memorySyncOutput, computerUseOutput) {
  const beside = (owner, names) => names.map((name) => [name, join(dirname(owner), name)])
  return Object.fromEntries([
    ...beside(output, [
      ...runtimePersonaSources(repoRoot).map(([name]) => name),
      COMPUTER_PRELUDE_ASSET_NAME,
      COMPUTER_SKILL_ASSET_NAME,
      MCP_SEED_CATALOGS_FILE_NAME,
    ]),
    ...beside(memorySyncOutput, MEMORY_SYNC_ASSET_NAMES),
    ...beside(computerUseOutput, [COMPUTER_RUN_WORKER_NAME, COMPUTER_RUN_WASM_NAME]),
  ])
}
