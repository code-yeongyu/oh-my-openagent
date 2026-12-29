import { randomUUID } from "node:crypto"
import { appendFile, chmod, mkdir } from "node:fs/promises"
import { userInfo } from "node:os"
import { dirname, join } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import { type OwnerOnlyPass, windowsOwnerOnly } from "@oh-my-opencode/device-service-core/owner-only"
import { accountHome } from "../account-home"
import { CredentialStoreError, KeychainLockedError } from "../keystore"
import { SessionEnded } from "../session"
import { DEFAULT_WAIT, type LockClock, type LockWait, NO_WAIT, withCustodyLock } from "./custody-lock"
import { custodyOwnerOnly } from "./custody-owner-only"
import { recoverCustodyLog } from "./custody-recovery"
import { type CallOutcome, ok } from "./outcome"
import { processScope, processStart } from "./process-scope"

// The local custody log (security design 8.2): one append-only, owner-only file in the account home, two JSON records
// per custody-bearing call (`started` before the credential store is touched, `terminal` after), joined by an operation
// id. A record has a fixed field set per phase (ids, kinds, a closed code): never a credential, a code a person types, or
// any argument a caller supplied. Kept 90 days. A call never waits on it: when it cannot be written the call runs as
// before and its answer says the audit was unavailable.

export type CustodyPrincipal = {
  readonly kind: "person" | "script" | "session" | "connector" | "service"
  readonly id: string
}
export type CustodyCapability =
  | "account.signIn"
  | "account.signOut"
  | "account.forget"
  | "account.store.enable"
  | "account.store.disable"
  | "account.adopt"
  | "account.credentials.handOver"
  | "devices.revoke"
export type CustodyOutcome = "ok" | "refused" | "cancelled" | "partial" | "failed" | "interrupted"

export type CustodyRecord = {
  readonly id: string
  readonly at: string
  readonly operation_id: string
  readonly principal: CustodyPrincipal
  readonly capability: CustodyCapability
  readonly destination: "store"
  readonly phase: "started" | "terminal"
  /** The starting process, on a `started` record: the recovery step closes an operation whose starter is gone. */
  readonly pid?: number
  /** The starter's start identity (design 8.2, D22-17), so a reused pid reads as gone. */
  readonly starter_start?: string | null
  /** The process-number space the starter's pid belongs to (D22-17): only a reader in that space judges it. */
  readonly starter_scope?: string | null
  readonly outcome?: CustodyOutcome
  readonly code?: string
}

export const custodyLogPath = (home: string): string =>
  join(omoHomeDir(process.env, home), "account-state", "custody.jsonl")

export type CustodyOperation = {
  /** Whether the `started` record was written. */
  readonly recorded: boolean
  /** Writes the `terminal` record; answers whether it was written. */
  readonly end: (outcome: CustodyOutcome, code?: string) => Promise<boolean>
}

export type CustodyLog = {
  readonly begin: (capability: CustodyCapability) => Promise<CustodyOperation>
  /** A call refused before it ran (the root's boundary): one terminal `refused` record with the refusal's code. */
  readonly refused: (capability: CustodyCapability, code: string) => Promise<boolean>
}

