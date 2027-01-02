/// <reference types="bun-types" />
// First: the guards resolve this machine's own device-service dir and credential store before installHermeticHome()
// replaces HOME and installs the hermetic in-memory store.
import "./test-support/real-account-test-guard.preload"
// Second: skill/agent/command discovery reads the developer's real HOME, the engine's agent dir falls back to
// os.homedir(), and a product module may capture a home-derived path while it is imported. The per-process temp home
// (test-hermetic-home.ts) is installed before any product module below is evaluated (#16885).
import "./test-support/hermetic-home.preload"
import { afterEach, beforeEach, mock, setDefaultTimeout } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { _resetForTesting as resetClaudeSessionState } from "./packages/omo-opencode/src/features/claude-code-session-state/state"
import { _resetTaskToastManagerForTesting as resetTaskToastManager } from "./packages/omo-opencode/src/features/task-toast-manager/manager"
import { _resetForTesting as resetModelFallbackState } from "./packages/omo-opencode/src/hooks/model-fallback/hook"
import { RULES_INJECTOR_STORAGE } from "./packages/omo-opencode/src/hooks/rules-injector/constants"
import { _resetMemCacheForTesting as resetConnectedProvidersCache } from "./packages/omo-opencode/src/shared/connected-providers-cache"
import { getOmoOpenCodeCacheDir } from "./packages/omo-opencode/src/shared/data-path"
import { releaseAllPromptAsyncReservationsForTesting } from "./packages/omo-opencode/src/shared/prompt-async-gate"
import { resetLiveServerRouteForTesting } from "./packages/omo-opencode/src/shared/live-server-route"
import { installModuleMockLifecycle } from "./packages/omo-opencode/src/testing/module-mock-lifecycle"
import { ensureVendoredLspDaemonBuilt } from "./script/ensure-vendored-lsp-daemon"
import { stageLspDaemonRuntime } from "./packages/omo-senpi/plugin/scripts/stage-lsp-daemon-runtime.mjs"
import { installEnvironmentIntegrityCheck } from "./test-support/environment-integrity"
import { installPostHogTestGuard } from "./test-support/posthog-test-guard"
import { memoryGitEnvironment } from "./packages/memory-core/src/git/exec-environment"
import { resetTestDeadline } from "./test-support/test-deadline"

// Installer/doctor integration tests need the vendored lsp-daemon dist that CI builds
// out-of-band before `bun test`; mirror that here so fresh clones/worktrees pass too.
const builtLspDaemon = await ensureVendoredLspDaemonBuilt({
  packageDir: join(import.meta.dir, "packages", "lsp-daemon"),
})
// The freshness check starts verifying the staged runtime once source dist exists.
// Stage this new build without restaging an existing source dist on every test run.
if (builtLspDaemon) await stageLspDaemonRuntime()

// senpi-task reads the @earendil-works/pi-tui and @code-yeongyu/senpi namespaces lazily
// (render helpers and child-session values) so the built task/member blobs do not statically bind
// those barrels; tests call those helpers synchronously, so warm both boundaries once per test
// process here. Production warms them at the explicit async entry points (task component
// registration, runner start/resume, tool execute).
const { loadPiTui } = await import("./packages/senpi-task/src/lazy/pi-tui")
const { loadSenpiBarrel } = await import("./packages/senpi-task/src/lazy/senpi-barrel")
await Promise.all([loadPiTui(), loadSenpiBarrel()])
// The thread refusal templates load from the thread client sidecar before each call in production (#15812).
await import("./packages/omo-senpi/test-support/refusal-texts.preload")

// This raises the floor for the FIRST test file of a sequential run only: Bun (1.4.0/1.4.1) resets
// the default to its built-in 5000ms for every later file, and only the CLI flag reaches all of them
// (bunfig [test] timeout and a beforeEach re-assert were both measured not to). CI therefore passes
// --timeout explicitly: the Windows wrapper injects 30000 for every job it launches, and the POSIX
// multi-file invocations in ci.yml carry 20000. Keep those three numbers in step. Local single-file
// runs get this value; a file that needs more still sets its own budget.
setDefaultTimeout(process.platform === "win32" ? 30_000 : 20_000)

