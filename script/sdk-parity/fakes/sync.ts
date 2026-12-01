import {
  type AccountHttp,
  AccountHttpError,
  type PairingHttp,
  type PendingApproval,
} from "../../../packages/memory-core/src/sync/account/index.ts"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, sep } from "node:path"

import type { SyncPinFiles } from "../../../packages/memory-core/src/sync/account/device-switch.ts"
import {
  decideOwnership,
  listUndecided,
  readUndecided,
  UNDECIDED_FILE,
  DECISION_FILE,
} from "../../../packages/memory-core/src/sync/engine/ownership-decision.ts"
import { createInMemoryDeviceKeyring } from "../../../packages/memory-core/src/sync/keyring-port"
import type { LiveDevice } from "../../../packages/account-core/src/devices"
import { SignInError } from "../../../packages/account-core/src/protocol"
import { memoryRepoAt, type OwnershipPort, type SyncCorePorts } from "../../../packages/omo-native/sdk-sync-core"
import type { EnableRun } from "../../../packages/omo-native/sdk-sync-enable"
import type { RecoveryResult } from "../../../packages/omo-native/sdk-sync-recover"
import type { ApproveOutcome } from "../../../packages/memory-core/src/sync/account/index.ts"
import type { Admitted, Refused } from "../../../packages/omo-senpi/src/components/omo-sdk/terminal-check/check"
import type { Recorder } from "./recorder"

// The launcher-side sync core's ports over one recorder. The signed-in context reads the credential store once (a
// `null` stimulus is a device that is not signed in); the pairing reads and switches are the account session's
// `sync.status` and `sync.disable`; the account's devices are `devices.list`; the pin files under the memory root are
// fs reads and writes named by the account's pin key; the engine read is the host's `status`. The ownership notices are
// the `fs` given's `notices` ({ <identity>: { account?, files } }), written into a real memory root under the scenario's
// home, read and decided by memory-core's own listUndecided and decideOwnership; the trace is the listing of the
// identities, the read of the named notice, and the decision written when one was recorded.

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

// A path as the product's realpath spells it (memoryRepoAt resolves a named repository through fs/promises realpath,
// which is the native one): the nearest existing ancestor resolved, the rest appended. On a Windows runner the temp dir
// is the 8.3 `RUNNER~1` spelling and the native realpath the long `runneradmin` one.
const canonicalPath = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    const parent = dirname(path)
    return parent === path ? path : join(canonicalPath(parent), basename(path))
  }
}

// A path under the memory root in the scenario table's form: both sides canonical, so two spellings of one directory
// name it the same, and forward slashes on every platform. A path outside the root still reads `<memory-root>/../`.
export const memoryRootName = (
  memoryRoot: string,
  path: string,
  paths: { readonly relative: (from: string, to: string) => string; readonly sep: string } = { relative, sep },
  canonical: (path: string) => string = canonicalPath,
): string => `<memory-root>/${paths.relative(canonical(memoryRoot), canonical(path)).split(paths.sep).join("/")}`

function ownership(recorder: Recorder, memoryRoot: string): OwnershipPort {
  const named = (path: string) => memoryRootName(memoryRoot, path)
  let seeded = false
  const seed = () => {
    if (seeded) return
    seeded = true
    const notices = (recorder.given("fs")["notices"] ?? {}) as Record<string, { account?: string; files: number }>
    for (const [id, notice] of Object.entries(notices)) {
      const gitDir = join(memoryRoot, "agents", id, "repo", ".git")
      mkdirSync(gitDir, { recursive: true })
      writeFileSync(
        join(gitDir, UNDECIDED_FILE),
        JSON.stringify({ account: notice.account ?? ACCOUNT, files: notice.files, at: 1 }),
      )
    }
  }
  return {
    repoAt: async (path) => {
      seed()
      return memoryRepoAt(memoryRoot, path)
    },
    waiting: async (account) => {
      seed()
      recorder.record("fs", "list", { path: named(join(memoryRoot, "agents")) })
      return listUndecided(memoryRoot, account)
    },
    waitingAt: async (repo, account) => {
      seed()
      recorder.record("fs", "read", { path: named(join(repo, ".git", UNDECIDED_FILE)) })
      const notice = await readUndecided(join(repo, ".git"))
      return notice?.account === account ? { repo, notice } : null
    },
    decide: async (repo, account, choice, files) => {
      seed()
      recorder.record("fs", "read", { path: named(join(repo, ".git", UNDECIDED_FILE)) })
      const result = await decideOwnership(join(repo, ".git"), account, choice, files)
      if (result.kind === "recorded") recorder.record("fs", "write", { path: named(join(repo, ".git", DECISION_FILE)) })
      return result
    },
  }
}

const ADMITTED = { admitted: true } as unknown as Admitted

export function syncPorts(recorder: Recorder, home: string): SyncCorePorts {
  let issued = false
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
    // The member read walks a chain from a real pin; parity scenarios carry neither, so every row's membership is unknown.
    members: async () => null,
    // The kept-back read (#15928) reads the engine's kept-back copies; parity scenarios carry no engine, so none are kept back.
    keptBack: async () => [],
    ownership: ownership(recorder, join(home, ".omo", "memory")),
    cwd: home,
    // Retiring sets the account's pin aside (memory-core device-retire.ts, with its own tests): the pin leaves its place,
    // an fs remove named by the account's pin key.
    retiring: async () => {
      recorder.record("fs", "remove", { path: pinPath("trust-anchor") })
    },
    // The terminal check is its own core (A1d, terminal-check/check.ts, with its own fakes and tests); a scenario states
    // the check's answer through the `process` given's `terminal` (a 5.2 refusal reason), and the default admits.
    terminal: async () => {
      const reason = recorder.given("process")["terminal"] as Refused["reason"] | undefined
      return reason === undefined
        ? ADMITTED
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
    // The pairing ceremony is memory-core's (approveDevice, with its own two-device tests): answering the waiting device is
    // session/sync.approve, whose result states a ceremony that ends before the code (expired, refused); otherwise the
    // code is shown and the approval is appended, as session/sync.confirmApproval, only when the person accepts. The
    // clock reads the session given's `now` against the request's 2099 expiry.
    // The session given's `now` is the clock once a token exists (an approval answered after its expiry); before that the
    // request is still open. A scenario ends with its call, so no expiry timer fires inside one.
    approving: {
      clock: { now: () => (issued ? Number(recorder.given("session")["now"] ?? 0) : 0) },
      schedule: () => {
        issued = true
        return () => undefined
      },
      run: async (_context, pendingId, confirmCode) => {
        const { result } = recorder.record("session", "sync.approve", { id: pendingId })
        if (result !== undefined && result !== null) return result as ApproveOutcome
        if (!(await confirmCode("123456"))) return { kind: "declined" }
        recorder.record("session", "sync.confirmApproval", { id: pendingId })
        return { kind: "approved", seq: 1 }
      },
    },
  }
}