export function custodyLog(options: {
  readonly home: string
  readonly principal: CustodyPrincipal
  readonly now?: () => number
  /** How long one record waits for the log's lock (custody-lock.ts); past it the record is unwritten and the call says so. */
  readonly wait?: LockWait
  /** The clock a record's wait is measured on (custody-lock.ts); the real one by default. */
  readonly clock?: LockClock
  /** The verified owner-only pass for the log's directory (custody-owner-only.ts); by default Windows' own, none elsewhere. */
  readonly ownerOnly?: {
    readonly pass: OwnerOnlyPass
    readonly account?: () => string
    readonly warn?: (line: string) => void
  }
}): CustodyLog {
  const path = custodyLogPath(options.home)
  const dir = dirname(path)
  const now = options.now ?? Date.now
  const wait = options.wait ?? DEFAULT_WAIT
  const pass = options.ownerOnly?.pass ?? windowsOwnerOnly
  const guard = pass === undefined ? undefined : custodyOwnerOnly({ ...options.ownerOnly, pass, now })
  // The owner-only pass runs before recovery and outside the lock (#15784, #16623): on Windows it may start PowerShell
  // (holding the lock would starve other writers), and running it after a NO_WAIT recovery lets skipped callers open the
  // log outside the lock while recovery is replacing it.
  const protect = async (): Promise<void> => {
    if (guard === undefined) return
    await guard.ensure(dir, path)
  }
  const attempt = async (line: string, ensureProtected: boolean): Promise<boolean> => {
    if (ensureProtected) await protect()
    const written = await withCustodyLock(
      path,
      async () => {
        await appendFile(path, line, { mode: 0o600 })
        await chmod(path, 0o600)
        return true
      },
      wait,
      options.clock,
    )
    return written === true
  }
  const append = async (record: Omit<CustodyRecord, "id" | "at">, ensureProtected = true): Promise<boolean> => {
    const line = `${JSON.stringify({ id: randomUUID(), at: new Date(now()).toISOString(), ...record })}\n`
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      return await attempt(line, ensureProtected)
    } catch {
      if (guard === undefined) return false
      // A failed append verifies the directory again before its one retry (#15784).
      try {
        await guard.forget(dir)
        return await attempt(line, true)
      } catch {
        return false
      }
    }
  }
  const open = (capability: CustodyCapability) => ({
    operation_id: randomUUID(),
    principal: options.principal,
    capability,
    destination: "store" as const,
  })
  // Recovery is opportunistic: it runs when the lock is free at once and is left to the next call otherwise.
  const recover = () => withCustodyLock(path, () => recoverCustodyLog(path, now()), NO_WAIT).catch(() => undefined)
  const prepare = async (): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    await protect()
    await recover()
  }
  return {
    // Each record has its own wait, starting when it is written (review 6067671766 N1, design lane direction): an
    // operation that runs longer than the wait still waits for its own terminal record.
    async begin(capability) {
      await prepare()
      const base = open(capability)
      const [starter_start, starter_scope] = await Promise.all([
        processStart(process.pid).catch(() => null),
        processScope().catch(() => null),
      ])
      const recorded = await append(
        { ...base, phase: "started", pid: process.pid, starter_start, starter_scope },
        false,
      )
      return {
        recorded,
        end: (outcome, code) =>
          append({ ...base, phase: "terminal", outcome, ...(code === undefined ? {} : { code }) }),
      }
    },
    async refused(capability, code) {
      await prepare()
      return append({ ...open(capability), phase: "terminal", outcome: "refused", code }, false)
    },
  }
}

/**
 * This process's own custody log in the account home, its principal the OS user running the command: a person at an
 * interactive terminal, otherwise a script (a session's shell included; the command cannot prove more).
 */
export const processCustodyLog = (): CustodyLog =>
  custodyLog({
    home: accountHome(),
    principal: {
      kind: process.stdin.isTTY === true && process.stdout.isTTY === true ? "person" : "script",
      id: String(process.getuid?.() ?? userInfo().uid),
    },
  })

/** What a CLI prints when a custody-bearing call ran but its custody record could not be written (8.2). */
export const AUDIT_UNAVAILABLE_NOTE = "omo: the custody log could not be written, so this change is not recorded in it."

/** A custody-bearing call's value, marked when a custody record could not be written; the call ran as it always has. */
export type Audited<Value> = Value & { readonly auditUnavailable?: true }

/** How a call's value reads in its terminal record, where `ok` alone does not say it (a revoke left unconfirmed). */
export type ValueOutcome<Value> = (value: Value) => { readonly outcome: "ok" | "partial"; readonly code?: string }

const failureCode = (error: unknown) =>
  error instanceof KeychainLockedError
    ? "credential_store_locked"
    : error instanceof CredentialStoreError
      ? "credential_store_unavailable"
      : error instanceof SessionEnded
        ? "session_ended"
        : "internal_error"

/** Runs a custody-bearing call between its `started` and `terminal` records; a failure is recorded, then rethrown. */
export async function audited<Value extends object, Refusal extends { readonly code: string }>(
  log: CustodyLog | undefined,
  capability: CustodyCapability,
  run: () => Promise<CallOutcome<Value, Refusal>>,
  valueOutcome?: ValueOutcome<Value>,
): Promise<CallOutcome<Audited<Value>, Refusal>> {
  if (log === undefined) return run()
  const operation = await log.begin(capability)
  let outcome: CallOutcome<Value, Refusal>
  try {
    outcome = await run()
  } catch (error) {
    await operation.end("failed", failureCode(error))
    throw error
  }
  const read =
    outcome.kind === "ok"
      ? (valueOutcome?.(outcome.value) ?? { outcome: "ok" as const })
      : { outcome: outcome.code === "cancelled" ? ("cancelled" as const) : ("refused" as const), code: outcome.code }
  const ended = await operation.end(read.outcome, read.code)
  if (outcome.kind !== "ok" || (operation.recorded && ended)) return outcome
  return ok({ ...outcome.value, auditUnavailable: true as const })
}
