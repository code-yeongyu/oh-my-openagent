import { syncPinFiles } from "../memory-core/src/sync/account/device-switch.ts"
import { retireSyncDevice, syncPinDir } from "../memory-core/src/sync/device-retire.ts"
import { AccountHttpError, disableSync } from "../memory-core/src/sync/account/index.ts"
import type { CoreContext, NamespaceCore } from "../omo-senpi/src/components/omo-sdk/index.ts"
import { OMO_CODE_REGISTRY } from "../omo-senpi/src/components/omo-sdk/contract/codes.ts"
import type { OmoFailure } from "../omo-senpi/src/components/omo-sdk/contract/failure.ts"
import type { CallOptions } from "../omo-senpi/src/components/omo-sdk/contract/root.ts"
import { ApiRefusal, RequestFailure, SignInError } from "../account-core/src/protocol"
import { lstat, readdir, realpath } from "node:fs/promises"
import path, { join, resolve } from "node:path"

import { AGENTS_DIRNAME, REPO_DIRNAME, resolveMemoryRoot } from "../memory-core/src/identity/layout.ts"
import { MovedDuringUse } from "../memory-core/src/sync/engine/atomic.ts"
import {
  type DecideResult,
  decideOwnership,
  listUndecided,
  type OwnershipChoice,
  readUndecided,
  type Undecided,
} from "../memory-core/src/sync/engine/ownership-decision.ts"
import { type SyncContext, signedInSyncContext } from "./sync-context"
import { classifyTerminal, type Refused } from "../omo-senpi/src/components/omo-sdk/terminal-check/check"
import { TERMINAL_HOSTS } from "../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { realTerminalPorts } from "../omo-senpi/src/components/omo-sdk/terminal-check/os/index"
import { deviceEnable, type EnablePort, type EnableRun, systemClock } from "./sdk-sync-enable"
import { deviceRecovery, type RecoveryPort, type RecoveryResult } from "./sdk-sync-recover"
import {
  approvalInProgress,
  type Approving,
  createApprovalBook,
  deviceApprove,
  pendingTarget,
} from "./sdk-sync-approve"
import { runItInAnAdmittedTerminal } from "./admitted-terminals"
import type { EngineSyncRead } from "../omo-senpi/src/components/omo-sdk/sync-types"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import { loadPluginAccountRuntime } from "./sdk-config-runtime"
import { type KeptBackRule, keptBackReason } from "../memory-core/src/sync/engine/kept-back-copy.ts"
import {
  deviceKeptBack,
  type KeptBackRepo,
  type KeptBackUnchecked,
  keptBackUncheckedReason,
} from "./sdk-sync-kept-back"
import { type AccountMembers, accountMembers } from "../memory-core/src/sync/account/device-membership.ts"
import { type RowSync, rowSync } from "../memory-core/src/sync/account/device-row-sync.ts"

// The sync namespace of the omo SDK root (first-party design 6.6, slice A2b): one body per call, which `omo sync`
// renders. Every failure message is this core's, the sign-in's or the account service's own product text; a lower
// layer's exception text never reaches the answer (design 4.5).

/** The memory repositories that wait for an account's choice, and the record of one (memory-core ownership-decision.ts). */
export interface OwnershipPort {
  /** The memory repositories waiting for `account`'s choice, each named by its canonical path (as `repoAt` names it). */
  readonly waiting: (account: string) => Promise<readonly Undecided[]>
  /** The named repository when its engine waits for `account`'s choice, else null. */
  readonly waitingAt: (repo: string, account: string) => Promise<Undecided | null>
  /**
   * The canonical path of `path` when it is one of this device's memory repositories (`<memory root>/agents/<id>/repo`,
   * symlinks resolved), else null: a decision is never read from or written into any other directory.
   */
  readonly repoAt: (path: string) => Promise<string | null>
  readonly decide: (repo: string, account: string, choice: OwnershipChoice, files: number) => Promise<DecideResult>
}

