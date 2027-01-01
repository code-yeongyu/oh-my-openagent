import {
  type StorePort,
  type StoreRefusal,
  storeDisable,
  storeEnable,
  storeStatus,
  storeOf,
  storeSwitchPort,
} from "@oh-my-opencode/account-core/calls/store"
import { helperAccess } from "@oh-my-opencode/account-core/keychain-helper/darwin-backend"
import { dedicatedStoreState, signInKeychainState } from "@oh-my-opencode/account-core/keychain-helper/dedicated-store"
import type { CustodyCapability, CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import { accountAdopt } from "@oh-my-opencode/account-core/calls/adopt"
import { accountForget } from "@oh-my-opencode/account-core/calls/forget"
import { InvalidCredentialState } from "@oh-my-opencode/account-core/keystore"
import { accountShow, type SyncState } from "@oh-my-opencode/account-core/calls/show"
import { readBackgroundSetup } from "@oh-my-opencode/device-service-core"
import { deviceServiceStateDir } from "@oh-my-opencode/device-service-core/state-dir"
import { accountSignOut } from "@oh-my-opencode/account-core/calls/sign-out"
import { resolveMemoryRoot, syncPinDir } from "@oh-my-opencode/memory-core/sync-device-retire"
import { loadTrustAnchor } from "@oh-my-opencode/memory-core/sync-trust-pin-read"
import { type AccountAccess, type AccountAdoptPort, type AccountSessionPort, failure } from "../access"
import { cliDeviceServiceHandoff } from "../../../../../omo-native/device-service-handoff.ts"
import { cliSessionDeviceService } from "../../memory/device-session/cli-session"
import { readHandle } from "../account/read-handle"
import type { OmoFailure, OmoValue } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { type AccountNamespaceOptions, launchBlocked, NO_LOG } from "./account"
import type { NamespaceServing } from "./members"

// The bodies of the account calls on the root (first-party design 6.4), each over its one body in the account core.
// root/account.ts loads this module on the first account call that runs, so the calls stay off the SDK runtime's static
// import path (the P1b cold-import decision, #14950); a call the root boundary refuses never loads it.

const failed = (
  code: keyof typeof OMO_CODE_REGISTRY,
  message: string,
  details: Record<string, unknown>,
): OmoFailure => ({
  kind: "error",
  error: { code, message, next_action: OMO_CODE_REGISTRY[code].next_action, details },
})

function storeRefusal(refusal: StoreRefusal): OmoFailure {
  switch (refusal.code) {
    case "macos_only":
      return failed("unsupported", "OmO's own keychain exists on macOS only.", { reason: "macos_only" })
    case "helper_unavailable":
      return failed("credential_store_unavailable", "OmO's keychain helper is missing or failed its signature check.", {
        reason: "helper_unavailable",
      })
    // The helper's own reply never reaches the answer (security design 6): the store it was moving names the failure.
    case "switch_failed":
      return failed("credential_store_unavailable", "OmO could not move the sign-in between keychains.", {
        reason: "switch_failed",
        store: refusal.store,
        ...(refusal.reason === undefined ? {} : { login_keychain: refusal.reason }),
      })
  }
}

async function answer<Value>(
  access: AccountAccess,
  run: () => Promise<OmoValue<Value>>,
  custody?: { readonly log: CustodyLog; readonly capability: CustodyCapability },
): Promise<OmoValue<Value>> {
  const blocked = await launchBlocked(access, custody?.log ?? NO_LOG, custody?.capability)
  if (blocked !== undefined) return blocked
  try {
    return await run()
  } catch (error) {
    return failure(error)
  }
}

type Env = Readonly<Record<string, string | undefined>>

async function trustPinState(env: Env, cwd: string, account: string): Promise<SyncState> {
  const pin = await loadTrustAnchor(syncPinDir(resolveMemoryRoot(env, cwd)), account)
  if (pin.ok) return "joined"
  return pin.reason === "corrupt_pin" ? "corrupt_pin" : "not_joined"
}

const auditNote = (value: { readonly auditUnavailable?: true }) =>
  value.auditUnavailable === true ? { audit_unavailable: true as const } : {}

// This device's own CLI session also hands its forget off to the engine's device service; the handoff is built here, in
// the account runtime file, so the root never carries the device service's engine path (design amendment 36).
const accountPort = (access: AccountAccess): AccountSessionPort => {
  const port = access.account()
  return access.cliAccount && port.deviceService === undefined
    ? { ...port, deviceService: cliSessionDeviceService(() => undefined) }
    : port
}

// An adopted sign-in reaches this machine's device service the way `omo account adopt`'s does (the CLI's own handoff): only
// a service that is already running receives the keys, and none is installed or started from here.
const adoptPort = (access: AccountAccess): AccountAdoptPort => {
  const port = access.adopt()
  if (!access.cliAccount || port.deviceService !== undefined) return port
  return { ...port, deviceService: cliDeviceServiceHandoff({ api: access.origin, log: () => undefined }) }
}

export function accountMembers(options: AccountNamespaceOptions): NamespaceServing["members"] {
  const { access, custody } = options
  const logged = (capability: CustodyCapability) => ({ log: custody, capability })
  const store: StorePort =
    options.store ??
    storeSwitchPort({
      api: access.origin,
      platform: process.platform,
      state: () => dedicatedStoreState(),
      access: () => helperAccess("account.store"),
    })
  return {
    "account.adopt": (input) =>
      answer(
        access,
        async () => {
          const port = adoptPort(access)
          const adopted = await accountAdopt(
            {
              read: () => readHandle(input.credential),
              session: port.session,
              store: port.store,
              ...(port.deviceService === undefined ? {} : { deviceService: port.deviceService }),
              storage: () => storeOf(signInKeychainState()),
              custody,
            },
            input.replace === undefined ? {} : { replace: input.replace },
          )
          if (adopted.kind === "ok") {
            const { auditUnavailable: _note, ...value } = adopted.value
            return { kind: "ok", value: { ...value, ...auditNote(adopted.value) } }
          }
          switch (adopted.code) {
            case "invalid_credential":
              return failed("invalid_arguments", "The handed-over credential is not one OmO can adopt.", {
                field: "credential",
                reason: "invalid_credential",
              })
            case "conflict":
              return failed(
                "already_signed_in",
                "Another device is signed in here; pass replace: true to replace it with the handed-over one.",
                { reason: "other_device", device: adopted.device },
              )
          }
        },
        logged("account.adopt"),
      ),
    "account.signOut": () =>
      answer(
        access,
        async () => {
          const { revoked, ...note } = await accountSignOut({ session: access.account().session, custody })
          return { kind: "ok", value: { signedOut: true, revoked, ...auditNote(note) } }
        },
        logged("account.signOut"),
      ),
    "account.forget": (input) =>
      answer(
        access,
        async () => {
          const forgotten = await accountForget(
            { ...accountPort(access), custody },
            input?.device === undefined ? {} : { device: input.device },
          )
          if (forgotten.kind === "ok") return { kind: "ok", value: { forgotten: true, ...auditNote(forgotten.value) } }
          switch (forgotten.code) {
            case "empty_device":
              return failed("invalid_arguments", "device must name this device's id.", {
                field: "device",
                reason: "empty_device",
              })
            case "other_device":
              return failed(
                "invalid_arguments",
                "account.forget acts on this device only; another device is devices.revoke.",
                {
                  field: "device",
                  reason: "other_device",
                  device: forgotten.device,
                },
              )
            case "unreadable_credential":
              return failed("credential_store_unavailable", "The stored sign-in could not be read.", {
                reason: "unreadable_credential",
              })
          }
        },
        logged("account.forget"),
      ),
    "account.show": (input) =>
      answer(access, async () => {
        // show reads only this machine's store: an item it cannot parse is that store's failure, as for forget.
        const shown = await accountShow(
          {
            api: access.origin,
            store: access.store(),
            syncState: (account) => trustPinState(options.env, options.cwd, account),
          },
          input?.account === undefined ? {} : { account: input.account },
        ).catch((error: unknown) => {
          if (error instanceof InvalidCredentialState) return "unreadable" as const
          throw error
        })
        if (shown === "unreadable")
          return failed("credential_store_unavailable", "The stored sign-in could not be read.", {
            reason: "unreadable_credential",
          })
        if (shown.kind !== "ok")
          return failed("invalid_arguments", "account must name an account id.", { field: "account" })
        // As omo account show prints it: a signed-in device also reports how its device service's background setup went.
        const setup = shown.value.signedIn
          ? readBackgroundSetup(deviceServiceStateDir(process.platform, options.env))
          : undefined
        return setup === undefined ? shown : { kind: "ok", value: { ...shown.value, deviceServiceSetup: setup } }
      }),
    "account.store.status": () => answer(access, async () => ({ kind: "ok", value: storeStatus(store) })),
    "account.store.enable": () =>
      answer(
        access,
        async () => {
          const enabled = await storeEnable(store, custody)
          if (enabled.kind !== "ok") return storeRefusal(enabled)
          const { auditUnavailable: _note, ...value } = enabled.value
          return { kind: "ok", value: { ...value, ...auditNote(enabled.value) } }
        },
        logged("account.store.enable"),
      ),
    "account.store.disable": (input) =>
      answer(
        access,
        async () => {
          const disabled = await storeDisable(store, { discard: input?.discard === true }, custody)
          if (disabled.kind !== "ok") return storeRefusal(disabled)
          const { auditUnavailable: _note, ...value } = disabled.value
          return { kind: "ok", value: { ...value, ...auditNote(disabled.value) } }
        },
        logged("account.store.disable"),
      ),
  }
}
