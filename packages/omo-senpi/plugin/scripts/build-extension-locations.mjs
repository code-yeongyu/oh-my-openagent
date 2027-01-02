import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginRoot = dirname(scriptDir)
const packageRoot = dirname(pluginRoot)
const repoRoot = join(packageRoot, "..", "..")
export const entryPath = join(packageRoot, "src", "extension", "bundled-index.ts")
const outputPath =
  process.env.OMO_SENPI_PLUGIN_OUTPUT === undefined
    ? join(pluginRoot, "extensions", "omo.js")
    : join(process.env.OMO_SENPI_PLUGIN_OUTPUT, "extensions", "omo.js")
export const taskEntryPath = join(packageRoot, "src", "extension", "omo-task.ts")
const taskOutputPath =
  process.env.OMO_SENPI_PLUGIN_OUTPUT === undefined
    ? join(pluginRoot, "extensions", "omo-task.js")
    : join(process.env.OMO_SENPI_PLUGIN_OUTPUT, "extensions", "omo-task.js")
export const memberEntryPath = join(repoRoot, "packages", "senpi-task", "src", "team", "member-extension", "index.ts")
const memberOutputPath =
  process.env.OMO_SENPI_PLUGIN_OUTPUT === undefined
    ? join(pluginRoot, "extensions", "omo-member.js")
    : join(process.env.OMO_SENPI_PLUGIN_OUTPUT, "extensions", "omo-member.js")
export const supervisorEntryPath = join(
  packageRoot,
  "src",
  "components",
  "memory",
  "worker",
  "memory-run-supervisor.ts",
)
const supervisorOutputPath =
  process.env.OMO_SENPI_PLUGIN_OUTPUT === undefined
    ? join(pluginRoot, "extensions", "memory-run-supervisor.mjs")
    : join(process.env.OMO_SENPI_PLUGIN_OUTPUT, "extensions", "memory-run-supervisor.mjs")
// The thread gateway's store runs in a worker thread (`new Worker(url)`), which a bundler cannot
// inline, so it ships as its own entry beside omo.js; `gateway/store.ts` resolves this name from
// its own module location and falls back to `store-worker.ts` in source.
export const GATEWAY_STORE_WORKER_NAME = "gateway-store-worker.mjs"
export const gatewayStoreWorkerEntryPath = join(
  packageRoot,
  "src",
  "components",
  "thread",
  "gateway",
  "store-worker.ts",
)
const gatewayStoreWorkerOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  GATEWAY_STORE_WORKER_NAME,
)
export const toolkitSdkEntryPath = join(packageRoot, "src", "extension", "agent-toolkit-sdk.ts")
const toolkitSdkOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "runtime",
  "agent-toolkit-sdk",
  "sdk.js",
)
export const bunshinTsEntryPath = join(packageRoot, "src", "components", "remote", "bunshin-ts", "bunshin-ts-sdk.ts")
const bunshinTsOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, "runtime", "bunshin-ts", "sdk.js")
// The account, device, device-service and configuration SDK eval cells import from OMO_SDK_ROOT. The SDK runtime files
// (runtime-files.mjs) are written at their table outputs under one plugin output root.
const sdkRuntimeRootPath = process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot
// The `omo thread` CLI and connector scripts import this SDK without an agent session; it points
// the gateway store at the worker sidecar in `extensions/` (two levels up from its own file).
export const THREAD_SDK_RELATIVE_PATH = join("runtime", "thread-sdk", "sdk.js")
export const REMOTE_SDK_RELATIVE_PATH = join("runtime", "remote-sdk", "sdk.js")
export const threadSdkEntryPath = join(packageRoot, "src", "extension", "thread-sdk.ts")
const threadSdkOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, THREAD_SDK_RELATIVE_PATH)
const remoteSdkOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, REMOTE_SDK_RELATIVE_PATH)
export const advisorRuntimeEntryPath = join(packageRoot, "src", "components", "init-deep-advisor", "runtime.ts")
const advisorRuntimeOutputPath =
  process.env.OMO_SENPI_PLUGIN_OUTPUT === undefined
    ? join(pluginRoot, "extensions", "omo-init-deep-advisor.js")
    : join(process.env.OMO_SENPI_PLUGIN_OUTPUT, "extensions", "omo-init-deep-advisor.js")
