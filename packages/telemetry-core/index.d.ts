import type { PostHog, PostHogOptions } from "posthog-node";

export declare const DEFAULT_POSTHOG_HOST: "https://us.i.posthog.com";
export declare const DEFAULT_POSTHOG_API_KEY: "phc_CFJhj5HyvA62QPhvyaUCtaq23aUfznnijg5VaaGkNk74";
/** A product default with this exact value is intentionally unconfigured and must fail closed. */
export declare const UNCONFIGURED_POSTHOG_API_KEY: "phc_REPLACE_ME_OMO_NATIVE";

export type TelemetryCaptureProperties = Record<string, unknown>;
export type TelemetryCaptureMessage = {
  readonly distinctId: string;
  readonly event: string;
  readonly uuid?: string;
  readonly properties?: TelemetryCaptureProperties;
  readonly uuid?: string;
  readonly timestamp?: Date;
};

export type UuidV7Source = {
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
};

export type TelemetryDiagnosticEvent =
  | "telemetry_buffer_overflow"
  | "telemetry_activity_state_read_failed"
  | "telemetry_activity_state_write_failed"
  | "telemetry_capture_failed"
  | "telemetry_consent_failed"
  | "telemetry_cpu_info_unavailable"
  | "telemetry_drop_flush_failed"
  | "telemetry_event_property_dropped"
  | "telemetry_event_property_rejected"
  | "telemetry_event_rejected"
  | "telemetry_events_dropped_by_consent"
  | "telemetry_legacy_rollups_removed"
  | "telemetry_otlp_partial_success"
  | "telemetry_otlp_send_failed"
  | "telemetry_posthog_import_failed"
  | "telemetry_posthog_init_failed"
  | "telemetry_shutdown_failed"
  | "telemetry_spool_purge_failed"
  | "telemetry_spool_purge_refused"
  | "telemetry_spool_purge_skipped"
  | "telemetry_spool_sweep_failed"
  | "telemetry_spool_write_failed";

export type TelemetryDiagnosticErrorKind = "error" | "non_error";

/** Why the opt-out purge left a spool-named entry in place: it deletes only regular files of the current user. */
export type TelemetrySpoolEntryKind = "directory" | "symlink" | "foreign_owner" | "other";

export type TelemetryDiagnosticInput = {
  readonly event: TelemetryDiagnosticEvent;
  readonly source: string;
  readonly error?: unknown;
  readonly errorKind?: TelemetryDiagnosticErrorKind;
  /** `telemetry_spool_purge_skipped` only: what kind of spool-named entry the purge left in place. */
  readonly entryKind?: TelemetrySpoolEntryKind;
  /** `telemetry_spool_purge_failed` only: the errno code (never the path) of one spool file the opt-out purge could not delete. */
  readonly errorCode?: string;
  readonly count?: number;
};

export type TelemetryProductConfig = {
  readonly cacheDirName: string;
  /** The PostHog project key for a direct PostHog transport; a collector transport needs none. */
  readonly defaultApiKey?: string;
  readonly defaultHost?: string;
  readonly eventName: string;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly platform: string;
  readonly productEnvPrefix: string;
  readonly productName: string;
  readonly additionalProperties?: TelemetryCaptureProperties;
  readonly disableGeoip?: boolean;
  readonly transportOptions?: Partial<TelemetryTransportOptions>;
};

export type TelemetryOsProvider = {
  readonly arch: () => string;
  readonly cpus: () => readonly { readonly model: string }[];
  readonly hostname: () => string;
  readonly platform: () => NodeJS.Platform;
  readonly release: () => string;
  readonly totalmem: () => number;
  readonly type: () => string;
};

export type TelemetryEnv = Readonly<Record<string, string | undefined>>;

export type TelemetryTransportOptions = {
  readonly host: string;
  readonly disableGeoip: boolean;
  readonly enableExceptionAutocapture: boolean;
  readonly enableLocalEvaluation: boolean;
  readonly strictLocalEvaluation: boolean;
  readonly disableRemoteConfig: boolean;
  readonly flushAt: number;
  readonly flushInterval: number;
  readonly fetch?: TelemetryFetch;
};

export type TelemetryFetchOptions = {
  readonly method: "GET" | "POST" | "PUT" | "PATCH";
  readonly headers: { readonly [key: string]: string };
  readonly body?: string | Blob | Uint8Array;
  readonly signal?: AbortSignal;
};

export type TelemetryFetchResponse = {
  readonly status: number;
  readonly text: () => Promise<string>;
  readonly json: () => Promise<unknown>;
};

