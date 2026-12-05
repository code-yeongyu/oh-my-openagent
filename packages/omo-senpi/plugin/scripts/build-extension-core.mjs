import { copyFile, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  computerRunWorkerEntryPath,
  computerPreludeAssetSource,
  COMPUTER_RUN_WORKER_NAME,
  COMPUTER_RUN_WASM_NAME,
  computerRunWasmSourcePath,
  COMPUTER_PRELUDE_ASSET_NAME,
} from "./build-extension-asset-sources.mjs"
import { buildEntry } from "./build-extension-entry.mjs"
import {
  entryPath,
  taskEntryPath,
  memberEntryPath,
  supervisorEntryPath,
  gatewayStoreWorkerEntryPath,
  toolkitSdkEntryPath,
  bunshinTsEntryPath,
  threadSdkEntryPath,
  advisorRuntimeEntryPath,
  sidePanelRuntimeEntryPath,
  onboardingScanRuntimeEntryPath,
  computerUseEntryPath,
  memoryDoctorEntryPath,
  memoryMemfsEntryPath,
  memoryPalaceEntryPath,
  deviceAccountEntryPath,
  memoryCommandsEntryPath,
  sessionHistoryEntryPath,
  recallStoreEntryPath,
  deviceServiceEntryPath,
  telemetryPosthogEntryPath,
  telemetryOtlpEntryPath,
  memorySyncEntryPath,
  memorySyncRpcEntryPath,
  threadClientEntryPath,
  wakeEntryPath,
  telemetryRecoveryEntryPath,
  feedbackEntryPath,
  desktopToolkitEntryPath,
  claimReceiptEntryPath,
  rollbackRuntimeEntryPath,
  extensionBuildPaths,
} from "./build-extension-locations.mjs"
import { resolveOutputs } from "./build-extension-outputs.mjs"
import { buildSdkRuntimeFiles } from "./build-extension-sdk.mjs"
import {
  externalSpecifiers,
  sdkExternalSpecifiers,
  threadClientExternalSpecifiers,
} from "./build-extension-settings.mjs"
import { stageRuntimePersonas } from "./persona-artifacts.mjs"

const { packageRoot, repoRoot } = extensionBuildPaths

export {
  COMPUTER_RUN_WORKER_NAME,
  COMPUTER_RUN_WASM_NAME,
  computerRunWasmSourcePath,
  MEMORY_SYNC_WASM_NAME,
  MEMORY_SYNC_ASSET_NAMES,
  memorySyncAssetSources,
  loroWasmSourcePath,
  COMPUTER_PRELUDE_ASSET_NAME,
} from "./build-extension-asset-sources.mjs"
export {
  GATEWAY_STORE_WORKER_NAME,
  THREAD_SDK_RELATIVE_PATH,
  extensionBuildPaths,
} from "./build-extension-locations.mjs"
export { resolveOutputs } from "./build-extension-outputs.mjs"
export {
  buildOmoSdkRuntime,
  buildRuntimeFile,
  buildSdkRuntimeFiles,
  sdkRuntimeStampPath,
  runtimeFileExternals,
} from "./build-extension-sdk.mjs"
export { SENPI_LOADER_ALIASES, digestSettingsFor } from "./build-extension-settings.mjs"
export { resolveBunExecutable, runBuildCommand } from "./build-extension-entry.mjs"

export const omoSenpiBuildDefines = (version) => ({ OMO_SENPI_PACKAGE_VERSION: version, OMO_SENPI_BUNDLED: true })

