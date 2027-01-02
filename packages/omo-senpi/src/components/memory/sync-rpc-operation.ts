import type { PhraseVoidNotice } from "@oh-my-opencode/memory-core/sync-engine"
import type {
  SyncApproveOutcome,
  SyncEnableMethod,
  SyncEnableResponse,
  SyncRpcProblem,
  SyncUnavailableCode,
} from "./sync-rpc-contract"
import type {
  SyncRpcAccount,
  SyncRpcAuthority,
  SyncRpcClaim,
  SyncRpcContext,
  SyncRpcOperation,
  SyncRpcOptions,
} from "./sync-rpc-ports"
import { onDeviceList } from "./sync-rpc-keys"
import { serviceRefusal } from "./sync-service-refusal"

export const unavailable = (code?: SyncUnavailableCode): SyncRpcProblem => ({
  kind: "unavailable",
  reason: "Memory sync authority is unavailable.",
  ...(code === undefined ? {} : { code }),
})
export const refused = (): SyncRpcProblem => ({
  kind: "refused",
  reason: "This sync operation is no longer available to this connection.",
})
export function serviceProblem(error: unknown): SyncRpcProblem {
  return error instanceof Error &&
    error.name === "AccountHttpError" &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 500
    ? serviceRefusal("code" in error && typeof error.code === "string" ? error.code : "")
    : unavailable(error instanceof RetiredSyncOperation ? error.code : "operation_failed")
}

/** The shape of a code that is safe to log: an identifier, never free text. */
export const LOGGABLE_CODE = /^[A-Z0-9_]{1,32}$/i

/**
 * Log fields for the error behind an unavailable problem; a RetiredSyncOperation says all it knows in its code.
 * No message is logged: a message can quote memory content (an invalid canonical source, an outbox item), and an
 * AccountHttpError's carries the code the service chose. Each logs as the error name plus a `code` shaped like an
 * identifier, and an AccountHttpError adds its HTTP status.
 */
export function syncErrorFields(error: unknown): { readonly error?: string } {
  if (error instanceof RetiredSyncOperation) return {}
  if (!(error instanceof Error)) return { error: typeof error }
  // Only an identifier-shaped code is logged (Node errno, memory-core and service codes); free text could quote anything.
  const code =
    "code" in error && typeof error.code === "string" && LOGGABLE_CODE.test(error.code) ? ` (${error.code})` : ""
  const status = error.name === "AccountHttpError" && "status" in error ? ` ${String(error.status)}` : ""
  return { error: `${error.name}${code}${status}` }
}

export class RetiredSyncOperation extends Error {
  constructor(readonly code: SyncUnavailableCode = "retired") {
    super(code)
  }
}

/** A record that runs a ceremony and takes a claim; a "read" record never does. */
export type CeremonyOperation = Operation & { readonly kind: "enable" | "approve" }

export interface Operation {
  readonly kind: "enable" | "approve" | "read"
  readonly owner: SyncRpcContext
  readonly controller: AbortController
  readonly ready: PromiseWithResolvers<void>
  readonly confirmation: PromiseWithResolvers<boolean>
  readonly pendingId: string | undefined
  /** The genesis method this enable asked for; absent means join or resume only (D1). */
  method?: SyncEnableMethod
  readonly disposeListeners: (() => void)[]
  account: SyncRpcAccount | undefined
  identity: string | undefined
  active: boolean
  expired: boolean
  expiresAt: number | undefined
  code: string | null
  confirmed: boolean
  enable: SyncEnableResponse | null
  approval: SyncApproveOutcome | null
  problem: SyncRpcProblem | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  done: Promise<void>
}

export function identityOf(account: SyncRpcAccount): string {
  const d = account.descriptor
  return JSON.stringify([
    d.serviceOrigin,
    d.accountId,
    d.serviceDeviceId,
    d.syncPrincipalId,
    d.publicKeys.signing,
    d.publicKeys.sealing,
    d.generation,
    d.incarnation,
  ])
}