export interface SyncCorePorts {
  /** This device's signed-in sync context; throws the sign-in's typed error when it cannot be built. */
  readonly context: () => Promise<SyncContext>
  readonly engineStatus: () => Promise<EngineSyncRead>
  /** The memory repositories whose working tree holds files sync keeps back by their name (#15912). */
  readonly keptBack: () => Promise<readonly KeptBackRepo[]>
  readonly ownership: OwnershipPort
  /** The root's working directory, against which a relative repo resolves. */
  readonly cwd: string
  /** Sets this device's sync trust pin for an account aside (memory-core device-retire.ts, #12280); a missing pin is a no-op. */
  readonly retiring: (account: string) => Promise<void>
  /**
   * The terminal check of security design 5.2, steps 1 to 3, for this process (terminal-check/check.ts). The CLI's port
   * applies the rollout hold of section 10 (terminal-hold.ts) on top; an SDK root's port is the check alone.
   */
  readonly terminal: () => Promise<TerminalAdmission>
  readonly recovery: RecoveryPort
  readonly enabling: EnablePort
  readonly approving: Approving
  /** The account's members as this device's verified chain names them (#15647); the chain walk from its pin by default. */
  readonly members?: AccountMembers
}

export const memoryRepoAt = async (memoryRoot: string, path: string): Promise<string | null> => {
  const [agents, canonical] = await Promise.all([
    realpath(join(memoryRoot, AGENTS_DIRNAME)).catch(() => null),
    realpath(path).catch(() => null),
  ])
  if (agents === null || canonical === null || !memoryRepoWithin(agents, canonical)) return null
  return (await spelledOnDisk(agents, canonical)) ? canonical : null
}

// Windows and macOS volumes are case-insensitive by default, so containment is judged case-folded there; Linux is not.
const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin"

/**
 * Whether `canonical` is `<agents>/<id>/repo`, both already realpaths: decided on path segments under the platform's own
 * rules (case-folded where volumes are case-insensitive; on Windows a path on another drive or share comes back
 * absolute and is refused), never on a string prefix, so `<agents>2/...` and `<agents>/<id>/repo2` are not inside.
 */
export const memoryRepoWithin = (
  agents: string,
  canonical: string,
  p: typeof path = path,
  foldCase: boolean = FOLDS_CASE,
): boolean => {
  const fold = (name: string) => (foldCase ? name.toLowerCase() : name)
  const fromAgents = p.relative(fold(agents), fold(canonical))
  if (p.isAbsolute(fromAgents)) return false
  const [id, repo, ...deeper] = fromAgents.split(p.sep)
  return deeper.length === 0 && id !== undefined && id !== "" && id !== ".." && repo === fold(REPO_DIRNAME)
}

// The answer is the repository's one on-disk spelling, whatever realpath does with case on this volume: the agents part
// is exactly the agents realpath, <id> is an entry of that directory as listed, and the last segment is exactly `repo`.
// A spelling in another case that realpath did not canonicalise is refused rather than answered as a second name.
async function spelledOnDisk(agents: string, canonical: string): Promise<boolean> {
  const repoDir = path.dirname(canonical)
  if (path.basename(canonical) !== REPO_DIRNAME || path.dirname(repoDir) !== agents) return false
  const ids = await readdir(agents).catch(() => [] as string[])
  return ids.includes(path.basename(repoDir))
}

const samePlace = (a: string, b: string): boolean => path.relative(a, b) === ""

// A repository's .git is in place when it is absent (nothing there to follow) or its own realpath: a symlink there could
// lead a decision file anywhere.
async function gitDirInPlace(repo: string): Promise<boolean> {
  const gitDir = join(repo, ".git")
  const entry = await lstat(gitDir).catch(() => null)
  if (entry === null) return true
  const real = await realpath(gitDir).catch(() => null)
  return real !== null && samePlace(real, gitDir)
}

/**
 * The memory repository at `path` by its canonical path, with the check every read and write of its notice and decision
 * files re-runs at the point of use (atomic.ts `ConfirmPlace`): it is still that memory repository, symlinks resolved,
 * and its .git is still in place. Null when `path` is not one of this device's memory repositories now.
 */
async function placedRepo(memoryRoot: string, path: string) {
  const repo = await memoryRepoAt(memoryRoot, path)
  if (repo === null || !(await gitDirInPlace(repo))) return null
  const confirm = async () => {
    const still = await memoryRepoAt(memoryRoot, repo)
    if (still === null || !samePlace(still, repo) || !(await gitDirInPlace(repo))) throw new MovedDuringUse()
  }
  return { repo, confirm }
}