export type TelemetryFetch = (url: string, options: TelemetryFetchOptions) => Promise<TelemetryFetchResponse>;

export type ConsentGatedFetchInput = {
  readonly isSendAllowed: () => boolean;
  readonly onDropped?: (count: number) => void;
  readonly fetch?: TelemetryFetch;
};

export type TurnSpanStatus = "ok" | "error";
export type TurnSpanAttributes = Readonly<Record<string, string | number | boolean>>;
export type TurnSpanStart = {
  readonly attributes: TurnSpanAttributes;
  readonly parentTraceparent?: string;
};
export type TurnSpanHandle = {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
  readonly run: <T>(fn: () => T) => T;
  readonly setAttributes: (attributes: TurnSpanAttributes) => void;
  readonly end: (status: TurnSpanStatus) => void;
};
export type TurnTracing = {
  readonly startTurn: (start: TurnSpanStart) => TurnSpanHandle | undefined;
};

export type TelemetryTransport = {
  readonly capture: (message: TelemetryCaptureMessage) => void;
  /**
   * Sends one event now; resolves only on a 2xx answer and rejects otherwise (the default PostHog transport
   * rejects with `TelemetryDeliveryError`, whose `permanent` flag says a retry can never succeed).
   */
  readonly captureImmediate?: (message: TelemetryCaptureMessage) => Promise<void>;
  readonly flush?: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
  readonly traces?: TurnTracing;
};

export type TelemetryTransportFactory = (
  apiKey: string,
  options: TelemetryTransportOptions,
) => TelemetryTransport;

export type TelemetryIdSchemeProperty = "device" | "install";
export type TelemetryTrackActiveInput = {
  readonly dayUTC: string;
  readonly distinctId: string;
  readonly reason: string;
  readonly installHash?: string;
  readonly idScheme?: TelemetryIdSchemeProperty;
};

export type TelemetryClient = {
  readonly enabled: boolean;
  readonly trackActive: (input: TelemetryTrackActiveInput) => void;
  readonly flush: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
};

export type EventPropertyAllowlist = Readonly<Record<string, readonly string[]>>;
export type EventTelemetryProperties = Readonly<Record<string, unknown>>;
/** `uuid` makes a re-sent event idempotent: PostHog keeps one row per uuid; `timestamp` is the event's own time. */
export type EventTelemetryCaptureOptions = { readonly uuid?: string; readonly timestamp?: Date };
export type EventTelemetrySetTimeout = (callback: () => void, delay: number) => unknown;

export type CreateEventTelemetryClientInput = {
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void;
  readonly distinctId: string;
  readonly env?: TelemetryEnv;
  readonly onCapture?: (payload: TelemetryCaptureMessage) => void;
  readonly product: TelemetryProductConfig;
  readonly propertyAllowlist: EventPropertyAllowlist;
  readonly schemaVersion: number;
  readonly setTimeoutFn?: EventTelemetrySetTimeout;
  readonly source: string;
  readonly transportFactory?: TelemetryTransportFactory;
};

export type EventTelemetryClient = {
  readonly enabled: boolean;
  readonly captureEvent: (
    name: string,
    properties: EventTelemetryProperties,
    options?: EventTelemetryCaptureOptions,
  ) => void;
  readonly flush: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
};

export type PostHogActivityState = {
  readonly lastActiveDayUTC?: string;
};

export type PostHogActivityCaptureState = {
  readonly dayUTC: string;
  readonly captureDaily: boolean;
};

export type DailyActiveCaptureStateInput = {
  readonly stateDir: string;
  readonly now?: Date;
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void;
};

export type ResolveTelemetryStateDirOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly osProvider?: {
    readonly homedir: () => string;
    readonly tmpdir: () => string;
  };
};

export type WriteTelemetryDiagnosticOptions = {
  readonly diagnosticsDir: string;
  readonly now?: Date;
};

export type RecordDailyActiveInput = {
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void;
  readonly env?: TelemetryEnv;
  readonly now?: Date;
  readonly osProvider?: TelemetryOsProvider;
  readonly product: TelemetryProductConfig;
  readonly reason: string;
  readonly source: string;
  readonly stateDir: string;
  readonly transportFactory?: TelemetryTransportFactory;
};

export type TelemetryClientEnabledInput = {
  readonly env?: TelemetryEnv;
  readonly product: Pick<TelemetryProductConfig, "defaultApiKey" | "productEnvPrefix">;
};

