import type { buildExtension } from "./build-extension.mjs"

type BuildResult = Awaited<ReturnType<typeof buildExtension>>

export interface ExtensionOutputPaths {
  outputPath: string
  taskOutputPath: string
  memberOutputPath: string
  supervisorOutputPath: string
  advisorRuntimeOutputPath: string
  sidePanelRuntimeOutputPath: string
  onboardingScanRuntimeOutputPath: string
  toolkitSdkOutputPath: string
  bunshinTsOutputPath: string
  omoSdkOutputPath: string
  rollbackRuntimeOutputPath: string
  memoryDoctorOutputPath: string
  memoryMemfsOutputPath: string
  memoryPalaceOutputPath: string
  deviceAccountOutputPath: string
  memoryCommandsOutputPath: string
  sessionHistoryOutputPath: string
  recallStoreOutputPath: string
  deviceServiceOutputPath: string
  claudeCodeOutputPath: string
  telemetryPosthogOutputPath: string
  telemetryOtlpOutputPath: string
  memorySyncOutputPath: string
  memorySyncRpcOutputPath: string
  threadClientOutputPath: string
  wakeOutputPath: string
  telemetryRecoveryOutputPath: string
  feedbackOutputPath: string
  desktopToolkitOutputPath: string
  claimReceiptOutputPath: string
  computerUseOutputPath: string
  gatewayStoreWorkerOutputPath: string
  threadSdkOutputPath: string
  remoteSdkOutputPath: string
}

export type SharedExtensionBuild = { root: string } & ExtensionOutputPaths & BuildResult

export interface BuildFixture {
  warmBuilds(options?: { reproduction?: boolean }): Promise<void>
  sharedOutputs(): Promise<SharedExtensionBuild>
  mutableOutputs(): Promise<{ root: string; mainInputs: string[]; taskInputs: string[] } & ExtensionOutputPaths>
  reproductionRoot(): Promise<string>
  cleanupTest(): Promise<void>
  cleanupFile(): Promise<void>
}

export const BUILD_HOOK_OUTER_BOUND_MS: number
export function outputPathsIn(root: string): ExtensionOutputPaths
export function createBuildFixture(options?: { buildModule?: string }): BuildFixture
