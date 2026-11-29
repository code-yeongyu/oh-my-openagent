import {
  type AccountHttp,
  AccountHttpError,
  type PairingHttp,
  type PendingApproval,
} from "../../../packages/memory-core/src/sync/account/index.ts"
import type { SyncPinFiles } from "../../../packages/memory-core/src/sync/account/device-switch.ts"
import { createInMemoryDeviceKeyring } from "../../../packages/memory-core/src/sync/keyring-port"
import type { LiveDevice } from "../../../packages/omo-opencode/src/cli/service-auth/devices"
import { SignInError } from "../../../packages/omo-opencode/src/cli/service-auth/protocol"
import type { SyncCorePorts } from "../../../packages/omo-native/sdk-sync-core"
import type { EnableRun } from "../../../packages/omo-native/sdk-sync-enable"
import type { RecoveryResult } from "../../../packages/omo-native/sdk-sync-recover"
import type { Refused } from "../../../packages/omo-senpi/src/components/omo-sdk/terminal-check/check"
import type { Recorder } from "./recorder"

// The launcher-side sync core's ports over one recorder. The signed-in context reads the credential store once (a
// `null` stimulus is a device that is not signed in); the pairing reads and switches are the account session's
// `sync.status` and `sync.disable`; the account's devices are `devices.list`; the pin files under the memory root are
// fs reads and writes named by the account's pin key; the engine read is the host's `status`.

const ACCOUNT = "acct-1"
const DEVICE = { id: "dev-1", name: "laptop" } as const
const pinPath = (dir: string) => `<memory-root>/sync-device/${dir}/<account-key>`

const unused = (): never => {
  throw new Error("fake sync context: not used by sync.status or sync.disable")
}

const pendingRow = (row: Readonly<Record<string, unknown>>): PendingApproval => ({
  id: String(row["id"]),
  account: ACCOUNT,
  commitment: "c",
  answer: (row["answer"] ?? null) as PendingApproval["answer"],
  reveal: null,
  expires_at: Date.parse("2099-01-01T00:00:00.000Z"),
})

function pinFiles(recorder: Recorder): SyncPinFiles {
  return {
    joined: async () => recorder.record("fs", "read", { path: pinPath("trust-anchor") }).result !== null,
    isOff: async () => recorder.record("fs", "read", { path: pinPath("sync-off") }).result === "",
    markOff: async () => {
      recorder.record("fs", "write", { path: pinPath("sync-off") })
    },
  }
}

function pairing(recorder: Recorder): PairingHttp {
  return {
    listPending: async () => {
      const { result } = recorder.record("session", "sync.status")
      const rows = Reflect.get(Object(result), "pending")
      return Array.isArray(rows) ? rows.map(pendingRow) : []
    },
    disableDeviceSync: async (id) => {
      const { result } = recorder.record("session", "sync.disable", { id })
      const status = Reflect.get(Object(Reflect.get(Object(result), "error")), "status")
      if (typeof status === "number") throw new AccountHttpError("unavailable", status)
      return Reflect.get(Object(result), "kind") === "refused" ? { ok: false, code: "refused" } : { ok: true }
    },
    setAccountSync: unused,
    setDeviceSync: unused,
    openPending: unused,
    readPending: unused,
    answerPending: unused,
    revealPending: unused,
  }
}

export function syncPorts(recorder: Recorder): SyncCorePorts {
  return {
    context: async () => {
      const { result } = recorder.record("credentialStore", "read")
      if (result === null) throw new SignInError("Not signed in. Run `omo login` first.")
      return {
        account: ACCOUNT,
        serviceDeviceId: DEVICE.id,
        keyring: createInMemoryDeviceKeyring("parity"),
        pinDir: "<memory-root>/sync-device",
        chain: {} as AccountHttp,
        pairing: pairing(recorder),
        authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
        listDevices: async (): Promise<readonly LiveDevice[]> => {
          const { result: listed } = recorder.record("session", "devices.list")
          return Array.isArray(listed) ? (listed as LiveDevice[]) : [{ ...DEVICE, current: true }]
        },
        files: pinFiles(recorder),
      }
    },
    engineStatus: async () => {
      recorder.record("host", "status")
      return { kind: "no_engine" }
    },
    // The terminal check is its own core (A1d, with its own fakes and tests): a scenario states the check's refusal
    // through the `process` given's `terminal` (a 5.2 reason); the default admits.
    terminal: async () => {
      const reason = recorder.given("process")["terminal"] as Refused["reason"] | undefined
      return reason === undefined
        ? { admitted: true }
        : { admitted: false, code: "terminal_not_admitted", step: reason === "agent_marker" ? 2 : 1, reason }
    },
    // The recovery engine is memory-core's (#14464, with its own world tests): a scenario states its outcome through the
    // result of session/sync.recover; the default is a full recovery with sync on.
    // The enable ceremony is memory-core's (with its own world tests): a scenario states the ceremony's result through
    // the result of session/sync.enable; the default pins this device.
    enabling: async () => {
      const { result } = recorder.record("session", "sync.enable")
      return (result ?? { stage: "joined", via: "genesis", notice: {} }) as EnableRun
    },
    recovery: async () => {
      const { result } = recorder.record("session", "sync.recover")
      return { outcome: (result ?? { ok: true, state: "recovered", sync: "on" }) as RecoveryResult["outcome"] }
    },
  }
}
