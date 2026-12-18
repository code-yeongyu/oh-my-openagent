import {
  createTelemetryClient,
  getDefaultTelemetryOsProvider,
  getDailyActiveCaptureState,
  getTelemetryIdentity,
} from "@oh-my-opencode/telemetry-core"
import type {
  PostHogActivityCaptureState,
  TelemetryDiagnosticInput,
  TelemetryOsProvider,
  TelemetryTransportFactory,
} from "@oh-my-opencode/telemetry-core"

import { getActivityStateDir } from "./data-path"
import { isOmoConfigTelemetryEnabled } from "./config-gate"
import { writeTelemetryDiagnostic } from "./diagnostics"
import { getPostHogActivityCaptureState } from "./posthog-activity-state"
import { createDailyActiveCollectorTransport } from "@oh-my-opencode/telemetry-core/otlp"
import { EVENT_NAME, PRODUCT_ENV_PREFIX, createCodexTelemetryProductConfig } from "./product-identity"

export type PostHogSource = "cli" | "plugin" | "install"
export type PostHogActivityReason = "install_started" | "install_completed" | "cli_run" | "session_start"

export type PostHogClient = {
  readonly trackActive: (reason: PostHogActivityReason) => void
  readonly shutdown: () => Promise<void>
}

type ActivityStateProvider = () => PostHogActivityCaptureState

type CreatePostHogClientOptions = {
  readonly activityStateProvider?: ActivityStateProvider
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date
  readonly osProvider?: TelemetryOsProvider
  readonly stateDir?: string
  readonly transportFactory?: TelemetryTransportFactory
}

let osProviderOverride: TelemetryOsProvider | null = null
let activityStateProviderOverride: ActivityStateProvider | null = null
let transportFactoryOverride: TelemetryTransportFactory | null = null

const NO_OP_POSTHOG: PostHogClient = {
  trackActive: () => undefined,
  shutdown: async () => undefined,
}

function resolveOsProvider(): TelemetryOsProvider {
  return osProviderOverride ?? getDefaultTelemetryOsProvider()
}

function resolveActivityStateProvider(options: CreatePostHogClientOptions): ActivityStateProvider {
  if (options.activityStateProvider !== undefined) {
    return options.activityStateProvider
  }

  if (activityStateProviderOverride !== null) {
    return activityStateProviderOverride
  }

  if (options.now === undefined && options.stateDir === undefined) {
    return getPostHogActivityCaptureState
  }

  return () => getPostHogActivityCaptureState(options.now ?? new Date())
}

/** The collector is the only destination (#15976): the daily-active ping goes to t.omo.dev, never to PostHog. */
function collectorTransportFactory(options: CreatePostHogClientOptions): TelemetryTransportFactory {
  return () =>
    createDailyActiveCollectorTransport({
      product: "omo-codex",
      event: EVENT_NAME,
      productEnvPrefix: PRODUCT_ENV_PREFIX,
      root: options.stateDir ?? getActivityStateDir(),
      env: options.env ?? process.env,
      diagnostics: writeTelemetryDiagnostic,
    })
}

function createPostHogClient(source: PostHogSource, options: CreatePostHogClientOptions = {}): PostHogClient {
  if (!isOmoConfigTelemetryEnabled(options.env ?? process.env)) {
    return NO_OP_POSTHOG
  }

  // An explicit state directory owns the diagnostics too: a failing transport must not write under the process's
  // data home for an installer given another env (#13253).
  const { stateDir } = options
  const diagnostics =
    stateDir === undefined
      ? writeTelemetryDiagnostic
      : (input: TelemetryDiagnosticInput) => writeTelemetryDiagnostic(input, new Date(), stateDir)
  const client = createTelemetryClient({
    diagnostics,
    env: options.env ?? process.env,
    osProvider: options.osProvider ?? resolveOsProvider(),
    product: createCodexTelemetryProductConfig(),
    source,
    transportFactory: options.transportFactory ?? transportFactoryOverride ?? collectorTransportFactory(options),
  })

  if (!client.enabled) {
    return NO_OP_POSTHOG
  }

  const activityStateProvider = resolveActivityStateProvider(options)

  return {
    trackActive: (reason) => {
      const activityState =
        options.stateDir === undefined
          ? activityStateProvider()
          : getDailyActiveCaptureState({
              diagnostics,
              now: options.now,
              stateDir: options.stateDir,
            })
      if (!activityState.captureDaily) {
        return
      }

      const identity = getTelemetryIdentity(options.stateDir ?? getActivityStateDir(), {
        env: options.env ?? process.env,
      })
      client.trackActive({
        dayUTC: activityState.dayUTC,
        distinctId: identity.distinctId,
        idScheme: identity.idScheme,
        installHash: identity.installHash,
        reason,
      })
    },
    shutdown: async () => {
      await client.shutdown()
    },
  }
}

export function createCliPostHog(): PostHogClient {
  return createPostHogClient("cli")
}

export function createInstallPostHog(options: CreatePostHogClientOptions = {}): PostHogClient {
  return createPostHogClient("install", options)
}

export function createPluginPostHog(): PostHogClient {
  return createPostHogClient("plugin")
}

export function __createPostHogForTesting(source: PostHogSource, options: CreatePostHogClientOptions): PostHogClient {
  return createPostHogClient(source, options)
}

export function __setOsProviderForTesting(provider: TelemetryOsProvider): void {
  osProviderOverride = provider
}

export function __resetOsProviderForTesting(): void {
  osProviderOverride = null
}

export function __setActivityStateProviderForTesting(provider: ActivityStateProvider): void {
  activityStateProviderOverride = provider
}

export function __resetActivityStateProviderForTesting(): void {
  activityStateProviderOverride = null
}

export function __setTransportFactoryForTesting(factory: TelemetryTransportFactory): void {
  transportFactoryOverride = factory
}

export function __resetTransportFactoryForTesting(): void {
  transportFactoryOverride = null
}