delete process.env.OPENCODE_SERVER_PASSWORD
// An agent-launched shell exports senpi's OSC 7577 resume token. The compiled entry's first import is senpi's resume
// startup, which re-execs the running image in the same pid when it sees the token: in a test process that replaces the
// `bun test` runner mid-run, and every later file then fails to load ('Cannot use describe outside of the test runner'),
// so a whole run silently stops after the first file that imports compile-entry.ts.
delete process.env.OSC7577_TOKEN
// A compiled omo exports the installed launcher's path to the engine it runs (#15673). Under it, the thread tools ask that
// launcher for the installed engine (#15901) and tag rows of an older engine, so a run inside an omo session would differ
// from CI. Tests inject the installed version they need.
delete process.env.OMO_INSTALLED_LAUNCHER
// A runner may export git config or repository redirection: a hermetic gate's GIT_CONFIG_COUNT pair sets
// core.hooksPath=/dev/null, so every git a test started skipped the hooks its own fixture installed (#12354).
// Tests own their git config (GIT_CONFIG_GLOBAL above), so the names memory git drops are dropped for the run,
// and so is all injected config: memory git keeps the pairs that leave hooks alone, but a test run stays hermetic.
const INJECTED_GIT_CONFIG = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/
const testGitEnvironment = memoryGitEnvironment(process.env)
for (const name of Object.keys(process.env)) {
  if (!Object.hasOwn(testGitEnvironment, name) || INJECTED_GIT_CONFIG.test(name.toUpperCase())) delete process.env[name]
}
// The filter above drops the test-run mark installHermeticHome set; a process this test starts needs it, or the keychain
// helper guard would not hold there (account-core keychain-helper/test-preload.ts TEST_RUN_MARK).
process.env.OMO_TEST_RUN = "1"

let isGlobalMockCleanup = false
const { restoreModuleMocks } = installModuleMockLifecycle(mock, {
  shouldPreserveActiveMocksOnRestore: () => isGlobalMockCleanup,
  restoreKeepsModuleMocks: true,
  registerGlobalRestore: true,
})
let environmentSnapshot: NodeJS.ProcessEnv = { ...process.env }
let workingDirectorySnapshot = process.cwd()
const fetchSnapshot = globalThis.fetch
const dateNowSnapshot = Date.now
const setTimeoutSnapshot = globalThis.setTimeout
const clearTimeoutSnapshot = globalThis.clearTimeout
const setIntervalSnapshot = globalThis.setInterval
const clearIntervalSnapshot = globalThis.clearInterval

function cleanupOmoCacheDir(cacheDir: string): void {
  rmSync(cacheDir, { recursive: true, force: true })
}

function cleanupRulesInjectorStorage(): void {
  rmSync(RULES_INJECTOR_STORAGE, { recursive: true, force: true })
}

beforeEach(() => {
  resetTestDeadline()
  environmentSnapshot = { ...process.env }
  workingDirectorySnapshot = process.cwd()
  process.env.OMO_DISABLE_POSTHOG = "true"
  cleanupOmoCacheDir(getOmoOpenCodeCacheDir())
  cleanupRulesInjectorStorage()
  resetClaudeSessionState()
  resetTaskToastManager()
  resetModelFallbackState()
  resetConnectedProvidersCache()
  releaseAllPromptAsyncReservationsForTesting()
  resetLiveServerRouteForTesting()
})

afterEach(() => {
  const currentCacheDir = getOmoOpenCodeCacheDir()

  for (const key of Object.keys(process.env)) {
    if (!(key in environmentSnapshot)) {
      delete process.env[key]
    }
  }

  for (const [key, value] of Object.entries(environmentSnapshot)) {
    if (value === undefined) {
      delete process.env[key]
      continue
    }

    process.env[key] = value
  }

  if (process.cwd() !== workingDirectorySnapshot) {
    process.chdir(workingDirectorySnapshot)
  }
  globalThis.fetch = fetchSnapshot
  Date.now = dateNowSnapshot
  globalThis.setTimeout = setTimeoutSnapshot
  globalThis.clearTimeout = clearTimeoutSnapshot
  globalThis.setInterval = setIntervalSnapshot
  globalThis.clearInterval = clearIntervalSnapshot

  cleanupOmoCacheDir(currentCacheDir)
  cleanupOmoCacheDir(getOmoOpenCodeCacheDir())
  cleanupRulesInjectorStorage()
  resetTaskToastManager()
  resetConnectedProvidersCache()
  releaseAllPromptAsyncReservationsForTesting()
  resetLiveServerRouteForTesting()
  isGlobalMockCleanup = true
  try {
    mock.restore()
    restoreModuleMocks()
  } finally {
    isGlobalMockCleanup = false
  }
})

installEnvironmentIntegrityCheck()
installPostHogTestGuard()
