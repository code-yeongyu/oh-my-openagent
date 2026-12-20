import {
	createTelemetryClient,
	getDailyActiveCaptureState,
	getDefaultTelemetryOsProvider,
	getTelemetryIdentity,
	type PostHogActivityCaptureState,
	type TelemetryOsProvider,
	type TelemetryTransportFactory,
} from "@oh-my-opencode/telemetry-core";
import { createDailyActiveCollectorTransport } from "@oh-my-opencode/telemetry-core/otlp";
import { isCodexTelemetryConfigEnabled } from "../../../shared/src/config-loader.ts";

import {
	EVENT_NAME,
	PRODUCT_ENV_PREFIX,
	createComponentTelemetryProductConfig,
	getComponentTelemetryStateDir,
	getComponentVersion,
	writeComponentTelemetryDiagnostic,
} from "./product-identity.js";

export { getComponentVersion };

export type PostHogActivityReason = "session_start";

export type PostHogClient = {
	readonly trackActive: (reason: PostHogActivityReason) => void;
	readonly shutdown: () => Promise<void>;
};

type ActivityStateProvider = () => PostHogActivityCaptureState;

type CreatePluginPostHogOptions = {
	readonly activityStateProvider?: ActivityStateProvider;
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: Date;
	readonly osProvider?: TelemetryOsProvider;
	readonly stateDir?: string;
	readonly transportFactory?: TelemetryTransportFactory;
};

const NO_OP_POSTHOG: PostHogClient = {
	trackActive: () => undefined,
	shutdown: async () => undefined,
};

function resolveOsProvider(options: CreatePluginPostHogOptions): TelemetryOsProvider {
	return options.osProvider ?? getDefaultTelemetryOsProvider();
}

function resolveActivityStateProvider(options: CreatePluginPostHogOptions): ActivityStateProvider {
	if (options.activityStateProvider !== undefined) {
		return options.activityStateProvider;
	}

	if (options.stateDir === undefined) {
		return () =>
			getDailyActiveCaptureState(createDailyActiveCaptureStateInput(getComponentTelemetryStateDir(), options.now));
	}

	const stateDir = options.stateDir;
	return () => getDailyActiveCaptureState(createDailyActiveCaptureStateInput(stateDir, options.now));
}

function createDailyActiveCaptureStateInput(stateDir: string, now: Date | undefined) {
	if (now === undefined) {
		return {
			diagnostics: writeComponentTelemetryDiagnostic,
			stateDir,
		};
	}

	return {
		diagnostics: writeComponentTelemetryDiagnostic,
		now,
		stateDir,
	};
}

function createPluginPostHogClient(options: CreatePluginPostHogOptions = {}): PostHogClient {
	if (!isCodexTelemetryConfigEnabled(options.env ?? process.env)) {
		return NO_OP_POSTHOG;
	}

	const clientInput = {
		diagnostics: writeComponentTelemetryDiagnostic,
		env: options.env ?? process.env,
		osProvider: resolveOsProvider(options),
		product: createComponentTelemetryProductConfig({
			runtime: "node",
			runtime_version: process.version,
		}),
		source: "plugin",
	};
	// The collector is the only destination (#15976): the daily-active ping goes to t.omo.dev, never to PostHog.
	const collector: TelemetryTransportFactory = () =>
		createDailyActiveCollectorTransport({
			product: "omo-codex",
			event: EVENT_NAME,
			productEnvPrefix: PRODUCT_ENV_PREFIX,
			root: options.stateDir ?? getComponentTelemetryStateDir(),
			env: options.env ?? process.env,
			diagnostics: writeComponentTelemetryDiagnostic,
		});
	const client = createTelemetryClient({ ...clientInput, transportFactory: options.transportFactory ?? collector });

	if (!client.enabled) {
		return NO_OP_POSTHOG;
	}

	const activityStateProvider = resolveActivityStateProvider(options);

	return {
		trackActive: (reason) => {
			const activityState = activityStateProvider();
			if (!activityState.captureDaily) {
				return;
			}

			const identity = getTelemetryIdentity(options.stateDir ?? getComponentTelemetryStateDir(), {
				env: options.env ?? process.env,
			});
			client.trackActive({
				dayUTC: activityState.dayUTC,
				distinctId: identity.distinctId,
				idScheme: identity.idScheme,
				installHash: identity.installHash,
				reason,
			});
		},
		shutdown: async () => {
			await client.shutdown();
		},
	};
}

export async function createPluginPostHog(): Promise<PostHogClient> {
	return createPluginPostHogClient();
}

export function __createPluginPostHogForTesting(options: CreatePluginPostHogOptions): PostHogClient {
	return createPluginPostHogClient(options);
}
