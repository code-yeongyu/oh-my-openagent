import type { GateRoute } from "./consent-gate-routes.test-support"
import type { WriterSite } from "./consent-gate-sites.test-support"

// Every writer site in the telemetry component, reviewed against the one consent gate,
// `isOmoNativeTelemetryEnabled` (#10226 H1). An entry is one call site: its file, enclosing
// function chain, the guards it runs under, and its call text. consent-gate.audit.test.ts fails
// when a site appears that no entry names, when an entry matches no site, or when a reason is empty.

export type ReviewedWriter = WriterSite & {
  readonly reason: string
  readonly count?: number
  readonly route?: GateRoute
}

const LEGACY_DAILY_ACTIVE = "legacy daily-active; its only registered caller is omo-native-session after the gate"
const SESSION_START_PATH = "called only from the session_started path, after the gate"
const FAN_IN =
  "capture fan-in: reaches a transport only through the session client the gate created; opted-out hashes are dropped"
const THROUGH_FAN_IN = "hands the event to the component fan-in, which forwards only through the gated session client"
const NOTICE_MARKER = "claimNotice runs only after isOmoNativeTelemetryEnabled returned true"
const CONSENT_MARKER =
  "persists the first-run consent answer itself; it deliberately runs without the telemetry gate, which reads its output (#14920 wave B)"
const GATE: GateRoute = { kind: "gate" }
const VIA_FAN_IN: GateRoute = { kind: "fan-in" }
const VIA_SESSION_CLIENT: GateRoute = { kind: "session-client" }
const GATE_OWNER = "the gate's owner: every writer runs after the isOmoNativeTelemetryEnabled early return"
const CRASH_CLAIMS = "crash claims run from the gated session_started path"
const IDENTITY_FILES = "salt and install id are created only by a gated hash or attribution call"
const SUMMARY_STORE =
  "window, pending and owner files are written only by the session-summary recorder, which exists only when consent held at registration and re-reads it before every write"
const LEGACY_ROLLUPS =
  "removes the pre-#10225 rollups store, which nothing reads or sends; it deletes files and links only (never following one) and adds no data"
const SUMMARY_REMOVAL =
  "deletes or rename-claims a summary file inside the state dir; it adds no data, and the opted-out purge relies on it"
const SUMMARY_RECOVERY =
  "recovery re-creates a window only for a record whose consent mark is on and whose scope still consents (isRecordSendable)"
const OWNER_LIVENESS =
  "owner liveness: links back an owner entry it moved aside only when that entry changed meanwhile; it re-creates existing data, never new data"
const OPTOUT_PURGE_KEEP =
  "opted-out purge: links a claimed record back to its own name only when that record may still be sent (kept), never over a newer file; it re-creates existing data, never new data"
const SUMMARY_SEND =
  "sends a pending session_summary only while the component's consent gate holds, the same per-event read the fan-in makes"
const INGEST_CACHE =
  "the lazy sidecar calls registration only after env opt-outs and the shared consent gate pass; writeCache persists only a registration result, with a fresh consent read after the response; temporary cleanup adds no data"