async function placedOrMoved(memoryRoot: string, repo: string) {
  const placed = await placedRepo(memoryRoot, repo)
  if (placed === null) throw new MovedDuringUse()
  return placed
}

export const deviceRetiring =
  (env: Readonly<Record<string, string | undefined>>, cwd: string): SyncCorePorts["retiring"] =>
  (account) =>
    retireSyncDevice({ pinDir: syncPinDir(resolveMemoryRoot({ ...env }, cwd)), account })

export const deviceOwnership = (memoryRoot: string): OwnershipPort => ({
  repoAt: async (path) => (await placedRepo(memoryRoot, path))?.repo ?? null,
  // Every answer names a repository by the one spelling `repoAt` gives it, so the scan's own `<memory root>/agents/<id>/repo`
  // spelling (a Windows 8.3 short path, a symlinked root) never reaches an answer, and a scanned entry that is not one of
  // this device's memory repositories is skipped, as a named one is refused.
  waiting: (account) => listUndecided(memoryRoot, account, (repo) => placedRepo(memoryRoot, repo)),
  waitingAt: async (repo, account) => {
    const placed = await placedOrMoved(memoryRoot, repo)
    const notice = await readUndecided(join(placed.repo, ".git"), placed.confirm)
    return notice?.account === account ? { repo: placed.repo, notice } : null
  },
  decide: async (repo, account, choice, files) => {
    const placed = await placedOrMoved(memoryRoot, repo)
    return decideOwnership(join(placed.repo, ".git"), account, choice, files, placed.confirm)
  },
})

// sync.status (#14435): a read-only report of this device's memory sync. It reads the signed-in context, the local pin and
// switch, the account's devices and pending joins, and whether an engine runs. It writes no sync state (the shared
// sign-in context may still refresh the credential, as every signed-in command does), and every field is an id, a flag,
// a time or a count, never key material. Each section reports its own failure.
type Section<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: string }

interface StatusDevice {
  readonly id: string
  readonly name: string
  /** Whether the device takes part in the account's memory sync, as this device can prove it (#15647). */
  readonly sync: RowSync
  /** True only for `sync: "syncing"`, false for `off` and `not_member`; absent when `unknown`. */
  readonly syncing?: boolean
  readonly lastSeenAt?: string
  readonly current: boolean
}

export interface SyncStatusReport {
  readonly account: string
  readonly deviceId: string
  readonly device: Section<{ readonly joined: boolean; readonly switch: "on" | "off" }>
  readonly devices: Section<{ readonly list: readonly StatusDevice[] }>
  readonly pending: Section<{
    readonly list: ReadonlyArray<{ readonly id: string; readonly expiresAt: string; readonly answered: boolean }>
  }>
  readonly engine: EngineSyncRead
  /**
   * Files this device never syncs because of their name, per memory repository, each with its rule and that rule's
   * sentence; a repository whose names are not checked yet is listed with why, never left out as if it were clean.
   */
  readonly keptBack: Section<{
    readonly list: ReadonlyArray<
      | {
          readonly repo: string
          readonly checked: true
          readonly files: ReadonlyArray<{ readonly path: string; readonly rule: KeptBackRule; readonly reason: string }>
        }
      | { readonly repo: string; readonly checked: false; readonly why: KeptBackUnchecked; readonly reason: string }
    >
  }>
}

// A section's reason is product text: the account service's and the sign-in's own errors keep their message, and any
// other exception is named generically, so a lower layer's text never reaches the report (first-party design 4.5).
const failed = (error: unknown): { readonly ok: false; readonly reason: string } => ({
  ok: false,
  reason: error instanceof SignInError || error instanceof AccountHttpError ? error.message : "the read failed",
})

async function readDevice(context: SyncContext): Promise<SyncStatusReport["device"]> {
  const files = context.files ?? syncPinFiles(context.pinDir)
  try {
    const [joined, off] = await Promise.all([
      files.joined(context.account),
      files.isOff(context.account, context.serviceDeviceId),
    ])
    return { ok: true, joined, switch: off ? "off" : "on" }
  } catch (error) {
    return failed(error)
  }
}

