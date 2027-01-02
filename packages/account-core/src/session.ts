import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { refuseIfLocalOnly } from "@oh-my-opencode/device-service-core/local-only"
import { notSignedInMessage } from "./calls/whoami"
import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { heldCredentialLease, withCredentialLock } from "./credential-lock"
import { signInHint } from "./accounts-gate"
import type { CredentialOwner } from "./credential-owner"
import {
  CredentialIdentityChanged,
  credentialId,
  type CredentialStore,
  CredentialStoreError,
  InvalidCredentialState,
  type LockedStore,
} from "./keystore"
import {
  ApiRefusal,
  type ChooseDevice,
  type Credentials,
  deviceListSchema,
  jsonRequest,
  parseReply,
  refusalGuidance,
  refusalMessage,
  RequestFailure,
  serviceOrigin,
  SignInError,
  tokenSchema,
} from "./protocol"
import { requestApi } from "./protocol-request"
import { RecoveryPending } from "./owned-refresh"
import { readRecoveryClock, type RecoveryClock } from "./recovery-clock"
import { eligibleLegacyAttempt, newLegacyAttempt, LOOKUP_TIMEOUT_MS } from "./refresh-attempt"
import { randomBytes } from "node:crypto"
import { accountOfCredentials, owedRevokePath, oweRevoke, settleOwedRevokes } from "./owed-revoke"
import {
  DEVICE_FIXUP_BUDGET_MS,
  type MachineIdentity,
  machineRefusalPath,
  reconcileDevice,
  thisMachine,
} from "./machine-reconcile"
import {
  clearSignedOutMarker,
  readSignedOutMarker,
  signedOutMarkerPath,
  writeSignedOutMarker,
} from "./signed-out-marker"

export class SessionEnded extends SignInError {
  constructor(
    message: string,
    readonly deviceRevoked: boolean,
    readonly code: string,
  ) {
    super(message)
  }
}

const DEVICE_REVOKING_REFUSALS = new Set(["account_deleted", "reauth_required", "device_revoked"])

/**
 * A stored principal whose private keys are about to be discarded (#12280), or a stored item that
 * could not be read when a save replaced it. The hook retires that principal's memory-sync pin; it
 * never throws, so a failure to retire never blocks the discard.
 */
export type DiscardedCredential =
  | {
      readonly kind: "credential"
      readonly deviceId: string
      readonly accountId: string | undefined
      readonly owner: CredentialOwner | undefined
      readonly cause: "refused" | "forget" | "logout" | "replaced"
    }
  | { readonly kind: "unreadable" }

export type BeforeKeysDiscarded = ((discarded: DiscardedCredential) => Promise<void>) & {
  /** Whether a sign-in that names no account should have it read from the service before its keys are discarded. */
  readonly wantsAccount?: () => Promise<boolean>
}

/**
 * This machine's device service, told about the sign-in (design D r9 sections 4-5): `adopt` gets a
 * sign-in's credential after the signed-out marker is gone, `forget` runs at every local end of a sign-in (logout on
 * every path, forget, a session the service ended). Neither ever reads the credential store, and neither throws: a
 * device service that is down or refuses never fails a sign-in or a sign-out.
 */
export type MachineDeviceState =
  | { readonly kind: "absent" }
  | { readonly kind: "held"; readonly device: { readonly id: string; readonly name: string } }
  | { readonly kind: "unknown"; readonly reason: string; readonly endpoint?: string }

export type DeviceServiceHandoff = {
  /**
   * `renew` answers a stored sign-in with a live token, null once signed out. It is asked only when a service runs and
   * the sign-in names no account, which is the one case that needs the token (#16675).
   */
  readonly adopt: (credentials: Credentials, renew?: () => Promise<Credentials | null>) => Promise<void>
  readonly forget: () => Promise<void>
  /**
   * What this machine's device service holds (#6503): `absent` only when no service runs or it holds no device;
   * `held` includes a parked device (sign_in_required); `unknown` is a service that exists but could not be read.
   */
  readonly machineDevice?: () => Promise<MachineDeviceState>
  /**
   * omo#14471: why the last `adopt` did not reach the installed device service, as the line that names the cause and the
   * step that clears it; undefined when it reached one or none is installed. `omo login` fails on it instead of saying it
   * signed in.
   */
  readonly notHanded?: () => string | undefined
}

