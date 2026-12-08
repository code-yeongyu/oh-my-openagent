import { ACCOUNT_CORE } from "./remote-import-guard-account-rules"
import type { AdapterRules } from "./remote-import-guard-adapter"
import type { GuardRules } from "./remote-import-guard-check"
import adapterOffenders from "./remote-import-guard-adapter-offenders.json"

// Design "one remote module" v6, sections 1 and 12 (guard G1). L0 is the vendored relay-daemon local-API client, L1 the
// device service (device-service-core), L1m the vendored bunshin relay transport, L2 `omo-senpi/src/components/remote`.
const DEVICE_SERVICE_CORE = "packages/device-service-core/src/"
const LOCAL_API = "packages/device-service-core/src/local-api/"
const BUNSHIN_TS_RELAY = "packages/omo-senpi/vendor/bunshin-ts-relay/"
const REMOTE = "packages/omo-senpi/src/components/remote/"

// The surfaces of #13414 (thread tools, the omo remote CLI, the TUI's /remote under components/remote/tui) are thin callers
// of the one remote module: S3 lets them reach the remote layer only through its index, type-only imports included. A
// surface importing another surface file (the TUI's own files) is not reaching the layer. Scope: S3 sees direct static
// imports, require() and literal import() only; a route through another module, or bin/lib/thread.js loading built
// bundles by a non-literal import() (frozen by NON_LITERAL_IMPORT_OFFENDERS), is outside it.
// The `omo-ai/remote` SDK (#13413) shares the CLI files' remote- prefix. Its entry, remote-sdk.ts, is a caller like any
// surface (the barrel only). remote-sdk-api.ts is its published declaration surface: it names components/remote's leaf
// types directly, type-only, so the shipped declarations stay that small closure (#13782); S3 allows that and nothing else.
const REMOTE_SDK_DECLARATIONS = "packages/omo-native/remote-sdk-api.ts"
export const REMOTE_SDK_ENTRY: ReadonlySet<string> = new Set([
  "packages/omo-native/remote-sdk.ts",
  REMOTE_SDK_DECLARATIONS,
])

const isRemoteSurface = (file: string): boolean =>
  file.startsWith("packages/omo-senpi/src/components/thread/") ||
  file.startsWith(`${REMOTE}tui/`) ||
  /^packages\/omo-native\/remote-[^/]+\.ts$/.test(file) ||
  file === "packages/omo-native/bin/lib/thread.js"

// Tests, test helpers and QA fakes are exempt from S1, S2 and S3 (v6 V6).
const isTestFile = (file: string): boolean =>
  file.endsWith(".test.ts") || file.split("/").some((segment) => segment === "test" || segment === "testing")

export const REMOTE_IMPORT_RULES: GuardRules = {
  testFile: isTestFile,
  s1: [
    // The QA fake device service speaks the local API on the service side.
    {
      target: LOCAL_API,
      allowedImporters: [DEVICE_SERVICE_CORE, "packages/omo-senpi/scripts/qa/bunshin-ts-fake-service.ts"],
    },
    { target: BUNSHIN_TS_RELAY, allowedImporters: [REMOTE] },
  ],
  s2Origins: [
    { names: ["connectDeviceService", "connectLocalApi", "openAttach"], modules: [DEVICE_SERVICE_CORE] },
    {
      names: ["createDeviceServiceSessions"],
      modules: [REMOTE],
    },
    { names: ["createRelayTransport"], modules: [BUNSHIN_TS_RELAY] },
  ],
  s2AllowedImporters: [
    DEVICE_SERVICE_CORE,
    REMOTE,
    // The three infrastructure callers of section 1: endpoint registration, sign-in hand-off, memory re-adopt/forget
    // (the memory device session's CLI session file, cli-session.ts, moved out of account-runtime.ts in omo#14374).
    "packages/device-service-core/src/registrant.ts",
    "packages/omo-native/device-service-handoff.ts",
    "packages/omo-senpi/src/components/memory/device-session/cli-session.ts",
  ],
  s3: {
    surface: isRemoteSurface,
    layers: [DEVICE_SERVICE_CORE, REMOTE, BUNSHIN_TS_RELAY],
    entries: [`${REMOTE}index.ts`, `${REMOTE}lazy.ts`, `${REMOTE}admin.ts`],
    declarations: { files: new Set([REMOTE_SDK_DECLARATIONS]), reaches: REMOTE },
  },
}

type Offender = { readonly uses: readonly string[]; readonly removedBy: string }

// Family A (#14943 design 7.5): the adapters of both editions' CLIs and the thread tools, and the layers an adapter may
// not reach. The SDK entries end the walk: the thread SDK, the omo SDK and the remote module's index.
const THREAD = "packages/omo-senpi/src/components/thread/"
const NATIVE = "packages/omo-native/"
const OPENCODE_CLI = "packages/omo-opencode/src/cli/"
const NATIVE_ADAPTER =
  /^packages\/omo-native\/(?:(?:remote|account|sync)-[^/]+\.ts|service-auth-command\.ts|launcher-commands\.ts|compile-entry\.ts|compile-args\.ts)$/