async function readDevices(
  context: SyncContext,
  own: Promise<SyncStatusReport["device"]>,
  members: AccountMembers,
): Promise<SyncStatusReport["devices"]> {
  if (context.listDevices === undefined) return { ok: false, reason: "this sign-in cannot list devices" }
  try {
    const [listed, device, memberIds] = await Promise.all([context.listDevices(), own, members(context)])
    const ownState = device.ok ? { joined: device.joined, switch: device.switch } : undefined
    const list = listed.map((row): StatusDevice => {
      const current = row.current === true || row.id === context.serviceDeviceId
      const sync = rowSync({ ...row, current }, ownState, memberIds)
      return {
        id: row.id,
        name: row.name,
        sync,
        ...(sync === "unknown" ? {} : { syncing: sync === "syncing" }),
        ...(row.lastSeenAt === undefined ? {} : { lastSeenAt: row.lastSeenAt }),
        current,
      }
    })
    return { ok: true, list }
  } catch (error) {
    return failed(error)
  }
}

async function readPending(context: SyncContext): Promise<SyncStatusReport["pending"]> {
  try {
    const list = (await context.pairing.listPending()).map((row) => ({
      id: row.id,
      expiresAt: new Date(row.expires_at).toISOString(),
      answered: row.answer !== null,
    }))
    return { ok: true, list }
  } catch (error) {
    return failed(error)
  }
}

async function readKeptBack(ports: Pick<SyncCorePorts, "keptBack">): Promise<SyncStatusReport["keptBack"]> {
  try {
    const list = (await ports.keptBack()).map((kept) =>
      kept.checked
        ? {
            repo: kept.repo,
            checked: true as const,
            files: kept.files.map(({ path, rule }) => ({ path, rule, reason: keptBackReason(rule) })),
          }
        : { repo: kept.repo, checked: false as const, why: kept.why, reason: keptBackUncheckedReason(kept.why) },
    )
    return { ok: true, list }
  } catch (error) {
    return failed(error)
  }
}

async function collectSyncStatus(context: SyncContext, ports: SyncCorePorts): Promise<SyncStatusReport> {
  const own = readDevice(context)
  const [device, devices, pending, engineRead, keptBack] = await Promise.all([
    own,
    readDevices(context, own, ports.members ?? accountMembers),
    readPending(context),
    ports.engineStatus(),
    readKeptBack(ports),
  ])
  return {
    account: context.account,
    deviceId: context.serviceDeviceId,
    device,
    devices,
    pending,
    engine: engineRead,
    keptBack,
  }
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
  error: {
    code,
    message,
    next_action: OMO_CODE_REGISTRY[code].next_action,
    ...(details === undefined ? {} : { details }),
  },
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
  if (error instanceof MovedDuringUse) return notAMemoryRepository()
  if (error instanceof ApiRefusal) return fail("service_refused", error.message, { code: error.code })
  if (error instanceof RequestFailure) return fail("service_unreachable", error.message)
  if (error instanceof SignInError) return fail("signed_out", error.message)
  if (error instanceof AccountHttpError)
    return fail(error.status >= 500 ? "service_unreachable" : "service_refused", error.message, { code: error.code })
  return fail("internal_error", UNEXPECTED)
}

// The answer, or the caller's signal or deadline first: a read raced on its answer keeps running until it settles and
// its late result is dropped.
async function answered<T>(signal: AbortSignal | undefined, run: () => Promise<Answer<T>>): Promise<Answer<T>> {
  if (signal?.aborted === true) return stopped(signal)
  const answer = run().catch((error: unknown) => failure(error, signal))
  if (signal === undefined) return answer
  return Promise.race([
    answer,
    new Promise<Answer<T>>((resolve) =>
      signal.addEventListener("abort", () => resolve(stopped(signal)), { once: true }),
    ),
  ])
}

// The 'phrase' line (security design 4.2): a person, only where the 5.2 check admits the terminal; otherwise refused before
// anything secret exists. A check that throws admits nothing and answers without the exception's text.
export type TerminalAdmission = { readonly admitted: true } | Refused

async function admitted(ports: SyncCorePorts): Promise<OmoFailure | null> {
  let terminal: TerminalAdmission
  try {
    terminal = await ports.terminal()
  } catch (error) {
    return failure(error, undefined)
  }
  if (terminal.admitted) return null
  return fail("sender_not_allowed", "This needs you at a terminal this device admits.", {
    reason: terminal.reason,
    step: terminal.step,
    ...(terminal.holder_class === undefined ? {} : { holder_class: terminal.holder_class }),
  })
}

