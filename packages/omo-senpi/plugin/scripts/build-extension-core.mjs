import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { dirname, join } from "node:path"

import { createMinifyPool } from "./build-artifact.mjs"

import {
  computerRunWorkerEntryPath,
  computerPreludeAssetSource,
  COMPUTER_RUN_WORKER_NAME,
  COMPUTER_RUN_WASM_NAME,
  computerRunWasmSourcePath,
  COMPUTER_PRELUDE_ASSET_NAME,
  COMPUTER_SKILL_ASSET_NAME,
  computerSkillAssetSource,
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
  builtinMcpsRuntimeEntryPath,
  deviceServiceEntryPath,
  claudeCodeEntryPath,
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
  MCP_SEED_CATALOGS_FILE_NAME,
  mcpSeedCatalogsSourcePath,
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
  COMPUTER_RUN_WASM_NAME,
  MEMORY_SYNC_WASM_NAME,
  MEMORY_SYNC_ASSET_NAMES,
  loroWasmSourcePath,
  COMPUTER_PRELUDE_ASSET_NAME,
  COMPUTER_SKILL_ASSET_NAME,
} from "./build-extension-asset-sources.mjs"
export {
  GATEWAY_STORE_WORKER_NAME,
  MCP_SEED_CATALOGS_FILE_NAME,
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

function buildConcurrency() {
  const override = Number(process.env["OMO_SENPI_BUILD_CONCURRENCY"] ?? "")
  if (Number.isInteger(override) && override >= 1) return override
  return process.versions.bun === undefined ? Math.max(1, Math.min(3, availableParallelism())) : 1
}

async function runPool(tasks, concurrency) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length))
  const results = new Array(tasks.length)
  let next = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < tasks.length) {
        const idx = next++
        results[idx] = await tasks[idx]()
      }
    }),
  )
  return results
}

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
    remoteSdkOutput,
    rollbackRuntimeOutput,
    computerUseOutput,
    memoryDoctorOutput,
    memoryMemfsOutput,
    memoryPalaceOutput,
    deviceAccountOutput,
    memoryCommandsOutput,
    sessionHistoryOutput,
    recallStoreOutput,
    builtinMcpsRuntimeOutput,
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
    companionOutputs,
  } = resolveOutputs(options)
  const concurrency = buildConcurrency()
  const pool = createMinifyPool(concurrency)
  const entryOpts = (extra = {}) => ({ ...extra, minify: pool.minify })
  try {
    // The root's thread core carries the same parked-session wake as the thread SDK below (#14972), loaded the same way.
    const sdkRuntimeInputs = await buildSdkRuntimeFiles(sdkRuntimeOutputs, buildDefines, undefined, {
      concurrency,
      minify: pool.minify,
    })
    const [
      toolkitSdkInputs,
      bunshinTsInputs,
      mainInputs,
      taskInputs,
      memberInputs,
      supervisorInputs,
      advisorRuntimeInputs,
      sidePanelRuntimeInputs,
      onboardingScanRuntimeInputs,
      rollbackRuntimeInputs,
      memoryDoctorInputs,
      memoryMemfsInputs,
      memoryPalaceInputs,
      deviceAccountInputs,
      memoryCommandsInputs,
      sessionHistoryInputs,
      recallStoreInputs,
      builtinMcpsRuntimeInputs,
      deviceServiceInputs,
      claudeCodeInputs,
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
      computerUseInputs,
      computerRunWorkerInputs,
      gatewayStoreWorkerInputs,
      threadSdkInputs,
    ] = await runPool(
      [
        () => buildEntry(toolkitSdkEntryPath, toolkitSdkOutput, buildDefines, sdkExternalSpecifiers, entryOpts()),
        () => buildEntry(bunshinTsEntryPath, bunshinTsOutput, buildDefines, sdkExternalSpecifiers, entryOpts()),
        () => buildEntry(entryPath, output, buildDefines, undefined, entryOpts()),
        () => buildEntry(taskEntryPath, taskOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(memberEntryPath, memberOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(supervisorEntryPath, supervisorOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(advisorRuntimeEntryPath, advisorRuntimeOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(sidePanelRuntimeEntryPath, sidePanelRuntimeOutput, buildDefines, undefined, entryOpts()),
        () =>
          buildEntry(onboardingScanRuntimeEntryPath, onboardingScanRuntimeOutput, buildDefines, undefined, entryOpts()),
        () =>
          buildEntry(rollbackRuntimeEntryPath, rollbackRuntimeOutput, buildDefines, sdkExternalSpecifiers, entryOpts()),
        () => buildEntry(memoryDoctorEntryPath, memoryDoctorOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(memoryMemfsEntryPath, memoryMemfsOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(memoryPalaceEntryPath, memoryPalaceOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(deviceAccountEntryPath, deviceAccountOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(memoryCommandsEntryPath, memoryCommandsOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(sessionHistoryEntryPath, sessionHistoryOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(recallStoreEntryPath, recallStoreOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(builtinMcpsRuntimeEntryPath, builtinMcpsRuntimeOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(deviceServiceEntryPath, deviceServiceOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(claudeCodeEntryPath, claudeCodeOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(telemetryPosthogEntryPath, telemetryPosthogOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(telemetryOtlpEntryPath, telemetryOtlpOutput, buildDefines, undefined, entryOpts()),
        () =>
          buildEntry(
            memorySyncEntryPath,
            memorySyncOutput,
            buildDefines,
            externalSpecifiers,
            entryOpts({ assets: true }),
          ),
        () => buildEntry(memorySyncRpcEntryPath, memorySyncRpcOutput, buildDefines, undefined, entryOpts()),
        () =>
          buildEntry(
            threadClientEntryPath,
            threadClientOutput,
            buildDefines,
            threadClientExternalSpecifiers,
            entryOpts(),
          ),
        () => buildEntry(wakeEntryPath, wakeOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(telemetryRecoveryEntryPath, telemetryRecoveryOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(feedbackEntryPath, feedbackOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(desktopToolkitEntryPath, desktopToolkitOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(claimReceiptEntryPath, claimReceiptOutput, buildDefines, undefined, entryOpts()),
        () => buildEntry(computerUseEntryPath, computerUseOutput, buildDefines, undefined, entryOpts()),
        () =>
          buildEntry(
            computerRunWorkerEntryPath,
            companionOutputs[COMPUTER_RUN_WORKER_NAME],
            buildDefines,
            sdkExternalSpecifiers,
            entryOpts(),
          ),
        () =>
          buildEntry(
            gatewayStoreWorkerEntryPath,
            gatewayStoreWorkerOutput,
            buildDefines,
            sdkExternalSpecifiers,
            entryOpts(),
          ),
        // #14616: the SDK's default account surface loads the plugin's thread client and device-account sidecars at run time
        // through the plugin manifest's import map, so neither is inlined into it; its send loads the wake sidecar the same way
        // to wake a parked session (#14972).
        () =>
          buildEntry(
            threadSdkEntryPath,
            threadSdkOutput,
            buildDefines,
            [
              ...sdkExternalSpecifiers,
              "#omo-thread-client-runtime",
              "#omo-thread-session-runtime",
              "#omo-device-account-runtime",
              "#omo-wake-runtime",
            ],
            entryOpts(),
          ),
      ],
      concurrency,
    )
    await mkdir(dirname(remoteSdkOutput), { recursive: true })
    await mkdir(dirname(computerUseOutput), { recursive: true })
    await mkdir(dirname(companionOutputs[COMPUTER_SKILL_ASSET_NAME]), { recursive: true })
    // Bundling inlines assets.ts but its markdown is read from disk at runtime next to the bundle,
    // so the persona, the computer-use prelude and the MCP seed catalogs are staged into the directory the loaders run from.
    await Promise.all([
      // The same Node ESM bundle resolves the thread client through either package's imports map.
      copyFile(join(repoRoot, "packages/omo-native/bin/lib/remote-sdk.generated.js"), remoteSdkOutput),
      copyFile(computerRunWasmSourcePath(), companionOutputs[COMPUTER_RUN_WASM_NAME]),
      stageRuntimePersonas(repoRoot, dirname(output)),
      writeFile(companionOutputs[COMPUTER_PRELUDE_ASSET_NAME], await readFile(computerPreludeAssetSource, "utf8")),
      copyFile(computerSkillAssetSource, companionOutputs[COMPUTER_SKILL_ASSET_NAME]),
      copyFile(mcpSeedCatalogsSourcePath, companionOutputs[MCP_SEED_CATALOGS_FILE_NAME]),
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
      builtinMcpsRuntimeInputs,
      deviceServiceInputs,
      claudeCodeInputs,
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
  } finally {
    await pool.close()
  }
}