const LAUNCHER_ADAPTER =
  /^packages\/omo-native\/bin\/lib\/(?:launcher|thread|thread-args|daemon[a-z-]*|update-args|engine-commands|host-status|retired-command|setup-import|doctor)\.js$/
const OPENCODE_ADAPTER = new Set([
  `${OPENCODE_CLI}cli-program.ts`,
  `${OPENCODE_CLI}runtime-commands.ts`,
  `${OPENCODE_CLI}cleanup-command.ts`,
  `${OPENCODE_CLI}mcp-oauth/index.ts`,
  `${OPENCODE_CLI}service-auth/commands.ts`,
  `${OPENCODE_CLI}account-keys/commands.ts`,
])
const LOOP_ADAPTER = /^packages\/omo-codex\/plugin\/components\/ulw-loop\/src\/cli[a-z-]*\.ts$/
// The tool definitions; the `tools/*-ops.ts` bodies and helpers they reach are the threads core (design 3.1).
const TOOL_ADAPTER = /^packages\/omo-senpi\/src\/components\/thread\/tools(?:\.ts|\/extension-tools\.ts)$/

export const ADAPTER_RULES: AdapterRules = {
  adapter: (file) =>
    NATIVE_ADAPTER.test(file) ||
    LAUNCHER_ADAPTER.test(file) ||
    OPENCODE_ADAPTER.has(file) ||
    LOOP_ADAPTER.test(file) ||
    TOOL_ADAPTER.test(file),
  testFile: isTestFile,
  sdkEntries: [
    "packages/omo-native/sdk.ts",
    "packages/omo-native/bin/lib/omo-sdk.generated.js",
    "packages/omo-senpi/src/components/omo-sdk/session-entry.ts",
    `${THREAD}sdk.ts`,
    "packages/omo-senpi/src/components/omo-sdk/index.ts",
    `${REMOTE}index.ts`,
  ],
  forbidden: [
    `${THREAD}address/`,
    "packages/thread-address-core/",
    `${THREAD}gateway/`,
    `${THREAD}control/`,
    `${THREAD}remote/`,
    REMOTE,
    DEVICE_SERVICE_CORE,
    BUNSHIN_TS_RELAY,
    `${OPENCODE_CLI}service-auth/`,
    `${OPENCODE_CLI}account-keys/`,
    ACCOUNT_CORE,
    `${NATIVE}device-service-handoff.ts`,
  ],
  forbiddenBuiltins: ["net", "tls", "http", "https", "http2", "dgram", "ws"],
}

// Offender lists may only shrink: the guard fails on a new entry AND on an entry that no longer offends, so the PR that
// removes a use also removes its row.
export const S1_OFFENDERS: Readonly<Record<string, Offender>> = {}

export const S2_OFFENDERS: Readonly<Record<string, Offender>> = {}

// S3 starts at today's surfaces; U5 and U6 move them onto components/remote/index.ts and remove their rows.
export const S3_OFFENDERS: Readonly<Record<string, Offender>> = {
  // The device-service administration adapters stay on device-service-core until they call the omo SDK's deviceService.*
  // capabilities (routing them through remote/admin.ts would only hide the same dependency).
  "packages/omo-native/remote-bootstrap.ts": {
    uses: [DEVICE_SERVICE_CORE],
    removedBy: "omo#15032 (deviceService.* through the omo SDK, #14943)",
  },
  "packages/omo-native/remote-cold-wake.ts": {
    uses: [DEVICE_SERVICE_CORE],
    removedBy: "omo#15032 (deviceService.* through the omo SDK, #14943)",
  },
  "packages/omo-senpi/src/components/thread/consumer/device-service-port.ts": {
    uses: [DEVICE_SERVICE_CORE],
    removedBy: "omo#13414 U5 (thread tools onto the module)",
  },
  "packages/omo-senpi/src/components/thread/remote/ports.ts": {
    uses: [DEVICE_SERVICE_CORE],
    removedBy: "omo#13414 U5 (thread tools onto the module)",
  },
  "packages/omo-senpi/src/components/thread/remote/remote-watch.ts": {
    uses: [DEVICE_SERVICE_CORE],
    removedBy: "omo#13414 U5 (thread tools onto the module)",
  },
}

// Family A offenders (a JSON record so the gate and the test can read the merge base's copy): today's adapters reach these
// layers; the slice named moves each onto the SDK and removes its row, and the record may only shrink against the base.
export const ADAPTER_OFFENDERS: Readonly<Record<string, Offender>> = adapterOffenders