// A refusal with this call's own next step for the person, where the registry's text would be generic.
const refuse = (
  code: keyof typeof OMO_CODE_REGISTRY,
  message: string,
  next_action: string,
  details?: Readonly<Record<string, unknown>>,
): OmoFailure => ({
  kind: "error",
  error: { code, message, next_action, ...(details === undefined ? {} : { details }) },
})

export type SyncOffReason = "signed_out" | "network" | "server_refused" | "read_failed"

// Why a recovered device's sync switches failed, as a closed class: an error's own text can carry the server's, and a
// custody answer never depends on how an error class writes its message.
const syncOffReason = (error: unknown): SyncOffReason => {
  if (error instanceof SignInError) return "signed_out"
  if (error instanceof RequestFailure) return "network"
  if (error instanceof AccountHttpError) return error.status >= 500 ? "network" : "server_refused"
  if (error instanceof ApiRefusal) return "server_refused"
  return "read_failed"
}

function recovered({ outcome, switchError, heldWrites }: RecoveryResult): Answer<{
  readonly recovered: true
  readonly sync: "on" | "off"
  readonly writable: boolean
  readonly sync_reason?: SyncOffReason
}> {
  if (outcome.ok) {
    // #15423: a read-only join keeps its write hold, so sync stays off until a re-run finishes the rotation.
    if (outcome.state === "joined-read-only") return ok({ recovered: true, sync: "off", writable: false })
    if (outcome.sync === "on") return ok({ recovered: true, sync: "on", writable: true })
    return ok({ recovered: true, sync: "off", writable: true, sync_reason: syncOffReason(switchError) })
  }
  // Every refusal names the engine's own reason (a closed union) in details.recovery, so a renderer keeps #15424's one
  // cause-and-next-step line per reason; a write hold on record is flagged, never described from its contents.
  const engine = { recovery: outcome.reason, ...(heldWrites === true ? { held_writes: true } : {}) }
  switch (outcome.reason) {
    case "cancelled":
      return refuse(
        "cancelled",
        "Recovery was cancelled. Nothing changed.",
        "Call sync.recover again when you are ready.",
        engine,
      )
    case "no-recovery-key":
      return refuse(
        "not_found",
        "This account has no recovery phrase.",
        "Recover with your passkey in the OmO desktop app, or approve this device from one that already syncs (sync.enable here, sync.approve there).",
        { reason: "no_recovery_phrase", ...engine },
      )
    case "already-member":
      return refuse(
        "conflict",
        "This device is already part of your memory sync; recovering does not apply.",
        "Call sync.enable instead of recovering.",
        { reason: "already_member", ...engine },
      )
    case "history-incomplete":
      return refuse(
        "conflict",
        "That recovery phrase matches none this account enrolled. Nothing was stored.",
        "Check that it is this account's phrase and call sync.recover again, or approve this device from one that already syncs.",
        { reason: "history_incomplete", ...engine },
      )
    default:
      return fail("service_refused", "Recovery did not complete. Nothing secret was stored.", engine)
  }
}

type History = "unchanged" | "created" | "changed" | "unchecked"

// The join engine's refusals (join.ts), as closed classes with fixed sentences: an unknown reason is never echoed.
const JOIN_REFUSALS: Readonly<Record<string, { readonly reason: string; readonly sentence: string }>> = {
  "the approval does not match this device's ceremony": {
    reason: "ceremony_mismatch",
    sentence: "the approval does not match this device's ceremony",
  },
  "the approval admits this device without a key it can open": {
    reason: "no_openable_key",
    sentence: "the approval admits this device without a key it can open",
  },
}

function joinRefused(engineReason: string): OmoFailure {
  const known = JOIN_REFUSALS[engineReason]
  return refuse(
    "approval_denied",
    `This device did not join: ${known?.sentence ?? "the approval was not accepted"}.`,
    "Call sync.enable again.",
    { reason: known?.reason ?? "refused" },
  )
}

// The root check's errno code, as a closed class (trust-pin.ts reports an identifier-shaped code or "unknown").
const checkReason = (code: string): "permission_denied" | "read_failed" =>
  code === "EACCES" || code === "EPERM" ? "permission_denied" : "read_failed"