export const REVIEWED_WRITERS: readonly ReviewedWriter[] = [
  {
    file: "ingest-key.ts",
    fn: "writeCache",
    guard: "",
    call: "mkdirSync(dirname(path))",
    reason: INGEST_CACHE,
  },
  {
    file: "ingest-key.ts",
    fn: "writeCache",
    guard: "",
    call: "writeFileSync(temporary)",
    reason: INGEST_CACHE,
  },
  {
    file: "ingest-key.ts",
    fn: "writeCache",
    guard: "",
    call: "renameSync(temporary)",
    reason: INGEST_CACHE,
  },
  {
    file: "ingest-key.ts",
    fn: "writeCache",
    guard: "",
    call: "rmSync(temporary)",
    reason: INGEST_CACHE,
  },
  {
    file: "ingest-key.ts",
    fn: "register",
    guard: "unless(!input.consent())",
    call: "fetch(`${endpoint}/v1/register`)",
    reason: INGEST_CACHE,
  },
  {
    file: "ingest-key.ts",
    fn: "invalidateInstallIngestKey",
    guard: "if(readCache(path).key === key)",
    call: "rmSync(path)",
    reason: "a collector 401 deletes only the rejected cache entry; deletion adds no telemetry data",
  },
  {
    file: "otlp-runtime.ts",
    fn: "createSenpiOtlpTransport",
    guard:
      'unless(!isOtlpEvent(message.event) || !allowed()) unless(explicitKey === "") unless(!explicitKey && !INSTALL_HASH.test(message.distinctId))',
    call: 'createOtlpTelemetryTransport({ productEnvPrefix: "OMO_SENPI", ingestKey: explicitKey || i)',
    reason:
      "the core constructor checks every environment opt-out and this same consent callback before loading a sender or creating spool files; the install key provider re-reads consent before every registration",
  },
  {
    file: "otlp-runtime.ts",
    fn: "createSenpiOtlpTransport>=>>fetch",
    guard: "unless(rejected)",
    call: "fetch(url)",
    reason:
      "the core sender checks the same consent before every attempt; an automatic install-key 401 invalidates the key and shuts down only OTLP, while the guard blocks in-flight resends",
  },
  {
    file: "otlp-leg.ts",
    fn: "createBufferedCollectorTransport>forward",
    guard: "unless(!allowed())",
    route: VIA_SESSION_CLIENT,
    call: "target?.capture(message)",
    reason: "the optional OTLP branch re-reads the same consent before forwarding buffered or live events",
  },
  {
    file: "otlp-leg.ts",
    fn: "withOtlpTransport>capture",
    guard: "",
    route: VIA_SESSION_CLIENT,
    call: "collector.capture(message)",
    reason:
      "hands an admitted client capture to the buffered collector leg, whose forward re-reads the same consent before sending",
  },
  {
    file: "otlp-leg.ts",
    fn: "withOtlpTransport>capture",
    guard: "",
    route: VIA_SESSION_CLIENT,
    call: "posthog.capture(message)",
    reason:
      "preserves the existing PostHog path for admitted client captures; its fetch uses the same send-time consent",
  },
  {
    file: "otlp-leg.ts",
    fn: "withOtlpTransport>captureImmediate",
    guard: "if(input.consent?.() !== false)",
    route: VIA_SESSION_CLIENT,
    call: "posthog.capture(message)",
    reason:
      "the PostHog copy of an admitted session_summary whose acknowledgment the collector leg owns; its fetch uses the same send-time consent",
  },
  {
    file: "otlp-runtime.ts",
    fn: "createSenpiOtlpTransport>capture",
    guard: "if(!rejected && isOtlpEvent(value.event))",
    route: VIA_SESSION_CLIENT,
    call: "started.capture(value)",
    reason:
      "forwards only pinned product events to the core transport, which checks the shared consent on every append and send",
  },
  {
    file: "lazy-posthog.ts",
    fn: "createLazyPostHogTransportFactory>=>>forward",
    guard: "",
    route: VIA_SESSION_CLIENT,
    call: "target.capture(message)",
    reason:
      "forwards only the captures admitted by the existing gated clients; the unchanged SDK fetch gate also checks delayed sends",
  },
  {
    file: "lazy-posthog.ts",
    fn: "createLazyPostHogTransportFactory>=>>load>=>",
    guard: "unless(module === undefined)",
    call: "module.createDefaultPostHogTransport(apiKey)",
    reason:
      "constructed only on the first admitted capture or a flush of its queue; receives the same consent-gated fetch and SDK options",
  },
  {
    file: "index.ts",
    fn: "recordSenpiDailyActive",
    guard: "",
    route: { kind: "callers", fn: "recordSenpiDailyActive" },
    call: "recordDailyActive(input)",
    reason: LEGACY_DAILY_ACTIVE,
  },
  {
    file: "index.ts",
    fn: "createSenpiTelemetryComponent>register>on(=>)",
    guard: "",
    route: { kind: "unregistered", exports: ["createSenpiTelemetryComponent", "omoSenpiTelemetryComponent"] },
    call: "recordSenpiDailyActive(options)",
    reason: LEGACY_DAILY_ACTIVE,
  },
  {
    file: "omo-native-session.ts",
    fn: "captureCategoryConfig",
    guard: "unless(registry === undefined || input.omoConfig === undefined)",
    route: VIA_SESSION_CLIENT,
    call: "ref input.client.captureEvent",
    reason: SESSION_START_PATH,
  },
  {
    file: "omo-native-category-config.ts",
    fn: "createCategoryConfigCapture>observe",
    guard: "unless(form === canonical)",
    route: VIA_SESSION_CLIENT,
    call: 'options.captureEvent("category_config")',
    reason: SESSION_START_PATH,
  },
  {
    file: "omo-native-component.ts",
    fn: "createOmoNativeTelemetryComponent>captureEvent",
    guard:
      "unless(state.isConsented?.() !== true) unless(properties.$session_id === OPTED_OUT_SESSION_HASH) if(isOmoNativeEventName(name))",
    route: GATE,
    call: "state.capture(name)",
    reason: FAN_IN,
  },
  {
    file: "omo-native-component.ts",
    fn: "createOmoNativeTelemetryComponent>register>captureEvent>run(=>)",
    guard: "",
    route: VIA_FAN_IN,
    call: "client.captureEvent(name)",
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-component.ts",
    fn: "installCaptureFacade",
    guard: "",
    call: "createEventTelemetryClient({ diagnostics: options.diagnostics, distinctId: template.dis)",
    reason: FAN_IN,
  },
  {
    file: "omo-native-component.ts",
    fn: "installCaptureFacade",
    guard: "",
    route: { kind: "callers", fn: "capture" },
    call: "ref privacyClient.captureEvent",
    reason: "installs the facade as state.capture, the sink only the gated fan-in and the gated summary send call",
  },
  {
    file: "omo-native-component.ts",
    fn: "createOmoNativeTelemetryComponent>register",
    guard: "unless(isTelemetryHostWarmup(pi))",
    route: VIA_FAN_IN,
    call: "ref sessionClient.captureEvent",
    count: 5,
    reason:
      "hands the session client, which forwards only through the gated fan-in, to a summary or observer registration",
  },
  {
    file: "omo-native-component.ts",
    fn: "createOmoNativeTelemetryComponent>register",
    guard: "unless(isTelemetryHostWarmup(pi))",
    route: VIA_FAN_IN,
    call: "ref client.captureEvent",
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-component.ts",
    fn: "forwardValidatedCapture",
    guard:
      'unless(message.event === "session_summary" && message.uuid !== undefined && transport.captureImmediate !== undefined)',
    route: VIA_SESSION_CLIENT,
    call: "transport.capture(message)",
    reason: FAN_IN,
  },
  {
    file: "omo-native-computer-use.ts",
    fn: "registerOmoNativeComputerUseTelemetry>subscribe(=>)",
    guard: "",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("computer_use_activation")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-computer-use.ts",
    fn: "registerOmoNativeComputerUseTelemetry>subscribe(=>)",
    guard: "",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("computer_use_permission_denied")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-computer-use.ts",
    fn: "registerOmoNativeComputerUseTelemetry>subscribe(=>)",
    guard: "",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("computer_use_engine_error")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-handoff-hint.ts",
    fn: "registerOmoNativeHandoffHintTelemetry>on(=>)",
    guard: "unless(event === undefined)",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("handoff_hint")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-delegation.ts",
    fn: "createOmoNativeDelegationCapture>subscribe(=>)",
    guard: "",
    route: VIA_FAN_IN,
    call: "capture(options)",
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-delegation.ts",
    fn: "capture",
    guard: "unless(emitted.has(key))",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("delegation_completed")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-kibitzer-summary.ts",
    fn: "registerOmoNativeKibitzerSummary>on(=>)",
    guard: "unless(sessionId === undefined) unless(snapshot === undefined) unless(properties === undefined)",
    route: VIA_FAN_IN,
    call: 'options.captureEvent("kibitzer_summary")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-consent.ts",
    fn: "recordOmoNativeConsent",
    guard: "",
    call: "mkdirSync(stateDir)",
    reason: CONSENT_MARKER,
  },
  {
    file: "omo-native-consent.ts",
    fn: "recordOmoNativeConsent",
    guard: "",
    call: "writeFileSync(join(stateDir, CONSENT_MARKER_FILE_NAME))",
    reason: CONSENT_MARKER,
  },
  {
    file: "omo-native-parallel-summary.ts",
    fn: "registerOmoNativeParallelSummary>on(=>)",
    guard: "unless(sessionId === undefined) unless(snapshot === undefined) unless(properties === undefined)",
    route: VIA_FAN_IN,
    call: 'captureEvent("parallelism_summary")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-prompt.ts",
    fn: "createOmoNativePromptComponent>register>emit",
    guard: "unless(prompt === undefined || completed.has(inputId))",
    route: VIA_FAN_IN,
    call: 'options.client.captureEvent("prompt_submitted")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-session.ts",
    fn: "createOmoNativeSessionComponent>register>captureSessionStart",
    guard: "unless(sessionClosed) unless(!isOmoNativeTelemetryEnabled(options, eventCtx, env))",
    call: "createEventTelemetryClient({ diagnostics: options.diagnostics, distinctId: attribution.)",
    reason: GATE_OWNER,
  },
  {
    file: "omo-native-session.ts",
    fn: "createOmoNativeSessionComponent>register>captureSessionStart",
    guard: "unless(sessionClosed) unless(!isOmoNativeTelemetryEnabled(options, eventCtx, env)) unless(!client.enabled)",
    call: "getDailyActiveCaptureState({ diagnostics: options.diagnostics, now: options.now, stateD)",
    reason: GATE_OWNER,
  },
  {
    file: "omo-native-session.ts",
    fn: "createOmoNativeSessionComponent>register>captureSessionStart",
    guard:
      "unless(sessionClosed) unless(!isOmoNativeTelemetryEnabled(options, eventCtx, env)) unless(!client.enabled) if(activity.captureDaily)",
    route: GATE,
    call: 'client.captureEvent("daily_active")',
    reason: GATE_OWNER,
  },
  {
    file: "omo-native-session.ts",
    fn: "createOmoNativeSessionComponent>register>captureSessionStart",
    guard: "unless(sessionClosed) unless(!isOmoNativeTelemetryEnabled(options, eventCtx, env)) unless(!client.enabled)",
    route: GATE,
    call: 'client.captureEvent("session_started")',
    reason: GATE_OWNER,
  },
  {
    file: "omo-native-session.ts",
    fn: "createOmoNativeSessionComponent>register>captureSessionStart",
    guard: "unless(sessionClosed) unless(!isOmoNativeTelemetryEnabled(options, eventCtx, env)) unless(!client.enabled)",
    route: GATE,
    call: "recordSenpiDailyActive({ env, now: options.now, osProvider, stateDir: getSenpiTelem)",
    reason: GATE_OWNER,
  },
  {
    file: "omo-native-tools.ts",
    fn: "registerOmoNativeToolTelemetry>on(=>)",
    guard:
      'unless(event === undefined) unless(sessionId === undefined) if(matchesToolName(event.toolName, "read") && !event.isError) if(skillName !== undefined)',
    route: VIA_FAN_IN,
    call: 'options.captureEvent("skill_loaded")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-tools.ts",
    fn: "registerOmoNativeToolTelemetry>on(=>)",
    guard:
      'unless(event === undefined) unless(sessionId === undefined) unless(matchesToolName(event.toolName, "read") && !event.isError) if(matchesToolName(event.toolName, "task") && !event.isError)',
    route: VIA_FAN_IN,
    call: 'options.captureEvent("delegation_started")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-tools.ts",
    fn: "registerOmoNativeToolTelemetry>on(=>)",
    guard:
      'unless(event === undefined) unless(sessionId === undefined) unless(matchesToolName(event.toolName, "read") && !event.isError) unless(matchesToolName(event.toolName, "task") && !event.isError) unless(feature === undefined) unless(used.has(feature))',
    route: VIA_FAN_IN,
    call: 'options.captureEvent("feature_used")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "omo-native-turns.ts",
    fn: "createOmoNativeTurnHandler>=>",
    guard:
      'unless(event.message.role !== "assistant") if(options.summary.isRawTurnSampled(options.sessionId) && options.isConsented())',
    route: GATE,
    call: 'options.client.captureEvent("turn_completed")',
    reason: THROUGH_FAN_IN,
  },
  {
    file: "process-crash-records.ts",
    fn: "claimUnreportedCrashRecords",
    guard: "",
    call: "mkdirSync(claimDir)",
    reason: CRASH_CLAIMS,
  },
  {
    file: "process-crash-records.ts",
    fn: "claim",
    guard: "",
    call: "openSync(path)",
    reason: CRASH_CLAIMS,
  },
  {
    file: "process-crash-records.ts",
    fn: "pruneStaleClaims",
    guard: "if(now - statSync(path).mtimeMs > STALE_CLAIM_MS)",
    call: "rmSync(path)",
    reason: CRASH_CLAIMS,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateSalt",
    guard: "unless(persisted !== undefined)",
    call: "mkdirSync(getOmoNativeStateDir())",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateSalt",
    guard: "unless(persisted !== undefined)",
    call: "writeFileSync(path)",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateSalt",
    guard: "unless(persisted !== undefined) unless(concurrentlyCreated !== undefined)",
    call: "writeFileSync(path)",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateInstallId",
    guard: "unless(persisted !== undefined)",
    call: "mkdirSync(dirname(path))",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateInstallId",
    guard: "unless(persisted !== undefined)",
    call: "writeFileSync(path)",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "readOrCreateInstallId",
    guard: "unless(persisted !== undefined) unless(concurrentlyCreated !== undefined)",
    call: "writeFileSync(path)",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "resolveUserInstallId",
    guard: "unless(legacy === canonical) unless(shared !== undefined) unless(adopted === undefined)",
    call: "mkdirSync(dirname(canonical))",
    reason: IDENTITY_FILES,
  },
  {
    file: "product-identity.ts",
    fn: "resolveUserInstallId",
    guard: "unless(legacy === canonical) unless(shared !== undefined) unless(adopted === undefined)",
    call: "writeFileSync(canonical)",
    reason: IDENTITY_FILES,
  },
  {
    file: "session-summary-delivery.ts",
    fn: "publishThroughState",
    guard: "unless(capture === undefined || state.isConsented?.() !== true)",
    route: GATE,
    call: 'capture("session_summary")',
    reason: SUMMARY_SEND,
  },
  {
    file: "session-summary-files.ts",
    fn: "writeJsonAtomic",
    guard: "",
    call: "mkdirSync(dirname(path))",
    reason: SUMMARY_STORE,
  },
  {
    file: "session-summary-files.ts",
    fn: "writeJsonAtomic",
    guard: "",
    call: "writeFileSync(temp)",
    reason: SUMMARY_STORE,
  },
  {
    file: "session-summary-files.ts",
    fn: "writeJsonAtomic",
    guard: "",
    call: "renameSync(temp)",
    reason: SUMMARY_STORE,
  },
  {
    file: "session-summary-files.ts",
    fn: "removeFile",
    guard: "",
    call: "rmSync(path)",
    reason: SUMMARY_REMOVAL,
  },
  { file: "session-summary-purge.ts", fn: "remove", guard: "", call: "unlinkSync(path)", reason: SUMMARY_REMOVAL },
  {
    file: "session-summary-legacy-rollups.ts",
    fn: "removeLegacyRollups",
    guard: 'unless(start === undefined) if(start.kind === "link")',
    call: "unlink(dir)",
    reason: LEGACY_ROLLUPS,
  },
  {
    file: "session-summary-legacy-rollups.ts",
    fn: "removeLegacyRollups",
    guard:
      'unless(start === undefined) unless(start.kind === "link") unless(start.kind !== "directory") unless(!isSameDirectory(identity(dir), start))',
    call: "unlink(join(dir, entry.name))",
    reason: LEGACY_ROLLUPS,
  },
  {
    file: "session-summary-legacy-rollups.ts",
    fn: "unlink",
    guard: "",
    call: "unlinkSync(path)",
    reason: LEGACY_ROLLUPS,
  },
  {
    file: "session-summary-files.ts",
    fn: "renameIfPresent",
    guard: "",
    call: "renameSync(from)",
    reason: SUMMARY_REMOVAL,
  },
  {
    file: "session-summary-liveness.ts",
    fn: "removeIfUnchanged",
    guard: "unless(!renameIfPresent(path, aside)) if(readText(aside) !== judged)",
    call: "linkSync(aside)",
    reason: OWNER_LIVENESS,
  },
  {
    file: "session-summary-recovery-storage.ts",
    fn: "withRecoveryOps>createWindow",
    guard: "",
    call: "mkdirSync(dir)",
    reason: SUMMARY_RECOVERY,
  },
  {
    file: "session-summary-recovery-storage.ts",
    fn: "withRecoveryOps>createWindow",
    guard: "",
    call: "writeFileSync(temp)",
    reason: SUMMARY_RECOVERY,
  },
  {
    file: "session-summary-recovery-storage.ts",
    fn: "withRecoveryOps>createWindow",
    guard: "",
    call: "linkSync(temp)",
    reason: SUMMARY_RECOVERY,
  },
  {
    file: "session-summary-recovery-storage.ts",
    fn: "withRecoveryOps>createWindow",
    guard: "",
    call: "unlinkSync(temp)",
    reason: SUMMARY_REMOVAL,
  },
  {
    file: "session-summary-optout-purge.ts",
    fn: "settleClaim",
    guard: "if(keep)",
    call: "linkSync(claimPath)",
    reason: OPTOUT_PURGE_KEEP,
  },
]