// Non-literal `import()` sites outside tests, frozen at their count per file (v6 section 12): any new one fails.
export const NON_LITERAL_IMPORT_OFFENDERS: Readonly<Record<string, number>> = {
  "packages/lsp-daemon/scripts/qa/cancellation-smoke.mjs": 6,
  "packages/lsp-daemon/scripts/qa/commit-barrier-smoke.mjs": 1,
  "packages/omo-codex/plugin/scripts/materialize-shared-upstreams.mjs": 2,
  "packages/omo-codex/scripts/install-generated-bundle.test.mjs": 1,
  "packages/omo-codex/scripts/install-local.mjs": 1,
  "packages/omo-native/bin/lib/category-coverage.js": 1,
  "packages/omo-native/bin/lib/computer-use-doctor.js": 1,
  "packages/omo-native/bin/lib/config-doctor.js": 1,
  "packages/omo-native/bin/lib/engine-boot.js": 2,
  "packages/omo-native/bin/lib/engine-models.js": 1,
  "packages/omo-native/bin/lib/host-status.js": 1,
  "packages/omo-native/bin/lib/launcher.js": 1,
  "packages/omo-native/bin/lib/model-chains.js": 1,
  // omo PR 4c-3 removes these three.
  "packages/omo-native/bin/lib/thread.js": 3,
  "packages/omo-native/compiled-diagnostic-runtime.ts": 1,
  // omo-ai/sdk loads the config core (#15737), the account calls (A1b), the in-process sign-in and the credential hand-over
  // (A1d) from the plugin/ it ships: one loader imports the import-map aliases #omo-sdk-config-runtime,
  // #omo-sdk-account-runtime, #omo-sdk-sign-in-runtime and #omo-sdk-custody-runtime from a fixed row table, runtime files
  // of the installed plugin kept external by the script bundle, so the type checker cannot resolve them as literals; the
  // loader takes a file only under the plugin build's own stamp.
  "packages/omo-native/sdk-config-runtime.ts": 1,
  "packages/omo-opencode/src/hooks/compaction-todo-preserver/hook.ts": 1,
  "packages/omo-opencode/src/tools/task/todo-sync.ts": 1,
  "packages/omo-senpi/plugin/scripts/build-extension-runtimes.test.mjs": 1,
  "packages/omo-senpi/plugin/scripts/build-extension.test.mjs": 1,
  "packages/omo-senpi/plugin/scripts/bundle-inputs.test.mjs": 1,
  "packages/omo-senpi/scripts/qa/agent-toolkit-catalog-qa.mjs": 1,
  "packages/omo-senpi/scripts/qa/fused-equivalence-e2e.mjs": 2,
  "packages/omo-senpi/scripts/qa/gateway-acceptance-trace.mjs": 1,
  "packages/omo-senpi/scripts/qa/lsp-e2e.mjs": 3,
  "packages/omo-senpi/scripts/qa/policy-continuation-e2e.mjs": 1,
  "packages/omo-senpi/scripts/qa/probe-cross-session.mjs": 2,
  "packages/omo-senpi/scripts/qa/task-14/version-capability.mjs": 3,
  "packages/omo-senpi/scripts/qa/task-host-e2e-gateway-cost.mjs": 1,
  "packages/omo-senpi/scripts/qa/task-host-e2e-mock-selftest.mjs": 1,
  "packages/omo-senpi/scripts/qa/task-rpc-e2e-scenarios.mjs": 3,
  "packages/omo-senpi/scripts/qa/task-rpc-e2e.mjs": 3,
  "packages/omo-senpi/scripts/qa/task-rpc-reconcile-batch.mjs": 1,
  "packages/omo-senpi/scripts/qa/task-terminal-provider-error-qa.mjs": 4,
  "packages/omo-senpi/scripts/qa/thread-tools/lib/gateway.mjs": 1,
  "packages/omo-senpi/scripts/qa/thread-tools/lib/harness.mjs": 7,
  "packages/omo-senpi/scripts/qa/todo-fanout-reminder-e2e.mjs": 1,
  "packages/omo-senpi/src/components/computer-use/permission-registry.test-fixture.ts": 1,
  "packages/omo-senpi/src/components/init-deep-advisor/component.ts": 1,
  "packages/omo-senpi/src/components/lsp/daemon-tool-client.ts": 1,
  "packages/omo-senpi/src/components/onboarding/scan-runtime-loader.ts": 1,
  "packages/omo-senpi/src/components/side-panel/index.ts": 1,
  "packages/omo-senpi/src/components/thread/gateway/extension-registrations.ts": 1,
  // The refusal and guidance templates load from the thread client sidecar each package ships (#15812), named by its
  // import-map alias like omo-ai/sdk's config runtime above, so no bundle or module graph walks the sidecar through it.
  "packages/omo-senpi/src/components/thread/refusal-texts.ts": 1,
  // A test fixture for the paged thread_read tests (#14053); it loads senpi's projector by a computed specifier.
  // A child-process test fixture for hand-browser-placement.test.ts; it imports the engine entry by path like permission-registry.test-fixture.ts.
  "packages/shared-skills/skills/browser/scripts/omowright.mjs": 1,
  "packages/shared-skills/skills/lsp-setup/scripts/verify-lsp.ts": 1,
  "packages/web/app/_components/localized-page-shell.tsx": 1,
  "packages/web/i18n/request.ts": 1,
}