export async function runSyncRpcOperation(
  record: CeremonyOperation,
  options: SyncRpcOptions,
  deps: {
    readonly current: (owner: SyncRpcContext) => Promise<SyncRpcAccount>
    readonly authority: (record: Operation) => SyncRpcAuthority
    readonly subscribe: (record: Operation, signal: AbortSignal) => void
    readonly cancel: (record: Operation) => void
  },
): Promise<void> {
  const { current, authority, subscribe, cancel } = deps
  const now = options.clock?.now ?? Date.now
  let ports: SyncRpcOperation | undefined
  let claim: SyncRpcClaim | undefined
  let observed: Promise<void> = Promise.resolve()
  try {
    record.account = await current(record.owner)
    record.identity = identityOf(record.account)
    subscribe(record, record.account.signal)
    const auth = authority(record)
    auth.admit(() => undefined)
    const acquired = await options.claims.acquire(record.account.descriptor, record.kind, record.pendingId, auth)
    if (acquired === null) {
      record.enable = refused()
      record.problem = refused()
      record.approval = { kind: "refused", reason: "Another connection is already running this ceremony." }
      return
    }
    claim = acquired
    auth.admit(() => undefined)
    ports = await record.account.forOperation(auth)
    auth.admit(() => undefined)
    const captured = record.account.descriptor
    const keys = ports.keyring.publicKeys()
    if (
      ports.keyring.principal().id !== captured.syncPrincipalId ||
      keys.signing !== captured.publicKeys.signing ||
      keys.sealing !== captured.publicKeys.sealing
    ) {
      throw new RetiredSyncOperation()
    }
    const input = {
      account: record.account.descriptor.accountId,
      serviceDeviceId: record.account.descriptor.serviceDeviceId,
      serviceOrigin: captured.serviceOrigin,
      ...(captured.genesis === "supported" && captured.rpId !== null && captured.userName !== null
        ? { rpId: captured.rpId, userName: captured.userName }
        : {}),
      // The account source builds the bridge from the same descriptor flags; only the phrase flag admits phrase genesis.
      ...((captured.genesis === "supported" || captured.phraseGenesis === "supported") && ports.genesis !== undefined
        ? { genesis: ports.genesis }
        : {}),
      ...(record.method !== undefined ? { method: record.method } : {}),
      ...(options.phraseGate !== undefined ? { phraseGate: options.phraseGate } : {}),
      onCeremony: (method: SyncEnableMethod) => {
        auth.admit(() => undefined)
        record.enable = { kind: "in_progress", method }
        record.ready.resolve()
      },
      keyring: ports.keyring,
      chain: ports.chain,
      pairing: ports.pairing,
      pinDir: options.pinDir,
      authority: auth,
      signal: auth.signal,
    }
    let joinNotice: PhraseVoidNotice | undefined
    const observe = (row: { readonly id: string; readonly expires_at: number }): void => {
      auth.admit(() => undefined)
      if (record.kind === "approve" && row.id !== record.pendingId) throw new RetiredSyncOperation()
      record.expiresAt = row.expires_at
      if (row.expires_at <= now()) {
        record.expired = true
        cancel(record)
        return
      }
      const expire = (): void => {
        const remaining = row.expires_at - now()
        if (remaining <= 0) {
          record.expired = true
          cancel(record)
          return
        }
        record.timer = setTimeout(expire, Math.min(remaining, 2_147_483_647))
        record.timer.unref?.()
      }
      expire()
      if (record.kind === "enable")
        record.enable = {
          kind: "join_required",
          pairing: { pendingId: row.id, expiresAt: row.expires_at, code: null },
          ...(joinNotice !== undefined ? { phraseVoid: joinNotice } : {}),
        }
      observed = acquired
        .expiresAt(row.expires_at)
        .then(() => {
          auth.admit(() => undefined)
          record.ready.resolve()
        })
        .catch(() => cancel(record))
    }
    const clock = {
      now,
      sleep: (ms: number) =>
        new Promise<void>((resolve, reject) => {
          auth.signal.throwIfAborted()
          let timer: ReturnType<typeof setTimeout> | undefined
          const onAbort = () => {
            if (timer !== undefined) clearTimeout(timer)
            reject(new RetiredSyncOperation())
          }
          auth.signal.addEventListener("abort", onAbort, { once: true })
          const finish = () => {
            auth.signal.removeEventListener("abort", onAbort)
            resolve()
          }
          if (options.clock === undefined) timer = setTimeout(finish, ms)
          else
            void options.clock.sleep(ms).then(finish, (error: unknown) => {
              auth.signal.removeEventListener("abort", onAbort)
              reject(error)
            })
        }),
    }
    if (record.kind === "enable") {
      if (await onDeviceList(ports)) {
        record.enable = { kind: "refused", reason: "This account's memory keys are on its device list." }
        return
      }
      auth.admit(() => undefined)
      const result = await options.runtime.enableSync(input)
      auth.admit(() => undefined)
      switch (result.kind) {
        case "joined": {
          const rootNotice = {
            ...(result.rootChanged && { rootChanged: true as const }),
            ...(result.rootCheck && { rootCheck: result.rootCheck }),
          }
          record.enable =
            result.created === true
              ? { kind: "first_device_created", ...rootNotice }
              : {
                  kind: "joined",
                  ...rootNotice,
                  ...(result.phraseVoid !== undefined ? { phraseVoid: result.phraseVoid } : {}),
                }
          break
        }
        case "method_required":
        case "acknowledge_required":
        case "passkey_unavailable":
        case "phrase_unavailable":
        case "cancelled":
        case "in_progress":
          record.enable = result
          break
        case "join_required": {
          joinNotice = result.phraseVoid
          const joined = await options.runtime.joinAccount({
            ...input,
            clock,
            onPending: observe,
            showCode: (code) => {
              auth.admit(() => undefined)
              if (!/^[0-9]{6}$/.test(code)) throw new RetiredSyncOperation()
              const previous = record.enable
              if (previous?.kind === "join_required")
                record.enable = { ...previous, pairing: { ...previous.pairing, code } }
            },
          })
          record.enable =
            joined.kind === "joined" && joinNotice !== undefined ? { ...joined, phraseVoid: joinNotice } : joined
          auth.admit(() => undefined)
          break
        }
      }
      const notice = record.enable
      if (notice !== null && "rootCheck" in notice && notice.rootCheck !== undefined)
        options.warn?.("memory sync root-change check skipped", { path: "enable", code: notice.rootCheck.reason })
    } else {
      record.approval = await options.runtime.approveDevice({
        ...input,
        clock,
        pendingId: record.pendingId ?? "",
        onAnswered: observe,
        confirmCode: (code) => {
          auth.admit(() => undefined)
          if (!/^[0-9]{6}$/.test(code)) throw new RetiredSyncOperation()
          record.code = code
          return record.confirmation.promise
        },
      })
      auth.admit(() => undefined)
    }
  } catch (error) {
    // RPC boundary: neither exceptions nor service-supplied strings reach clients.
    record.enable = record.controller.signal.aborted
      ? record.expired
        ? { kind: "expired" }
        : refused()
      : serviceProblem(error)
    record.problem = record.controller.signal.aborted ? refused() : serviceProblem(error)
    if (record.problem.kind === "unavailable")
      options.warn?.(`memory sync ${record.kind} unavailable`, {
        path: record.kind,
        code: record.problem.code,
        ...syncErrorFields(error),
      })
    // A service refusal is the same typed problem on every verb (#13659, #13678): its allowlisted code and our copy.
    record.approval = record.expired
      ? { kind: "expired" }
      : error instanceof RetiredSyncOperation
        ? { kind: "refused", reason: "The sync operation ended." }
        : record.problem.kind === "refused"
          ? record.problem
          : { kind: "refused", reason: "The sync service could not complete this operation." }
  } finally {
    record.code = null
    if (record.enable?.kind === "join_required")
      record.enable = record.controller.signal.aborted ? refused() : record.enable
    await observed
    const failed = (code: "close_failed" | "release_failed", error: unknown): void => {
      record.enable = unavailable(code)
      options.warn?.(`memory sync ${record.kind} unavailable`, { path: record.kind, code, ...syncErrorFields(error) })
    }
    try {
      await ports?.close()
    } catch (error) {
      failed("close_failed", error)
      record.approval = { kind: "refused", reason: "The sync operation could not be closed." }
    } finally {
      try {
        await claim?.release()
      } catch (error) {
        failed("release_failed", error)
        record.approval = { kind: "refused", reason: "The sync claim could not be released." }
      } finally {
        record.active = false
        record.ready.resolve()
        if (record.timer !== undefined) clearTimeout(record.timer)
      }
    }
  }
  // Sync is on for this device again (after a Turn off, or for the first time): engines this process parked for its
  // repos start now instead of waiting for every session to release and rebind (#14093).
  if (record.enable?.kind === "joined" || record.enable?.kind === "first_device_created") await options.resumeSync?.()
}
