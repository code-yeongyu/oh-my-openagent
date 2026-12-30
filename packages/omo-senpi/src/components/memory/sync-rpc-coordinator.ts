import type {
  SyncAcknowledgeRequest,
  SyncAcknowledgeResponse,
  SyncEnableRequest,
  SyncApproveRequest,
  SyncApproveResponse,
  SyncDisableResponse,
  SyncEnableResponse,
  SyncRecoverRequest,
  SyncRecoverResponse,
  SyncRpcProblem,
  SyncUnavailableCode,
  SyncStatusResponse,
} from "./sync-rpc-contract"
import type {
  SyncRpcAccount,
  SyncRpcAuthority,
  SyncRpcContext,
  SyncRpcOperation,
  SyncRpcOptions,
} from "./sync-rpc-ports"
import {
  LOGGABLE_CODE,
  refused,
  RetiredSyncOperation,
  runSyncRpcOperation,
  serviceProblem,
  syncErrorFields,
  unavailable,
  type CeremonyOperation,
  type Operation,
} from "./sync-rpc-operation"
import { runRecover } from "./sync-rpc-recover"
import { readSyncStatus } from "./sync-rpc-status"

/** Where an unavailable read is reported: a standalone read, or the status poll's phrase-verify read (#13617). */
type ReadPath = "read" | "phrase_verify"
type UnavailablePath = "status" | ReadPath

