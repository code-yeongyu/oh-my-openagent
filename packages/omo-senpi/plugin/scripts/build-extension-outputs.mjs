import { dirname, join } from "node:path"

import {
  extensionBuildPaths,
  memorySyncRpcOutputPath,
  GATEWAY_STORE_WORKER_NAME,
  THREAD_SDK_RELATIVE_PATH,
} from "./build-extension-locations.mjs"
import { sdkRuntimeOutputPaths } from "./runtime-files.mjs"

const {
  outputPath,
  taskOutputPath,
  memberOutputPath,
  supervisorOutputPath,
  toolkitSdkOutputPath,
  bunshinTsOutputPath,
  sdkRuntimeRootPath,
  threadSdkOutputPath,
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
  return {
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
    deviceServiceOutput: sibling(options.deviceServiceOutputPath, deviceServiceOutputPath, "omo-device-service.js"),
    claudeCodeOutput: sibling(options.claudeCodeOutputPath, claudeCodeOutputPath, "omo-claude-code.js"),
    telemetryPosthogOutput: sibling(
      options.telemetryPosthogOutputPath,
      telemetryPosthogOutputPath,
      "omo-telemetry-posthog.js",
    ),
    telemetryOtlpOutput: sibling(options.telemetryOtlpOutputPath, telemetryOtlpOutputPath, "omo-telemetry-otlp.js"),
    memorySyncOutput: sibling(options.memorySyncOutputPath, memorySyncOutputPath, "omo-memory-sync.js"),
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
    computerUseOutput: sibling(options.computerUseOutputPath, computerUseOutputPath, "omo-computer-use.js"),
    gatewayStoreWorkerOutput: sibling(
      options.gatewayStoreWorkerOutputPath,
      gatewayStoreWorkerOutputPath,
      GATEWAY_STORE_WORKER_NAME,
    ),
  }
}