export async function buildExtension(options = {}) {
  const packageManifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
  if (typeof packageManifest.version !== "string" || packageManifest.version.length === 0) {
    throw new Error("omo-senpi package manifest must contain a version")
  }
  const buildDefines = omoSenpiBuildDefines(packageManifest.version)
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
    sdkRuntimeOutputs,
    threadSdkOutput,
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
  } = resolveOutputs(options)
  const toolkitSdkInputs = await buildEntry(toolkitSdkEntryPath, toolkitSdkOutput, buildDefines, sdkExternalSpecifiers)
  const bunshinTsInputs = await buildEntry(bunshinTsEntryPath, bunshinTsOutput, buildDefines, sdkExternalSpecifiers)
  // The root's thread core carries the same parked-session wake as the thread SDK below (#14972), loaded the same way.
  const sdkRuntimeInputs = await buildSdkRuntimeFiles(sdkRuntimeOutputs, buildDefines)
  const mainInputs = await buildEntry(entryPath, output, buildDefines)
  const taskInputs = await buildEntry(taskEntryPath, taskOutput, buildDefines)
  const memberInputs = await buildEntry(memberEntryPath, memberOutput, buildDefines)
  const supervisorInputs = await buildEntry(supervisorEntryPath, supervisorOutput, buildDefines)
  const advisorRuntimeInputs = await buildEntry(advisorRuntimeEntryPath, advisorRuntimeOutput, buildDefines)
  const sidePanelRuntimeInputs = await buildEntry(sidePanelRuntimeEntryPath, sidePanelRuntimeOutput, buildDefines)
  const onboardingScanRuntimeInputs = await buildEntry(
    onboardingScanRuntimeEntryPath,
    onboardingScanRuntimeOutput,
    buildDefines,
  )
  const rollbackRuntimeInputs = await buildEntry(
    rollbackRuntimeEntryPath,
    rollbackRuntimeOutput,
    buildDefines,
    sdkExternalSpecifiers,
  )
  const memoryDoctorInputs = await buildEntry(memoryDoctorEntryPath, memoryDoctorOutput, buildDefines)
  const memoryMemfsInputs = await buildEntry(memoryMemfsEntryPath, memoryMemfsOutput, buildDefines)
  const memoryPalaceInputs = await buildEntry(memoryPalaceEntryPath, memoryPalaceOutput, buildDefines)
  const deviceAccountInputs = await buildEntry(deviceAccountEntryPath, deviceAccountOutput, buildDefines)
  const memoryCommandsInputs = await buildEntry(memoryCommandsEntryPath, memoryCommandsOutput, buildDefines)
  const sessionHistoryInputs = await buildEntry(sessionHistoryEntryPath, sessionHistoryOutput, buildDefines)
  const recallStoreInputs = await buildEntry(recallStoreEntryPath, recallStoreOutput, buildDefines)
  const deviceServiceInputs = await buildEntry(deviceServiceEntryPath, deviceServiceOutput, buildDefines)
  const telemetryPosthogInputs = await buildEntry(telemetryPosthogEntryPath, telemetryPosthogOutput, buildDefines)
  const telemetryOtlpInputs = await buildEntry(telemetryOtlpEntryPath, telemetryOtlpOutput, buildDefines)
  const memorySyncInputs = await buildEntry(memorySyncEntryPath, memorySyncOutput, buildDefines, externalSpecifiers, {
    assets: true,
  })
  const memorySyncRpcInputs = await buildEntry(memorySyncRpcEntryPath, memorySyncRpcOutput, buildDefines)
  const threadClientInputs = await buildEntry(
    threadClientEntryPath,
    threadClientOutput,
    buildDefines,
    threadClientExternalSpecifiers,
  )
  const wakeInputs = await buildEntry(wakeEntryPath, wakeOutput, buildDefines)
  const telemetryRecoveryInputs = await buildEntry(telemetryRecoveryEntryPath, telemetryRecoveryOutput, buildDefines)
  const feedbackInputs = await buildEntry(feedbackEntryPath, feedbackOutput, buildDefines)
  const desktopToolkitInputs = await buildEntry(desktopToolkitEntryPath, desktopToolkitOutput, buildDefines)
  const claimReceiptInputs = await buildEntry(claimReceiptEntryPath, claimReceiptOutput, buildDefines)
  const computerUseInputs = await buildEntry(computerUseEntryPath, computerUseOutput, buildDefines)
  const computerRunWorkerInputs = await buildEntry(
    computerRunWorkerEntryPath,
    join(dirname(computerUseOutput), COMPUTER_RUN_WORKER_NAME),
    buildDefines,
    sdkExternalSpecifiers,
  )
  await copyFile(computerRunWasmSourcePath(), join(dirname(computerUseOutput), COMPUTER_RUN_WASM_NAME))
  const gatewayStoreWorkerInputs = await buildEntry(
    gatewayStoreWorkerEntryPath,
    gatewayStoreWorkerOutput,
    buildDefines,
    sdkExternalSpecifiers,
  )
  // #14616: the SDK's default account surface loads the plugin's thread client and device-account sidecars at run time
  // through the plugin manifest's import map, so neither is inlined into it; its send loads the wake sidecar the same way
  // to wake a parked session (#14972).
  const threadSdkInputs = await buildEntry(threadSdkEntryPath, threadSdkOutput, buildDefines, [
    ...sdkExternalSpecifiers,
    "#omo-thread-client-runtime",
    "#omo-thread-session-runtime",
    "#omo-device-account-runtime",
    "#omo-wake-runtime",
  ])
  // Bundling inlines assets.ts but its markdown is read from disk at runtime next to the bundle,
  // so the persona and the computer-use prelude are staged into the directory the loader runs from.
  await Promise.all([
    stageRuntimePersonas(repoRoot, dirname(output)),
    writeFile(join(dirname(output), COMPUTER_PRELUDE_ASSET_NAME), await readFile(computerPreludeAssetSource, "utf8")),
  ])
  return {
    mainInputs,
    taskInputs,
    memberInputs,
    supervisorInputs,
    advisorRuntimeInputs,
    sidePanelRuntimeInputs,
    onboardingScanRuntimeInputs,
    toolkitSdkInputs,
    bunshinTsInputs,
    sdkRuntimeInputs,
    rollbackRuntimeInputs,
    computerUseInputs,
    computerRunWorkerInputs,
    memoryDoctorInputs,
    memoryMemfsInputs,
    memoryPalaceInputs,
    deviceAccountInputs,
    memoryCommandsInputs,
    sessionHistoryInputs,
    recallStoreInputs,
    deviceServiceInputs,
    telemetryPosthogInputs,
    telemetryOtlpInputs,
    memorySyncInputs,
    memorySyncRpcInputs,
    threadClientInputs,
    wakeInputs,
    telemetryRecoveryInputs,
    feedbackInputs,
    desktopToolkitInputs,
    claimReceiptInputs,
    gatewayStoreWorkerInputs,
    threadSdkInputs,
  }
}