const discardedOf = (
  credentials: Credentials,
  cause: "refused" | "forget" | "logout" | "replaced",
): DiscardedCredential => ({
  kind: "credential",
  deviceId: credentials.device.id,
  accountId: credentials.accountId,
  owner: credentials.owner,
  cause,
})

export function createSession(options: {
  readonly api: string
  readonly store: CredentialStore
  readonly home?: string
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly recoveryClock?: RecoveryClock
  /** Runs inside the credential lock immediately before a stored principal's keys are discarded. */
  readonly beforeKeysDiscarded: BeforeKeysDiscarded
  /** This machine's device service; absent, no device service is told anything. */
  readonly deviceService?: DeviceServiceHandoff
  /** The machine a refreshed device binds to and is named after (#13651); this computer unless a test says otherwise. */
  readonly machine?: MachineIdentity
  /**
   * Where a post-refresh device fix-up reports a refusal and a sign-in reports what it left undone after its credential
   * was stored (#12281); silent when absent (a TUI host must not write over its screen).
   */
  readonly log?: (line: string) => void
}) {
  const api = serviceOrigin(options.api)
  const log = options.log ?? (() => undefined)
  const deviceService = options.deviceService
  const now = options.now ?? Date.now
  const { store, signal, beforeKeysDiscarded } = options
  const markerPath = signedOutMarkerPath(options.home ?? userHomeDir(), credentialId(api))
  const owedPath = owedRevokePath(options.home ?? userHomeDir(), credentialId(api))
  // Any approval dialog happens in prepare(), before the lock: no access dialog is ever open while it is held. Inside,
  // every section first converges an interrupted migration (#11262 design 3.2, 3.4); a nested section reuses the outer one.
  // A section that commits a grant the service already issued runs to its end whatever the caller's signal says: a
  // cancelled sign-in never leaves a device the account knows and this machine does not hold.
  async function locked<T>(action: (view: LockedStore<Credentials> | null) => Promise<T>, commits = false): Promise<T> {
    const stop = commits ? undefined : signal
    stop?.throwIfAborted()
    if (heldCredentialLease(api, options.home) === undefined) await store.prepare?.()
    return withCredentialLock(
      api,
      async (lease) => {
        stop?.throwIfAborted()
        return action((await store.underLock?.(lease)) ?? null)
      },
      options.home,
    )
  }
  const request = (path: string, init: RequestInit) => requestApi(api, path, init, signal)
  /** The request that turns an approval into a granted device: once sent it is not cancelled, so its grant is kept. */
  const exchange = (path: string, init: RequestInit) => requestApi(api, path, init)
  /**
   * The account a token's sign-in belongs to; undefined when the service does not say (never blocks logout). `stop`
   * aborts the read: the session's signal unless a caller with a tighter bound (the post-refresh fix-up) names its own.
   */
  const accountOf = async (access: string, stop = signal): Promise<string | undefined> => {
    const body = await requestApi(api, "/v1/me", { headers: syncRequestHeaders(access) }, stop).catch(() => null)
    const id =
      typeof body === "object" &&
      body !== null &&
      "account" in body &&
      typeof body.account === "object" &&
      body.account !== null &&
      "id" in body.account
        ? body.account.id
        : undefined
    return typeof id === "string" && id !== "" ? id : undefined
  }
  /**
   * The account of a sign-in that names none, for a pin it earned before `omo sync` stamped the account on it (#12383):
   * asked of the service with `access` only while a live pin exists. Every discard route reads it the same way.
   */
  const unstampedAccount = async (current: Credentials, access: string): Promise<string | undefined> => {
    if (current.accountId !== undefined || current.owner !== undefined) return undefined
    if ((await beforeKeysDiscarded.wantsAccount?.()) !== true) return undefined
    // It runs under the credential lock, so it gets the fix-up's short budget, not the 30 s request timeout: a stalled
    // service keeps the pin (and the hook reports it) instead of holding up the sign-out.
    const budget = AbortSignal.timeout(options.machine?.budgetMs ?? DEVICE_FIXUP_BUDGET_MS)
    return accountOf(access, signal === undefined ? budget : AbortSignal.any([signal, budget]))
  }
  /**
   * Runs the hook for a principal whose keys are about to be discarded, naming its account when the service can. An
   * expired access token is never sent (the service refuses it, and the call would hold the credential lock): its pin stays.
   */
  async function discard(current: Credentials, cause: "refused" | "forget" | "replaced"): Promise<void> {
    const account =
      Date.parse(current.accessTokenExpiresAt) > now()
        ? await unstampedAccount(current, current.accessToken)
        : undefined
    await beforeKeysDiscarded(discardedOf(account === undefined ? current : { ...current, accountId: account }, cause))
  }
  async function refreshed(current: Credentials): Promise<Credentials> {
    const recovering = current.refreshState === "uncertain" || current.refreshAttempt !== undefined
    if (!recovering && Date.parse(current.accessTokenExpiresAt) > now() + 30_000) return current
    const expired = () =>
      new SessionEnded(
        `Refresh recovery can no longer be proved safe. ${signInHint("again")}`,
        false,
        "refresh_recovery_expired",
      )
    const clock = options.recoveryClock ?? readRecoveryClock
    const first = await clock()
    if (first === null) throw expired()
    const attempt = recovering
      ? eligibleLegacyAttempt(current.refreshAttempt, api, current, first)
      : newLegacyAttempt(api, current, first)
    if (attempt === null) throw expired()
    refuseIfLocalOnly("service-auth/session.ts refresh")
    if (!recovering) await store.write({ ...current, refreshState: "uncertain", refreshAttempt: attempt })
    const init = jsonRequest({ refreshToken: current.refreshToken })
    const headers = new Headers(init.headers)
    headers.set("Idempotency-Key", attempt.idempotencyKey)
    const check = async (operation: "rotate" | "lookup" = "lookup") => {
      if (!eligibleLegacyAttempt(attempt, api, current, await clock(), operation)) throw expired()
      signal?.throwIfAborted()
    }
    const unsupported = async (): Promise<never> => {
      await store.write({ ...current, refreshState: "uncertain", refreshAttempt: { ...attempt, state: "exhausted" } })
      throw expired()
    }
    const lookup = async () => {
      // Never send the credential to probe support. TLS authenticates the configured origin;
      // the fresh challenge rejects cached answers. requestApi refuses redirects on both calls.
      if (!api.startsWith("https://")) return unsupported()
      const path = "/v1/session/refresh-recovery"
      const challenge = randomBytes(32).toString("base64url")
      await check()
      try {
        const answer = await request(path, { ...jsonRequest({ challenge }), signal: AbortSignal.timeout(3000) })
        if (
          typeof answer !== "object" ||
          answer === null ||
          !("origin" in answer) ||
          answer.origin !== api ||
          !("challenge" in answer) ||
          answer.challenge !== challenge ||
          !("recovery" in answer) ||
          answer.recovery !== "lookup-v1"
        )
          return unsupported()
        await check()
        return parseReply(
          tokenSchema,
          await request(path, {
            ...jsonRequest({ predecessor: current.refreshToken }),
            headers,
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
          }),
        )
      } catch (error) {
        if (error instanceof SessionEnded || !(error instanceof SignInError)) throw error
        // terms_not_accepted (#16992) refuses this lookup and says nothing about the earlier send: the journal stays as
        // it is, so the same attempt resumes once the account accepts the current Terms.
        if (error instanceof ApiRefusal && error.status === 403 && error.code === "terms_not_accepted") throw error
        if (error instanceof ApiRefusal && error.status < 500 && error.status !== 429) return unsupported()
        await check()
        throw new RecoveryPending(attempt.deadline)
      }
    }
    const rotate = async () => {
      await check("rotate")
      try {
        return parseReply(tokenSchema, await request("/v1/session/refresh", { ...init, headers }))
      } catch (error) {
        if (!(error instanceof SignInError)) throw error
        if (
          error instanceof ApiRefusal &&
          error.status < 500 &&
          ["unauthorized", "account_deleted", "reauth_required", "invalid_grant", "device_revoked"].includes(error.code)
        ) {
          await discard(current, "refused")
          await store.clear()
          await deviceService?.forget()
          throw new SessionEnded(
            error.code === "reauth_required"
              ? `This session was ended because its refresh token was reused. ${signInHint("again")}`
              : refusalMessage(refusalGuidance(error.code, error.status)),
            DEVICE_REVOKING_REFUSALS.has(error.code),
            error.code,
          )
        }
        // Only the initial transmission can prove the credential was never spent. terms_not_accepted (#16992) is such a
        // proof: it holds until the account accepts the current Terms, and the same token works after that.
        if (
          (error instanceof RequestFailure && error.notSent) ||
          (error instanceof ApiRefusal && error.status === 429 && error.code === "rate_limited") ||
          (error instanceof ApiRefusal && error.status === 403 && error.code === "terms_not_accepted")
        ) {
          await store.write(current)
          throw error
        }
        return lookup()
      }
    }
    const tokens = recovering ? await lookup() : await rotate()
    const { refreshState: _state, refreshAttempt: _attempt, ...credential } = current
    const successor = { ...credential, ...tokens }
    await store.write(successor)
    return successor
  }
  /**
   * One refresh point for every caller (login, whoami, token, memory sync): after a rotation, outside the lock, the
   * device is bound to this machine and a generated label renamed (#13651). Neither ever fails the token.
   */
  async function renewed(
    read: (view: LockedStore<Credentials> | null) => Promise<Credentials | null>,
  ): Promise<Credentials | null> {
    const outcome = await locked(async (view) => {
      const current = await read(view)
      if (current === null) return null
      const next = await refreshed(current)
      return { next, rotated: next !== current }
    })
    if (outcome === null) return null
    if (outcome.rotated) await reconcile(outcome.next)
    return outcome.next
  }
  // The fix-up has one overall budget: its requests abort when it runs out, and the caller gets its token then
  // whatever is still pending, so a stalled service never holds a refreshed token back.
  async function reconcile(credentials: Credentials): Promise<void> {
    const machine = options.machine ?? thisMachine
    const budget = AbortSignal.timeout(machine.budgetMs ?? DEVICE_FIXUP_BUDGET_MS)
    const stop = signal === undefined ? budget : AbortSignal.any([signal, budget])
    const stopped = new Promise<void>((resolve) => {
      if (stop.aborted) resolve()
      else stop.addEventListener("abort", () => resolve(), { once: true })
    })
    const fixup = reconcileDevice({
      api,
      credentials,
      machine,
      nowMs: now(),
      request: (path, init) => requestApi(api, path, init, stop),
      accountOf: (access) => accountOf(access, stop),
      signal: stop,
      refusalPath: machineRefusalPath(options.home ?? userHomeDir(), credentialId(api)),
      log,
      renamed: (name) =>
        locked(async () => {
          const stored = await store.readAuthoritative()
          // The lock may come free only after the budget ran out; the caller has its token by then, so nothing is written.
          if (!stop.aborted && stored !== null && stored.device.id === credentials.device.id)
            await store.write({ ...stored, device: { ...stored.device, name } })
        }),
    })
    await Promise.race([fixup, stopped])
  }
  async function snapshot(): Promise<Credentials | null> {
    return renewed(async (view) => {
      const current = await store.read()
      if (current === null) return null
      await view?.settle()
      return current
    })
  }
  // #13265: the signed-in account's email through the session's own token; undefined when the service does not say.
  async function emailOf(access: string): Promise<string | undefined> {
    const body = await request("/v1/me", { headers: syncRequestHeaders(access) }).catch(() => null)
    const user =
      typeof body === "object" && body !== null && "user" in body ? (body as { user?: unknown }).user : undefined
    const email =
      typeof user === "object" && user !== null && "email" in user ? (user as { email?: unknown }).email : undefined
    return typeof email === "string" && email !== "" ? email : undefined
  }
  async function accessTokenImpl(expect?: (current: Credentials) => boolean): Promise<string> {
    signal?.throwIfAborted()
    const snapshot = await store.read()
    signal?.throwIfAborted()
    // Only an unjournaled token beyond the refresh path's 30s skew can avoid the writer lock.
    // Account-bound callers compare their captured keys, account and generation through `expect`.
    if (
      snapshot !== null &&
      snapshot.refreshState !== "uncertain" &&
      snapshot.refreshAttempt === undefined &&
      Date.parse(snapshot.accessTokenExpiresAt) > now() + 30_000 &&
      (expect === undefined || expect(snapshot)) &&
      // A value the keychain helper does not own yet takes the lock once, so its section can migrate it (3.3).
      !(await store.migrationPending?.())
    )
      return snapshot.accessToken
    const renewedCredentials = await renewed(async (view) => {
      const current = await store.readAuthoritative()
      if (current === null) throw new SignInError(notSignedInMessage())
      if (expect !== undefined && !expect(current)) throw new CredentialIdentityChanged()
      await view?.settle()
      return current
    })
    if (renewedCredentials === null) throw new SignInError(notSignedInMessage())
    return renewedCredentials.accessToken
  }
  return {
    request,
    exchange,
    signal,
    transaction: locked,
    async ready() {
      await store.read()
    },
    async save(value: Credentials) {
      await locked(async () => {
        let stored: Credentials | null
        try {
          stored = await store.readAuthoritative()
        } catch (error) {
          if (!(error instanceof InvalidCredentialState)) throw error
          await beforeKeysDiscarded({ kind: "unreadable" })
          stored = null
        }
        if (stored !== null && stored.device.id !== value.device.id) await discard(stored, "replaced")
        // An item nobody here can read reads as missing above; row 8b moving it aside is still a discard, reported first.
        await store.write(value, "fresh-sign-in", () => beforeKeysDiscarded({ kind: "unreadable" }))
        await clearSignedOutMarker(markerPath)
      }, true)
      // After the marker is gone, so a stale marker from an earlier sign-out cannot park this sign-in; from the value
      // in memory, never read back from the store.
      await deviceService?.adopt(value)
      // #12281: the credential is stored, so an owed revoke left unsettled is reported and never fails the sign-in.
      const unsettled = (reason: string) =>
        log(
          `A device this computer signed out of earlier is not revoked yet (${reason}). Remove it from the Devices page of your OmO account; the next omo login also tries again.`,
        )
      await settleOwedRevokes({ path: owedPath, signedIn: value, request, locked }).then(
        ({ unsent, refused, expired }) => {
          if (expired > 0)
            log(
              `${expired} device(s) this computer signed out of long ago could not be matched to any account signed in here and will no longer be retried. Remove them from the Devices page of your OmO account.`,
            )
          if (refused.length > 0)
            log(
              `The service refused to revoke a device this computer signed out of earlier (${refused.join(", ")}). Remove it from the Devices page of your OmO account; omo will not try again.`,
            )
          if (unsent > 0) unsettled("the service could not be reached")
        },
        (error: unknown) => unsettled(error instanceof Error ? error.message : String(error)),
      )
    },
    /** The marker an explicit `omo logout` left, or null; only an empty store makes it meaningful. */
    signedOutMarker: () => readSignedOutMarker(markerPath),
    clearSignedOutMarker: () => clearSignedOutMarker(markerPath),
    async update<T>(
      action: (current: Credentials | null) => Promise<T>,
      options: { readonly replaceInvalid?: boolean } = {},
    ): Promise<T> {
      return locked(async () => {
        let current: Credentials | null
        try {
          // Under the lock only a read started now is authoritative: a coalesced read may predate another writer.
          current = await store.readAuthoritative()
        } catch (error) {
          if (!options.replaceInvalid || !(error instanceof InvalidCredentialState)) throw error
          current = null
        }
        return action(current)
      })
    },
    /** The hook for a principal a caller discards inside `update` (`omo account forget --device`, `adopt --replace`). */
    discard,
    /**
     * Every sign-out retires the pin of the account it signs out of (#12308): the item is read first to name it. An item
     * that cannot be read (corrupt, or a store that fails the read) is still deleted, and once it is gone its pin is
     * reported left with one line; a delete that fails too (a locked store) discarded nothing and reports only its error.
     */
    async forget(): Promise<void> {
      await locked(async () => {
        let current: Credentials | null
        try {
          current = await store.readAuthoritative()
        } catch (error) {
          if (!(error instanceof InvalidCredentialState || error instanceof CredentialStoreError)) throw error
          await store.clear()
          await beforeKeysDiscarded({ kind: "unreadable" })
          return
        }
        if (current !== null) await discard(current, "forget")
        await store.clear()
      })
      await deviceService?.forget()
    },
    /**
     * Owner-confirmed local start-over (#13858): under the credential lock, forgets ONLY an item whose authoritative
     * state is still `refreshState === "uncertain"`, and NEVER calls `deviceService.forget()`. If another writer (such
     * as a concurrent `omo account adopt`) replaced it with a usable credential or unreadable data in the meantime,
     * leaves it intact and reports that state so the caller refuses instead of wiping it.
     */
    async forgetUncertainLocal(): Promise<
      | { readonly kind: "forgotten" }
      | { readonly kind: "absent" }
      | { readonly kind: "usable"; readonly device: { readonly id: string; readonly name: string } }
      | { readonly kind: "unreadable" }
    > {
      return locked(async () => {
        let current: Credentials | null
        try {
          current = await store.readAuthoritative()
        } catch (error) {
          if (error instanceof InvalidCredentialState) return { kind: "unreadable" }
          throw error
        }
        if (current === null) return { kind: "absent" }
        if (current.refreshState !== "uncertain") return { kind: "usable", device: current.device }
        await discard(current, "forget")
        await store.clear()
        return { kind: "forgotten" }
      })
    },
    accessSnapshot: snapshot,
    // #13265: the signed-in account's email. accessTokenImpl, not the sibling property, so the same session reads it.
    accountEmail: async (): Promise<string | undefined> => emailOf(await accessTokenImpl()),
    async logout(): Promise<boolean> {
      // Phase 1: under lock, read authoritative credential and capture it, set flags
      let current: Credentials | null = null
      let account: string | undefined
      let readSettled = false
      let storeUnavailable = false
      let revoked = false
      let phaseError: unknown = null
      try {
        current = await store.readAuthoritative()
        readSettled = true
      } catch (error) {
        if (error instanceof CredentialStoreError) {
          storeUnavailable = true
          throw error
        }
        // Corrupt/unreadable credential: remember it, skip network, still tear down below
        phaseError = error
        current = null
      }

      // Phase 2: outside lock - do network calls (refreshed, unstampedAccount, DELETE revoke)
      if (phaseError === null && current !== null) {
        if (current.refreshState === "uncertain") {
          return false
        }
        let access: string
        try {
          if (Date.parse(current.accessTokenExpiresAt) <= now()) {
            const refreshedResult = await refreshed(current)
            access = refreshedResult.accessToken
          } else {
            access = current.accessToken
          }
          // Before the revoke, while `access` still works.
          account = await unstampedAccount(current, access)
          // Outside lock: perform the revoke DELETE
          try {
            await request(`/v1/devices/${encodeURIComponent(current.device.id)}`, {
              method: "DELETE",
              headers: syncRequestHeaders(access),
            })
          } catch (revokeError) {
            // Revoke failure does not prevent local sign-out
          }
          revoked = true
        } catch (error) {
          if (error instanceof SessionEnded) {
            revoked = error.deviceRevoked
            // fall through to Phase 3 teardown
          } else if (error instanceof SignInError) {
            return false
          } else {
            throw error
          }
        }
      }

      // Phase 3: re-acquire lock - re-read stored credential, verify identity,
      // then write marker, oweRevoke, beforeKeysDiscarded, clear
      try {
        return await locked(async () => {
          // Re-read the stored credential after network calls complete
          let stored: Credentials | null = null
          try {
            stored = await store.read().catch(() => null)
          } catch {
            // store read error - continue with whatever we have
          }

          // Identity check: preserve credential written by a concurrent sign-in
          if (current !== null && stored !== null) {
            const sameIdentity =
              stored.device?.id === current.device.id &&
              stored.credentialGeneration === current.credentialGeneration
            if (!sameIdentity) {
              // Concurrent sign-in captured a different identity - preserve it
              // Don't write signed-out marker, don't owe revoke, don't clear store
              return false
            }
          }

          // Marker first: it only counts once the store is empty, so an unlocked reader never sees an empty store
          // without it, and a failed marker write leaves the credentials in place instead of half-signing-out.
          if (!storeUnavailable) {
            if (current !== null) await writeSignedOutMarker(markerPath, current.device.id)
            // #12281: an unconfirmed revoke is owed to the next sign-in here, before the keys go, so the device's
            // sync principal still leaves the account keyring through the service's rotation on revoke.
            // The owe is advice for the next sign-in: failing to record it never stops the keys from being discarded.
            if (current !== null && !revoked) {
              const device = current.device.id
              await oweRevoke(owedPath, device, accountOfCredentials(current) ?? account).then(
                (dropped) => {
                  if (dropped > 0)
                    log(
                      `${dropped} older sign-out(s) this computer could not confirm will no longer be retried. Remove those devices from the Devices page of your OmO account.`,
                    )
                },
                (error: unknown) =>
                  log(
                    `This sign-out could not be recorded for retry (${error instanceof Error ? error.message : String(error)}). Remove device ${device} from the Devices page of your OmO account.`,
                  ),
              )
            }
            // A refresh refusal inside this logout already cleared the store (and retired the pin).
            if (stored !== null)
              await beforeKeysDiscarded(
                discardedOf(
                  stored.accountId === undefined && current?.accountId !== undefined
                    ? { ...stored, accountId: current.accountId }
                    : stored,
                  "logout",
                ),
              )
            await store.clear()
          }
          return phaseError === null
        })
      } catch (error) {
        if (error instanceof SessionEnded) {
          // Phase 3: re-acquire lock - re-read stored credential, verify identity,
          // then write marker, oweRevoke, beforeKeysDiscarded, clear
          try {
            let stored: Credentials | null = null
            try {
              stored = await store.read().catch(() => null)
            } catch {
              // store read error
            }

            // Identity check: preserve credential written by a concurrent sign-in
            if (current !== null && stored !== null) {
              const sameIdentity =
                stored.device?.id === current.device.id &&
                stored.credentialGeneration === current.credentialGeneration
              if (!sameIdentity) {
                // Concurrent sign-in captured a different identity - preserve it
                return false
              }
            }

            // Marker first: it only counts once the store is empty, so an unlocked reader never sees an empty store
            // without it, and a failed marker write leaves the credentials in place instead of half-signing-out.
            if (!storeUnavailable) {
              if (current !== null) await writeSignedOutMarker(markerPath, current.device.id)
              // #12281: an unconfirmed revoke is owed to the next sign-in here, before the keys go, so the device's
              // sync principal still leaves the account keyring through the service's rotation on revoke.
              // The owe is advice for the next sign-in: failing to record it never stops the keys from being discarded.
              if (current !== null && !revoked) {
                const device = current.device.id
                await oweRevoke(owedPath, device, accountOfCredentials(current) ?? account).then(
                  (dropped) => {
                    if (dropped > 0)
                      log(
                        `${dropped} older sign-out(s) this computer could not confirm will no longer be retried. Remove those devices from the Devices page of your OmO account.`,
                      )
                  },
                  (error: unknown) =>
                    log(
                      `This sign-out could not be recorded for retry (${error instanceof Error ? error.message : String(error)}). Remove device ${device} from the Devices page of your OmO account.`,
                    ),
                )
              }
              if (stored !== null)
                await beforeKeysDiscarded(
                  discardedOf(
                    stored.accountId === undefined && current?.accountId !== undefined
                      ? { ...stored, accountId: current.accountId }
                      : stored,
                    "logout",
                  ),
                )
              await store.clear()
            }
          } catch {
            // ignore
          }
        }
        if (phaseError !== null) {
          if (phaseError instanceof SignInError) return false
          throw phaseError
        }
        if (error instanceof SignInError) return false
        throw error
      } finally {
        await deviceService?.forget()
      }
    },
    /** `expect` rejects a stored credential that is no longer the caller's captured identity before any refresh. */
    accessToken: (expect?: (current: Credentials) => boolean) => accessTokenImpl(expect),
    async removeForLimit(error: unknown, choose: ChooseDevice): Promise<boolean> {
      if (!(error instanceof ApiRefusal) || error.detail === undefined) throw error
      const headers = syncRequestHeaders(error.detail.managementToken)
      const listed = parseReply(deviceListSchema, await request("/v1/devices", { headers }))
      const devices = listed.devices.filter((device) => device.revokedAt === null)
      const chosen = await choose(devices)
      if (chosen === null) return false
      if (!devices.some((device) => device.id === chosen)) throw new SignInError("No matching device was selected.")
      await request(`/v1/devices/${encodeURIComponent(chosen)}`, { method: "DELETE", headers })
      return true
    },
  }
}
export type Session = ReturnType<typeof createSession>