export declare function createEventTelemetryClient(
  input: CreateEventTelemetryClientInput,
): EventTelemetryClient;
/** A send the server did not accept. `permanent` means a retry of the same event can never succeed. */
export declare class TelemetryDeliveryError extends Error {
  readonly permanent: boolean;
  readonly status: number | undefined;
  constructor(status: number | undefined, cause?: unknown);
  /** A permanent `TelemetryDeliveryError` from any bundle's copy of the class (checked by name and flag). */
  static isPermanent(error: unknown): boolean;
}
/** One-at-a-time immediate sender; resolves on a 2xx answer, otherwise rejects with `TelemetryDeliveryError`. */
export declare function createImmediateSender(
  apiKey: string,
  options: PostHogOptions,
  PostHogClient: typeof PostHog,
): {
  readonly send: (message: TelemetryCaptureMessage) => Promise<void>;
  readonly shutdown: () => Promise<void>;
};
/** The transport options plus posthog-node's own knobs (fetch, retries, timeouts), passed through as given. */
export type PostHogTransportOptions = TelemetryTransportOptions & PostHogOptions;
export declare function createDefaultPostHogTransport(
  apiKey: string,
  options: PostHogTransportOptions,
): TelemetryTransport;
export declare function isTelemetryClientEnabled(input: TelemetryClientEnabledInput): boolean;
export declare function createConsentGatedFetch(input: ConsentGatedFetchInput): TelemetryFetch;
export declare function createTelemetryClient(input: {
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void;
  readonly env?: TelemetryEnv;
  readonly osProvider?: TelemetryOsProvider;
  readonly product: TelemetryProductConfig;
  readonly source: string;
  readonly transportFactory?: TelemetryTransportFactory;
}): TelemetryClient;
export declare function shouldDisableTelemetry(input: {
  readonly env?: TelemetryEnv;
  readonly globalEnvPrefix?: string;
  readonly productEnvPrefix: string;
}): boolean;
export declare function getTelemetryApiKey(env?: TelemetryEnv, defaultApiKey?: string): string;
export declare function isConfiguredTelemetryApiKey(apiKey: string): boolean;
export declare function createUuidV7Generator(source?: UuidV7Source): () => string;
export declare function createEventId(): string;
export declare function hasTelemetryApiKey(env?: TelemetryEnv, defaultApiKey?: string): boolean;
export declare function getTelemetryHost(env?: TelemetryEnv, defaultHost?: string): string;
export declare function getDefaultTelemetryOsProvider(): TelemetryOsProvider;
export declare const TELEMETRY_INSTALL_ID_FILE_NAME: "install-id";
export declare function getTelemetryInstallDistinctId(stateDir: string): string;
export type TelemetryDeviceIdDeps = {
  readonly env?: TelemetryEnv;
  readonly platform?: NodeJS.Platform;
  readonly readFile?: (path: string) => string;
  readonly runCommand?: (command: string, args: readonly string[]) => string;
};
export declare function hashDeviceId(rawId: string): string;
export type TelemetryIdScheme = "device" | "install";
export type TelemetryIdentity = {
  readonly distinctId: string;
  readonly installHash: string;
  readonly idScheme: TelemetryIdScheme;
};
export type TelemetryIdentityInput = {
  readonly env?: TelemetryEnv;
  readonly deviceId?: Omit<TelemetryDeviceIdDeps, "env">;
};
export declare function getTelemetryIdentity(stateDir: string, input?: TelemetryIdentityInput): TelemetryIdentity;
export declare function resolveTelemetryStateDir(
  product: Pick<TelemetryProductConfig, "cacheDirName">,
  options?: ResolveTelemetryStateDirOptions,
): string;
export declare function getTelemetryActivityStateFilePath(stateDir: string): string;
export declare function getDailyActiveCaptureState(
  input: DailyActiveCaptureStateInput,
): PostHogActivityCaptureState;
export declare function getTelemetryDiagnosticsFilePath(diagnosticsDir: string): string;
export declare function writeTelemetryDiagnostic(
  input: TelemetryDiagnosticInput,
  options: WriteTelemetryDiagnosticOptions,
): void;
export declare function cleanupTelemetryDiagnostics(options: WriteTelemetryDiagnosticOptions): void;
export declare function recordDailyActive(input: RecordDailyActiveInput): Promise<void>;
export declare function isTraceparent(value: unknown): value is string;
export declare function publishTurnTraceparent(sessionId: string, traceparent: string): void;
export declare function clearTurnTraceparent(sessionId: string, expected?: string): void;
export declare function readTurnTraceparent(sessionId: string): string | undefined;
