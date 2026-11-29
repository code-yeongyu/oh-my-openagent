import { AccountHttpError, disableSync } from "../memory-core/src/sync/account/index.ts"
import type { CoreContext, NamespaceCore } from "../omo-senpi/src/components/omo-sdk/index.ts"
import { OMO_CODE_REGISTRY } from "../omo-senpi/src/components/omo-sdk/contract/codes.ts"
import type { OmoFailure } from "../omo-senpi/src/components/omo-sdk/contract/failure.ts"
import type { CallOptions } from "../omo-senpi/src/components/omo-sdk/contract/root.ts"
import { ApiRefusal, RequestFailure, SignInError } from "../omo-opencode/src/cli/service-auth/protocol"
import { type SyncContext, signedInSyncContext } from "./sync-context"
import { type EngineSyncRead, readEngineSyncStatus } from "./sync-engine-status"
import { collectSyncStatus } from "./sync-status-cli"

// The sync namespace of the omo SDK root (first-party design 6.6, slice A2b): one body per call, which `omo sync`
// renders. Every failure message is this core's, the sign-in's or the account service's own product text; a lower
// layer's exception text never reaches the answer (design 4.5).

export interface SyncCorePorts {
  /** This device's signed-in sync context; throws the sign-in's typed error when it cannot be built. */
  readonly context: () => Promise<SyncContext>
  readonly engineStatus: () => Promise<EngineSyncRead>
}

const UNEXPECTED = "omo sync: the operation failed"

type Answer<T> = { readonly kind: "ok"; readonly value: T } | OmoFailure

const ok = <T>(value: T): Answer<T> => ({ kind: "ok", value })

const fail = (
  code: keyof typeof OMO_CODE_REGISTRY,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): OmoFailure => ({
  kind: "error",
  error: { code, message, next_action: OMO_CODE_REGISTRY[code].next_action, ...(details === undefined ? {} : { details }) },
})

const waitSignal = (options: CallOptions = {}): AbortSignal | undefined => {
  const signals = [
    ...(options.signal === undefined ? [] : [options.signal]),
    ...(options.deadline_ms === undefined ? [] : [AbortSignal.timeout(options.deadline_ms)]),
  ]
  return signals.length === 0 ? undefined : AbortSignal.any(signals)
}

const stopped = (signal: AbortSignal): OmoFailure =>
  signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? fail("timeout", "The call passed its deadline_ms.")
    : fail("cancelled", "The call was cancelled by its signal.")

function failure(error: unknown, signal: AbortSignal | undefined): OmoFailure {
  if (signal?.aborted === true) return stopped(signal)
  if (error instanceof ApiRefusal) return fail("service_refused", error.message, { code: error.code })
  if (error instanceof RequestFailure) return fail("service_unreachable", error.message)
  if (error instanceof SignInError) return fail("signed_out", error.message)
  if (error instanceof AccountHttpError)
    return fail(error.status >= 500 ? "service_unreachable" : "service_refused", error.message, { code: error.code })
  return fail("internal_error", UNEXPECTED)
}

// The answer, or the caller's signal or deadline first: a read raced on its answer keeps running until it settles and
// its late result is dropped.
async function answered<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<Answer<T>>,
): Promise<Answer<T>> {
  if (signal?.aborted === true) return stopped(signal)
  const answer = run().catch((error: unknown) => failure(error, signal))
  if (signal === undefined) return answer
  return Promise.race([
    answer,
    new Promise<Answer<T>>((resolve) => signal.addEventListener("abort", () => resolve(stopped(signal)), { once: true })),
  ])
}

export type SyncCore = Required<Pick<NamespaceCore<"sync">, "status" | "disable">>

export function createSyncCore(ports: SyncCorePorts): SyncCore {
  return {
    status: (_input, options) => {
      const signal = waitSignal(options)
      return answered(signal, async () =>
        ok(await collectSyncStatus(await ports.context(), ports.engineStatus)),
      )
    },
    disable: async (_input, options) => {
      const signal = waitSignal(options)
      // Only building the context, a read, is raced; once the service's switch request starts, the call runs to its real
      // outcome, so a late signal or deadline never answers cancelled for a device the service has already turned off.
      const context = await answered(signal, async () => ok(await ports.context()))
      if (context.kind === "error") return context
      if (signal?.aborted === true) return stopped(signal)
      try {
        const outcome = await disableSync(context.value)
        if (outcome.kind === "refused")
          return fail(
            "service_refused",
            "The service did not turn memory sync off for this device. Run `omo sync disable` again.",
            { code: outcome.code },
          )
        return ok({ enabled: false as const })
      } catch (error) {
        return failure(error, undefined)
      }
    },
  }
}

export const deviceSyncCore = (root: CoreContext): SyncCore =>
  createSyncCore({
    context: () => signedInSyncContext({ env: { ...root.env }, cwd: root.cwd }),
    engineStatus: () => readEngineSyncStatus(root.env),
  })