function enabled(run: EnableRun): Answer<{
  readonly enabled: true
  readonly history: History
  readonly check_reason?: "permission_denied" | "read_failed"
}> {
  switch (run.stage) {
    case "joined": {
      const { rootChanged, rootCheck } = run.notice
      if (rootCheck !== undefined)
        return ok({ enabled: true, history: "unchecked", check_reason: checkReason(rootCheck.reason) })
      if (rootChanged === true) return ok({ enabled: true, history: run.via === "genesis" ? "created" : "changed" })
      return ok({ enabled: true, history: "unchanged" })
    }
    case "notice_declined":
      return refuse(
        "cancelled",
        "The notice was not confirmed, so nothing changed.",
        "Call sync.enable again and confirm the notice at the terminal.",
        { reason: "notice_not_confirmed" },
      )
    case "join":
      return run.outcome.kind === "expired"
        ? refuse(
            "approval_expired",
            "The request expired before another device approved it.",
            "Call sync.enable again, then approve this device from one that already syncs.",
          )
        : joinRefused(run.outcome.reason)
    case "enable":
      switch (run.outcome.kind) {
        case "cancelled":
          return refuse(
            "cancelled",
            "Turning on memory sync was cancelled. Nothing was saved.",
            "Call sync.enable again when you are ready.",
          )
        case "in_progress":
          return refuse(
            "conflict",
            "Another OmO window or terminal on this device is in the middle of a recovery setup.",
            "Finish or cancel it there, then call sync.enable again.",
            { reason: "ceremony_in_progress" },
          )
        case "phrase_unavailable":
          return refuse(
            "conflict",
            "This device cannot create the recovery phrase this account needs.",
            run.outcome.devices !== undefined && run.outcome.devices.length > 0
              ? "Update the devices in details.devices to the current OmO version first, then call sync.enable again."
              : "Set up memory sync in the OmO desktop app.",
            {
              reason: "phrase_unavailable",
              phrase_reason: run.outcome.reason,
              ...(run.outcome.devices === undefined
                ? {}
                : { devices: run.outcome.devices.map((device) => device.label) }),
            },
          )
        default:
          return refuse(
            "conflict",
            "Recovery setup is not available here.",
            "Set up memory sync in the OmO desktop app.",
            { reason: "creation_unavailable" },
          )
      }
  }
}

const notAMemoryRepository = (): OmoFailure =>
  fail("not_found", "That path is not one of this device's memory repositories. Nothing was recorded.")

const candidatesOf = (waiting: readonly Undecided[]) =>
  waiting.map(({ repo, notice }) => ({ repo, files: notice.files }))

/** The one repository a choice is for: the named one, else the only one waiting for the account. */
async function target(
  ports: SyncCorePorts,
  account: string,
  repo: string | undefined,
): Promise<{ readonly repo: string } | OmoFailure> {
  if (repo !== undefined) {
    const named = await ports.ownership.repoAt(resolve(ports.cwd, repo))
    return named === null ? notAMemoryRepository() : { repo: named }
  }
  const waiting = await ports.ownership.waiting(account)
  const [only, ...more] = waiting
  if (only === undefined) return fail("not_found", "No memory on this device is waiting for this choice.")
  if (more.length > 0)
    return fail("ambiguous_target", "More than one memory is waiting for this choice; name one with repo.", {
      candidates: candidatesOf(waiting),
    })
  return { repo: only.repo }
}

// A use the terminal check refused: the person learns why, and on a platform where the check admits no terminal yet
// (Windows; macOS until its identity reader lands) that use is unavailable there, not that they did something wrong.
// A holder the list does not admit (an unlisted emulator, a multiplexer, a remote login) learns which terminals do (the
// security owner's ruling on #15644): the admitted emulators of each platform, or the desktop app.
const ADMITTED_TERMINALS = runItInAnAdmittedTerminal("omo sync ownership use")

function terminalRefused(terminal: Refused): OmoFailure {
  const unsupported = terminal.reason === "platform_unsupported"
  return {
    kind: "error",
    error: {
      code: "sender_not_allowed",
      message: unsupported
        ? "Using this memory with your account is not available on this platform yet: the terminal check admits no terminal here."
        : "Using this memory with your account needs you at a terminal this device admits.",
      next_action: unsupported
        ? "Leave this memory waiting until a later OmO version supports this platform, or set it aside with sync.ownership.setAside."
        : terminal.reason === "holder_unlisted"
          ? ADMITTED_TERMINALS
          : "Run omo sync ownership use yourself, in a terminal on this device and outside any agent session.",
      details: {
        reason: terminal.reason,
        step: terminal.step,
        ...(terminal.holder_class === undefined ? {} : { holder_class: terminal.holder_class }),
      },
    },
  }
}

