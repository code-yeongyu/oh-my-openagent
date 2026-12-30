# OpenCode runtime fallback

`../../plugin/hooks/create-session-hooks.ts` wires `createRuntimeFallbackHook` from `hook.ts`. Runtime fallback is off by default. When enabled, it handles recovery instead of the model-fallback event path (`../../plugin/event-model-fallback.ts`). `../../plugin/chat-message.ts` also checks the runtime setting before applying model fallback.

## Trace a retry

1. `event-handler.ts` routes session errors and status updates. Check `session-status-handler.ts` for retry signals and `message-update-handler.ts` for assistant errors. `error-classifier.ts` uses `model-core` for classification and retry eligibility. The default HTTP codes in `constants.ts` are 429, 500, 502, 503 and 504.
2. `fallback-models.ts` uses the delegated bootstrap chain for round-robin routing when available. Otherwise it checks the session category, then the agent and its category, with a session ID match as a fallback. A replaced `plan` can inherit from `prometheus` unless explicitly configured. The resulting chain is filtered by allowed providers.
3. `fallback-retry-dispatcher.ts` snapshots `FallbackState` (`types.ts`) before calling `prepareFallback` in `fallback-state.ts`. `failedModels` stores failure times, not expiry times. Defaults: 3 fallback attempts and a 60-second cooldown per session.
4. `auto-retry-dispatch.ts` handles prompt reservations and dispatch. A refusal restores the snapshot. A superseded dispatch must not clear the live retry's flags or timer. Keep `pendingFallbackPromptMayHaveBeenAccepted` distinct from a definite rejection.

## Timers and disposal

- `auto-retry.ts` connects abort, dispatch, timeout and cleanup helpers. `auto-retry-timeout.ts` owns the fallback timeout (30 seconds by default). Progress can rearm it; compaction can defer it. `first-prompt-watchdog.ts` monitors initial progress separately (300 seconds by default, 0 disables it).
- The first event calls `ensureInterval` in `hook.ts`. It starts one sweep every 5 minutes, even if no further events arrive. `auto-retry-cleanup.ts` expires retry state when the last recorded access is **more than 12 hours** old. This is separate from explicit `session.deleted` handling in `event-handler.ts`.
- `dispose` clears the interval and session timeouts, disposes the first-prompt watchdog, releases recovery ownership and clears hook state. Exercise cleanup with controlled time rather than waiting on real timers.