export function createSyncRpcCoordinator(options: SyncRpcOptions) {
  // The desktop polls status and the pending/devices reads, so a cause is logged once when it starts, not on every poll.
  // Each path keeps its own slot: the status poll's phrase-verify read (#13617) is not a generic read, and a device
  // read that succeeds must not re-arm a verify warning whose cause has not changed.
  const lastUnavailable = new Map<UnavailablePath, SyncUnavailableCode>()
  const reportUnavailable = (
    path: UnavailablePath,
    code: SyncUnavailableCode,
    fields: Record<string, unknown> = {},
  ): SyncRpcProblem => {
    if (lastUnavailable.get(path) !== code) {
      lastUnavailable.set(path, code)
      options.warn?.(`memory sync ${path} unavailable`, { path, code, ...fields })
    }
    return unavailable(code)
  }
  let lifetime = new AbortController()
  let enable: Operation | undefined
  const approvals = new Map<string, Operation>()
  const operations = new Set<Operation>()
  const reads = new Set<Promise<unknown>>()

  const check = (context: SyncRpcContext): void => {
    lifetime.signal.throwIfAborted()
    options.signal.throwIfAborted()
    context.disconnectSignal.throwIfAborted()
    context.admit(() => undefined)
  }
  const records = () => [...(enable === undefined ? [] : [enable]), ...approvals.values()]
  const cancel = (record: Operation): void => {
    record.controller.abort(new RetiredSyncOperation())
    record.code = null
    record.confirmation.resolve(false)
    record.enable = record.expired ? { kind: "expired" } : refused()
    record.approval = record.expired ? { kind: "expired" } : { kind: "refused", reason: "The sync operation ended." }
    record.ready.resolve()
    if (record.timer !== undefined) clearTimeout(record.timer)
  }
  const subscribe = (record: Operation, signal: AbortSignal): void => {
    const listener = () => {
      record.expired = false
      cancel(record)
    }
    signal.addEventListener("abort", listener, { once: true })
    record.disposeListeners.push(() => signal.removeEventListener("abort", listener))
    if (signal.aborted) listener()
  }
  const current = async (context: SyncRpcContext): Promise<SyncRpcAccount> => {
    check(context)
    const account = await options.source()
    check(context)
    if (account === null) throw new RetiredSyncOperation("no_account")
    if (account.signal.aborted) throw new RetiredSyncOperation("account_aborted")
    if (!(await account.isCurrent())) throw new RetiredSyncOperation("account_not_current")
    check(context)
    if (account.signal.aborted) throw new RetiredSyncOperation()
    return account
  }
  const authority = (record: Operation): SyncRpcAuthority => ({
    signal: record.controller.signal,
    admit: (dispatch) => {
      record.controller.signal.throwIfAborted()
      record.account?.signal.throwIfAborted()
      check(record.owner)
      return record.owner.admit(dispatch)
    },
    boundary: async (dispatch) => {
      const account = record.account
      if (account === undefined) {
        cancel(record)
        throw new RetiredSyncOperation()
      }
      return account.boundary(() => authority(record).admit(dispatch))
    },
  })
  const newRecord = <K extends Operation["kind"]>(
    owner: SyncRpcContext,
    kind: K,
    pendingId?: string,
  ): Operation & { readonly kind: K } => {
    const record: Operation & { readonly kind: K } = {
      kind,
      owner,
      pendingId,
      controller: new AbortController(),
      ready: Promise.withResolvers<void>(),
      confirmation: Promise.withResolvers<boolean>(),
      disposeListeners: [],
      account: undefined,
      identity: undefined,
      active: true,
      expired: false,
      expiresAt: undefined,
      code: null,
      confirmed: false,
      enable: null,
      approval: null,
      problem: undefined,
      timer: undefined,
      done: Promise.resolve(),
    }
    subscribe(record, owner.disconnectSignal)
    subscribe(record, options.signal)
    subscribe(record, lifetime.signal)
    return record
  }
  const disposeRecord = (record: Operation): void => {
    if (record.timer !== undefined) clearTimeout(record.timer)
    for (const dispose of record.disposeListeners.splice(0)) dispose()
  }
  const progress = (record: Operation): SyncApproveResponse =>
    record.expiresAt === undefined
      ? (record.problem ?? refused())
      : { pendingId: record.pendingId ?? "", expiresAt: record.expiresAt, code: record.code, outcome: record.approval }
  const readEnable = (record: Operation): SyncEnableResponse => record.enable ?? unavailable()
  const start = (record: CeremonyOperation): void => {
    operations.add(record)
    record.done = runSyncRpcOperation(record, options, { current, authority, subscribe, cancel }).finally(() =>
      operations.delete(record),
    )
  }
  // Only ownerId is compared here. A reconnect that reuses an ownerId is a new connection incarnation, and it is
  // fenced indirectly: the old connection's disconnect aborts the record's controller (so the check below fails),
  // and identityOf keys every operation by the account descriptor's incarnation.
  const ensureOwned = (record: Operation, owner: SyncRpcContext): boolean =>
    record.owner.ownerId === owner.ownerId && (!record.controller.signal.aborted || record.expired)
  const currentRecord = async (record: Operation, owner: SyncRpcContext): Promise<boolean> => {
    if (!ensureOwned(record, owner)) return false
    if (record.account !== undefined && (record.account.signal.aborted || !(await record.account.isCurrent()))) {
      record.expired = false
      cancel(record)
      return false
    }
    check(owner)
    return ensureOwned(record, owner)
  }

  return {
    check(context: SyncRpcContext | undefined): context is SyncRpcContext {
      if (context === undefined) return false
      try {
        check(context)
        return true
      } catch {
        return false
      }
    },
    async enable(owner: SyncRpcContext, request: SyncEnableRequest = {}): Promise<SyncEnableResponse> {
      if (enable?.active) {
        if (!ensureOwned(enable, owner)) return refused()
        const record = enable
        await record.ready.promise
        return (await currentRecord(record, owner)) ? readEnable(record) : refused()
      }
      if (enable !== undefined) disposeRecord(enable)
      const record = newRecord(owner, "enable")
      if (request.method !== undefined) record.method = request.method
      enable = record
      start(record)
      await record.ready.promise
      return readEnable(record)
    },
    async approve(owner: SyncRpcContext, request: SyncApproveRequest): Promise<SyncApproveResponse> {
      const previous = approvals.get(request.pendingId)
      const wasActive = previous?.active === true
      if (previous !== undefined && !ensureOwned(previous, owner)) return refused()
      if (previous !== undefined && !(await currentRecord(previous, owner))) return refused()
      if (request.action === "begin") {
        if (previous !== undefined && wasActive) {
          await previous.ready.promise
          return progress(previous)
        }
        if (previous !== undefined) disposeRecord(previous)
        const record = newRecord(owner, "approve", request.pendingId)
        approvals.set(request.pendingId, record)
        start(record)
        await record.ready.promise
        return progress(record)
      }
      if (previous === undefined) return refused()
      if (!previous.active) return progress(previous)
      if (request.action === "confirm" && previous.code === null) return refused()
      if (!previous.confirmed) {
        previous.confirmed = true
        previous.confirmation.resolve(request.action === "confirm" && request.code === previous.code)
      }
      await previous.done
      return progress(previous)
    },
    async status(owner: SyncRpcContext): Promise<SyncStatusResponse> {
      return readSyncStatus(
        {
          options,
          binding: lifetime.signal,
          current,
          check,
          visible: (context, identity) =>
            records().filter((record) => ensureOwned(record, context) && record.identity === identity),
          read: (context, use, path) => this.read(context, use, path),
          reportUnavailable: (code, fields) => reportUnavailable("status", code, fields),
          recovered: () => lastUnavailable.delete("status"),
        },
        owner,
      )
    },
    async acknowledge(owner: SyncRpcContext, request: SyncAcknowledgeRequest): Promise<SyncAcknowledgeResponse> {
      const acknowledgePhraseVoid = options.runtime.acknowledgePhraseVoid
      if (acknowledgePhraseVoid === undefined) return unavailable()
      return this.read(owner, (ports, account, auth) =>
        acknowledgePhraseVoid({
          account: account.descriptor.accountId,
          serviceDeviceId: account.descriptor.serviceDeviceId,
          serviceOrigin: account.descriptor.serviceOrigin,
          keyring: ports.keyring,
          chain: ports.chain,
          pairing: ports.pairing,
          pinDir: options.pinDir,
          authority: auth,
          signal: auth.signal,
          purpose: request.purpose,
          ...(request.credentialId !== undefined ? { credentialId: request.credentialId } : {}),
        }),
      )
    },
    async recover(owner: SyncRpcContext, request: SyncRecoverRequest): Promise<SyncRecoverResponse> {
      const task = runRecover(
        options,
        {
          current,
          authority,
          subscribe,
          newRecord: (context) => newRecord(context, "read"),
          disposeRecord,
          enableActive: () => enable?.active === true,
        },
        owner,
        request,
      )
      reads.add(task)
      try {
        return await task
      } finally {
        reads.delete(task)
      }
    },
    /** Turns sync off on this device (#14093): `off`, or a typed problem that never carries the service's words. */
    async disable(owner: SyncRpcContext): Promise<SyncDisableResponse> {
      const result = await this.read(owner, async (ports, account, auth) => ({
        outcome: await options.runtime.disableSync({
          account: account.descriptor.accountId,
          serviceDeviceId: account.descriptor.serviceDeviceId,
          pairing: ports.pairing,
          pinDir: options.pinDir,
          authority: auth,
          signal: auth.signal,
        }),
      }))
      if ("kind" in result) return result
      if (result.outcome.kind === "refused") {
        const { code } = result.outcome
        options.warn?.("memory sync disable refused", {
          path: "disable",
          ...(LOGGABLE_CODE.test(code) ? { code } : {}),
        })
        return { kind: "refused", reason: "The service did not turn memory sync off for this device." }
      }
      // The switch is off on the service and locally; an engine this process still runs for the device stops now,
      // so the next status read already shows a device that does not sync.
      await options.stopSync?.()
      return { kind: "off" }
    },
    async read<T>(
      owner: SyncRpcContext,
      use: (ports: SyncRpcOperation, account: SyncRpcAccount, auth: SyncRpcAuthority) => Promise<T>,
      path: ReadPath = "read",
    ): Promise<T | SyncRpcProblem> {
      const record = newRecord(owner, "read")
      const task = (async () => {
        let ports: SyncRpcOperation | undefined
        try {
          record.account = await current(owner)
          subscribe(record, record.account.signal)
          const auth = authority(record)
          auth.admit(() => undefined)
          ports = await record.account.forOperation(auth)
          auth.admit(() => undefined)
          const result = await use(ports, record.account, auth)
          auth.admit(() => undefined)
          if (!(await record.account.isCurrent())) return reportUnavailable(path, "account_not_current")
          auth.admit(() => undefined)
          lastUnavailable.delete(path)
          return result
        } catch (error) {
          const problem = serviceProblem(error)
          // A refusal means the service answered, so an earlier unavailable cause has ended and its recurrence logs again.
          if (problem.kind === "refused") lastUnavailable.delete(path)
          return problem.kind === "unavailable" && problem.code !== undefined
            ? reportUnavailable(path, problem.code, syncErrorFields(error))
            : problem
        } finally {
          try {
            await ports?.close()
          } finally {
            disposeRecord(record)
          }
        }
      })()
      reads.add(task)
      try {
        return await task
      } finally {
        reads.delete(task)
      }
    },
    async dispose(): Promise<void> {
      lifetime.abort()
      await Promise.all([...operations].map((record) => record.done))
      await Promise.all(reads)
      for (const record of records()) disposeRecord(record)
      enable = undefined
      approvals.clear()
    },
    retireBinding(): void {
      lifetime.abort()
      for (const record of records()) disposeRecord(record)
      enable = undefined
      approvals.clear()
      lifetime = new AbortController()
    },
  }
}
