import type { CredentialStore } from "@oh-my-opencode/account-core"
import type { StorePort } from "@oh-my-opencode/account-core/calls/store"
import type { CustodyCapability, CustodyLog, CustodyPrincipal } from "@oh-my-opencode/account-core/calls/custody-log"
import type { AccountAccess } from "../access"
import { failure } from "../access-failure"
import { type OmoResult, refused } from "../result"
import type { OmoPrincipal, RootCallKey } from "../contract"
import type { OmoFailure } from "../contract"
import type { AccountRuntime } from "./account-runtime-file"
import type { CustodyRuntime } from "./custody-runtime-file"
import type { MemberOf, NamespaceServing } from "./members"

// The account calls of first-party design 6.4 that slice A1b serves on the root, each over its one body in the account
// core. Every call answers desktop_sign_in under a desktop launch first (security design 4.2); the principal refusals of
// 4.2 are answered at the root boundary before a call runs (authority.ts). The call bodies (account-members.ts) and the
// custody log load on the first call that needs them, so neither sits on the SDK runtime's static import path (the P1b
// cold-import decision, #14950): a call the boundary refuses writes its one record and never loads the bodies.

// The root calls that bear custody (security design 8.2), each with the capability its records name.
const CUSTODY_CALLS: Partial<Record<RootCallKey, CustodyCapability>> = {
  "account.signIn": "account.signIn",
  "account.signOut": "account.signOut",
  "account.forget": "account.forget",
  "account.store.enable": "account.store.enable",
  "account.store.disable": "account.store.disable",
  "account.adopt": "account.adopt",
  "account.credentials.handOver": "account.credentials.handOver",
  "devices.revoke": "devices.revoke",
}

const ACCOUNT_CALLS = [
  "account.signOut",
  "account.forget",
  "account.show",
  "account.store.status",
  "account.store.enable",
  "account.store.disable",
  "account.adopt",
] as const satisfies readonly RootCallKey[]

function principalId(principal: OmoPrincipal): string {
  switch (principal.kind) {
    case "person":
    case "script":
      return "uid" in principal ? String(principal.uid) : principal.sid
    case "session":
      return principal.session_id
    case "connector":
      return principal.binding
    case "service":
      return "service"
  }
}

/** The custody log the account runtime file opens (design amendment 36); a file that cannot load writes no record. */
export const fileCustodyLog =
  (accountFile: () => Promise<AccountRuntime | OmoFailure>) =>
  async (principal: CustodyPrincipal): Promise<CustodyLog> => {
    const file = await accountFile()
    if ("kind" in file) throw new Error("the account runtime file could not be loaded")
    return file.openCustodyLog(principal)
  }

/**
 * This root's custody log: the account home's own, its principal the root's; the log itself loads on its first record.
 * A load that fails writes no record and says so (the call answers with its audit-unavailable note, a boundary refusal
 * still answers), and is not kept: the next record loads again. `load` is the real loader unless a test passes its own.
 */
export function rootCustodyLog(
  principal: OmoPrincipal,
  load: (principal: CustodyPrincipal) => Promise<CustodyLog>,
): CustodyLog {
  let log: Promise<CustodyLog> | undefined
  const loaded = () =>
    (log ??= load({ kind: principal.kind, id: principalId(principal) }).catch((error: unknown) => {
      log = undefined
      throw error
    }))
  return {
    begin: async (capability) => {
      const ready = await loaded().catch(() => undefined)
      return ready === undefined ? NO_LOG.begin(capability) : ready.begin(capability)
    },
    refused: async (capability, code) => {
      const ready = await loaded().catch(() => undefined)
      return ready === undefined ? false : ready.refused(capability, code)
    },
  }
}

export const NO_LOG: CustodyLog = {
  begin: async () => ({ recorded: false, end: async () => false }),
  refused: async () => false,
}

/** The desktop-launch refusal of every account call, recorded for a custody-bearing one. */
export async function launchBlocked(
  access: AccountAccess,
  custody: CustodyLog,
  capability?: CustodyCapability,
): Promise<OmoResult<never> | undefined> {
  const blocked = access.blockedReason()
  if (blocked?.kind === "error" && capability !== undefined)
    await custody.refused(capability, blocked.error.code).catch(() => false)
  return blocked
}

export type AccountNamespaceOptions = {
  readonly custody: CustodyLog
  readonly access: AccountAccess
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly store?: StorePort
  /** How the call bodies load: the root's one account runtime file loader (design amendment 36), or a test's own. */
  readonly load: () => Promise<AccountRuntime | OmoFailure>
  /** How the hand-over loads: the root's custody runtime file loader (slice A1d), or a test's own. */
  readonly loadCustody: () => Promise<CustodyRuntime | OmoFailure>
}

// A load that fails answers this, never the loader's own words or a module path (security design 6).
const UNLOADED = refused<never>(
  "internal_error",
  "the account calls could not be loaded",
  "retry; report it if it repeats",
)

export function accountNamespace(options: AccountNamespaceOptions): NamespaceServing {
  const { load } = options
  let bodies: Promise<NamespaceServing["members"] | OmoFailure> | undefined
  // A failed load is not kept: the next call tries again. The runtime file's own refusal reaches the caller as it is.
  const loaded = () =>
    (bodies ??= load().then(
      (file) => {
        if ("kind" in file) {
          bodies = undefined
          return file
        }
        return file.accountMembers(options)
      },
      (error: unknown) => {
        bodies = undefined
        throw error
      },
    ))
  const members = Object.fromEntries(
    ACCOUNT_CALLS.map((key) => [
      key,
      async (...args: unknown[]) => {
        const loadedMembers = await loaded().catch(() => undefined)
        if (loadedMembers === undefined) return UNLOADED
        if ("kind" in loadedMembers) return loadedMembers
        const member = loadedMembers[key] as (...inner: unknown[]) => unknown
        return member(...args)
      },
    ]),
  ) as { [Key in (typeof ACCOUNT_CALLS)[number]]: MemberOf<Key> }
  // The hand-over and its terminal check load only once the boundary has admitted the principal and no desktop launch
  // refuses it, so a call refused earlier never loads either (security design 5.2).
  const custodyFile = options.loadCustody
  const handOver: MemberOf<"account.credentials.handOver"> = async (input) => {
    const blocked = await launchBlocked(options.access, options.custody, "account.credentials.handOver")
    if (blocked !== undefined) return blocked
    const file = await custodyFile().catch(() => undefined)
    if (file === undefined) return UNLOADED
    if ("kind" in file) return file
    // The store opens only when the hand-over reads it, at step 5 after the terminal is admitted and the code confirmed
    // (security design 5.2): a caller with no admitted terminal is refused without it, and a store that cannot open
    // here (no OS credential store under node on macOS and Windows, #15784) answers inside the call, never throws.
    const open = (): Pick<CredentialStore, "read"> => options.access.store()
    const store: Pick<CredentialStore, "read"> = { read: () => open().read() }
    // A store, terminal or log that throws answers like any account call's failure: by its class, never its message.
    return file
      .custodyHandOver({ env: options.env, store, custody: options.custody, input })
      .catch((error: unknown) => failure(error))
  }
  return {
    members: { ...members, "account.credentials.handOver": handOver },
    recordRefusal: (key, code) => {
      const capability = CUSTODY_CALLS[key]
      return capability === undefined ? undefined : options.custody.refused(capability, code).then(() => undefined)
    },
  }
}