function recorded(
  result: DecideResult,
  choice: OwnershipChoice,
  repo: string,
): Answer<{ readonly recorded: OwnershipChoice; readonly repo: string }> {
  switch (result.kind) {
    case "recorded":
      return ok({ recorded: choice, repo })
    case "not_undecided":
      return fail("not_found", "This memory is not waiting for this choice. Nothing was recorded.")
    case "other_account":
      return fail(
        "account_mismatch",
        "This memory is waiting for another account, not the one signed in. Nothing was recorded.",
        {
          account: result.account,
        },
      )
    case "changed":
      return fail(
        "count_changed",
        `The memory changed since it was counted (now ${result.files} files). Nothing was recorded.`,
        {
          files: result.files,
        },
      )
  }
}

async function decided(
  ports: SyncCorePorts,
  signal: AbortSignal | undefined,
  repo: string | undefined,
  choice: OwnershipChoice,
  files: number,
): Promise<Answer<{ readonly recorded: OwnershipChoice; readonly repo: string }>> {
  const context = await answered(signal, async () => ok(await ports.context()))
  if (context.kind === "error") return context
  if (signal?.aborted === true) return stopped(signal)
  try {
    const chosen = await target(ports, context.value.account, repo)
    if ("kind" in chosen) return chosen
    return recorded(
      await ports.ownership.decide(chosen.repo, context.value.account, choice, files),
      choice,
      chosen.repo,
    )
  } catch (error) {
    return failure(error, undefined)
  }
}

export type SyncCore = Required<
  Pick<
    NamespaceCore<"sync">,
    | "status"
    | "disable"
    | "recover"
    | "enable"
    | "approve"
    | "confirmApproval"
    | "retirePin"
    | "ownership.list"
    | "ownership.setAside"
    | "ownership.use"
  >
>