export const sidePanelRuntimeEntryPath = join(packageRoot, "src", "components", "side-panel", "runtime.ts")
const sidePanelRuntimeOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-side-panel.js",
)
export const onboardingScanRuntimeEntryPath = join(packageRoot, "src", "components", "onboarding", "scan-runtime.ts")
const onboardingScanRuntimeOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-onboarding-scan.js",
)
export const computerUseEntryPath = join(packageRoot, "src", "components", "computer-use", "runtime.ts")
const computerUseOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-computer-use.js",
)
export const memoryDoctorEntryPath = join(packageRoot, "src", "components", "memory", "commands", "doctor-runtime.ts")
export const memoryMemfsEntryPath = join(packageRoot, "src", "components", "memory", "commands", "memfs-runtime.ts")
export const memoryPalaceEntryPath = join(packageRoot, "src", "components", "memory", "palace", "runtime.ts")
export const deviceAccountEntryPath = join(
  packageRoot,
  "src",
  "components",
  "memory",
  "device-session",
  "account-runtime.ts",
)
export const memoryCommandsEntryPath = join(packageRoot, "src", "components", "memory", "commands", "runtime.ts")
export const sessionHistoryEntryPath = join(
  packageRoot,
  "src",
  "components",
  "onboarding",
  "session-history",
  "runtime.ts",
)
export const recallStoreEntryPath = join(packageRoot, "src", "components", "memory", "recall-store-runtime.ts")
export const builtinMcpsRuntimeEntryPath = join(packageRoot, "src", "components", "builtin-mcps", "runtime.ts")
const builtinMcpsRuntimeOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-builtin-mcps.js",
)
export const MCP_SEED_CATALOGS_FILE_NAME = "mcp-seed-catalogs.json"
export const mcpSeedCatalogsSourcePath = join(
  packageRoot,
  "src",
  "components",
  "builtin-mcps",
  "seed-catalogs.generated.json",
)
export const deviceServiceEntryPath = join(packageRoot, "src", "components", "device-service", "runtime.ts")
export const claudeCodeEntryPath = join(packageRoot, "src", "components", "claude-code", "acquire.ts")
export const telemetryPosthogEntryPath = join(packageRoot, "src", "components", "telemetry", "posthog-runtime.ts")
export const telemetryOtlpEntryPath = join(packageRoot, "src", "components", "telemetry", "otlp-runtime.ts")
// The sync engine sidecar carries the Loro runtime; its wasm is emitted beside it under this fixed name
// (the engine's loader reads it relative to its own module), so omo.js never pulls Loro in.
export const memorySyncEntryPath = join(packageRoot, "src", "components", "memory", "sync-runtime.ts")
export const memorySyncRpcEntryPath = join(packageRoot, "src", "components", "memory", "sync-rpc-runtime.ts")
export const threadClientEntryPath = join(packageRoot, "src", "components", "thread", "client-runtime.ts")
export const wakeEntryPath = join(packageRoot, "src", "components", "thread", "wake", "wake-runtime.ts")
export const telemetryRecoveryEntryPath = join(
  packageRoot,
  "src",
  "components",
  "telemetry",
  "session-summary-recovery.ts",
)
export const feedbackEntryPath = join(packageRoot, "src", "components", "feedback", "runtime.ts")
export const desktopToolkitEntryPath = join(packageRoot, "src", "components", "desktop-toolkit", "runtime.ts")
export const claimReceiptEntryPath = join(packageRoot, "src", "components", "claim-receipt", "runtime.ts")
const memoryDoctorOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-memory-doctor.js",
)
const memoryMemfsOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-memory-memfs.js",
)
const memoryPalaceOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-memory-palace.js",
)
const deviceAccountOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-device-account.js",
)
const memoryCommandsOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-memory-commands.js",
)
const sessionHistoryOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-session-history.js",
)
const recallStoreOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-recall-store.js",
)
const deviceServiceOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-device-service.js",
)
const claudeCodeOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, "extensions", "omo-claude-code.js")
const telemetryPosthogOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-telemetry-posthog.js",
)
const telemetryOtlpOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-telemetry-otlp.js",
)
const memorySyncOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, "extensions", "omo-memory-sync.js")
export const memorySyncRpcOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-memory-sync-rpc.js",
)
const threadClientOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-thread-client.js",
)
const wakeOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, "extensions", "omo-wake.js")
const telemetryRecoveryOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-telemetry-recovery.js",
)
const feedbackOutputPath = join(process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot, "extensions", "omo-feedback.js")
const desktopToolkitOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-desktop-toolkit.js",
)
const claimReceiptOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "extensions",
  "omo-claim-receipt.js",
)
export const rollbackRuntimeEntryPath = join(packageRoot, "src", "extension", "rollback-migrate-runtime.ts")
const rollbackRuntimeOutputPath = join(
  process.env.OMO_SENPI_PLUGIN_OUTPUT ?? pluginRoot,
  "runtime",
  "rollback-migrate.js",
)

export const extensionBuildPaths = {
  scriptDir,
  pluginRoot,
  packageRoot,
  repoRoot,
  mcpSeedCatalogsSourcePath,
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
}