export function createSyncCore(ports: SyncCorePorts): SyncCore {
  const approvals = createApprovalBook(ports.approving)
  return {
    // The approving half of the pairing ceremony, split where the person compares the codes (sync-approve.ts).
    approve: async (input, options) => {
      const signal = waitSignal(options)
      const context = await answered(signal, async () => ok(await ports.context()))
      if (context.kind === "error") return context
      return answered(signal, async () => {
        const pending = await context.value.pairing.listPending()
        const chosen = pendingTarget(pending, input?.id)
        if (!("kind" in chosen)) return approvals.start(context.value, chosen.id, chosen.expires_at, signal)
        // A device whose approval this root holds is answered on the service, so it no longer reads as waiting: name it
        // where the refusal would otherwise say nothing waits, and keep every other refusal (ambiguous_target) as it is.
        const held = pending.find(
          (row) => approvals.holding(row.id) && (input?.id === undefined || row.id === input.id),
        )
        return held !== undefined && chosen.error.code === "not_found" ? approvalInProgress(held.id) : chosen
      })
    },
    // Accepting is the person's code comparison, the only guard against a pairing in the middle, so it needs the 5.2
    // terminal check (as enable, recover and ownership.use do), taken before the token is spent; a decline needs none.
    confirmApproval: async ({ token, accept }, options) => {
      if (accept) {
        const refused = await admitted(ports)
        if (refused !== null) return refused
      }
      const signal = waitSignal(options)
      if (signal?.aborted === true) return stopped(signal)
      try {
        return await approvals.confirm(token, accept)
      } catch (error) {
        return failure(error, undefined)
      }
    },
    // Security design 5.1 and 5.2: the terminal check runs before the signed-in context, confirm, the join request or
    // any phrase prompt; the phrase and its void notice stay on the terminal (the enabling port's), never the caller.
    enable: async ({ onCode, confirm }, options) => {
      const refused = await admitted(ports)
      if (refused !== null) return refused
      const signal = waitSignal(options)
      const context = await answered(signal, async () => ok(await ports.context()))
      if (context.kind === "error") return context
      const account = (await context.value.accountEmail?.().catch(() => undefined)) ?? context.value.account
      if (!(await confirm({ account })))
        return refuse(
          "cancelled",
          "Turning on memory sync was cancelled. Nothing was saved.",
          "Call sync.enable again when you are ready.",
        )
      if (signal?.aborted === true) return stopped(signal)
      try {
        return enabled(await ports.enabling(context.value, async (code) => void (await onCode(code))))
      } catch (error) {
        return failure(error, undefined)
      }
    },
    // Security design 5.1 and 5.2: the terminal check runs before the signed-in context, confirm or the phrase terminal;
    // the phrase is typed at that terminal (the recovery port's), never passed in or answered.
    recover: async ({ confirm }, options) => {
      const refused = await admitted(ports)
      if (refused !== null) return refused
      const signal = waitSignal(options)
      const context = await answered(signal, async () => ok(await ports.context()))
      if (context.kind === "error") return context
      const account = (await context.value.accountEmail?.().catch(() => undefined)) ?? context.value.account
      if (!(await confirm({ account }))) return fail("cancelled", "Recovery was cancelled. Nothing changed.")
      if (signal?.aborted === true) return stopped(signal)
      try {
        return recovered(await ports.recovery(context.value))
      } catch (error) {
        return failure(error, undefined)
      }
    },
    status: (_input, options) => {
      const signal = waitSignal(options)
      return answered(signal, async () => ok(await collectSyncStatus(await ports.context(), ports)))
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
    "ownership.list": (input, options) => {
      const repo = input?.repo
      const signal = waitSignal(options)
      return answered(signal, async () => {
        const { account } = await ports.context()
        if (repo === undefined) return ok({ waiting: candidatesOf(await ports.ownership.waiting(account)) })
        const canonical = await ports.ownership.repoAt(resolve(ports.cwd, repo))
        if (canonical === null) return notAMemoryRepository()
        const named = await ports.ownership.waitingAt(canonical, account)
        return ok({ waiting: named === null ? [] : candidatesOf([named]) })
      })
    },
    // The desktop's discard of its own sealed session (#12280): no signed-in context is read, a missing pin answers retired
    // as well, and once the pin is being set aside the call runs to its real outcome.
    retirePin: async ({ account }, options) => {
      const signal = waitSignal(options)
      if (signal?.aborted === true) return stopped(signal)
      try {
        await ports.retiring(account)
        return ok({ retired: true as const })
      } catch (error) {
        return failure(error, undefined)
      }
    },
    "ownership.setAside": (input, options) => decided(ports, waitSignal(options), input?.repo, "set_aside", 0),
    "ownership.use": async ({ repo, files }, options) => {
      // Using this memory uploads it across an account boundary: the principal line admits a person only on an admitted
      // terminal (security design 4.2 and 5.2, steps 1 to 3), checked before the context, the listing or any notice is read.
      // A check that throws (an unreadable process entry, a terminal ioctl) admits nothing: it answers a typed failure
      // without the exception's text, and nothing is read.
      let terminal: TerminalAdmission
      try {
        terminal = await ports.terminal()
      } catch (error) {
        return failure(error, undefined)
      }
      if (!terminal.admitted) return terminalRefused(terminal)
      return decided(ports, waitSignal(options), repo, "use", files)
    },
  }
}

export const deviceSyncCore = (root: CoreContext): SyncCore => {
  const memoryRoot = resolveMemoryRoot({ ...root.env }, root.cwd)
  const ownership = deviceOwnership(memoryRoot)
  return createSyncCore({
    context: () => signedInSyncContext({ env: { ...root.env }, cwd: root.cwd }),
    engineStatus: async () =>
      (await loadPluginAccountRuntime()).readEngineSyncStatus(root.env, canonicalAgentDir({ ...root.env })),
    keptBack: deviceKeptBack(memoryRoot, ownership.repoAt),
    ownership,
    cwd: root.cwd,
    retiring: deviceRetiring(root.env, root.cwd),
    terminal: async () => classifyTerminal(await realTerminalPorts(root.env), TERMINAL_HOSTS),
    recovery: deviceRecovery(),
    enabling: deviceEnable({ clock: systemClock }),
    approving: deviceApprove(systemClock),
  })
}
