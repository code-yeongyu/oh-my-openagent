import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"

import { type AccountHttp, AccountHttpError, type PairingHttp } from "../../memory-core/src/sync/account/index.ts"
import type { SyncPinFiles } from "../../memory-core/src/sync/account/device-switch.ts"
import { syncPinFiles } from "../../memory-core/src/sync/account/device-switch.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import type { LiveDevice } from "../../omo-opencode/src/cli/service-auth/devices"
import { temporaryHome } from "../../omo-opencode/src/cli/service-auth/test-support"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import type { SyncContext } from "../sync-context"

// Security design 6 for the sync calls this slice adds (sync.status, sync.disable): the fakes carry a canary in every
// field the core reads but must not answer (a device row's extra field, a pending row's commitment and answer, the
// keyring's seed), and each fault throws an exception whose message is a canary. For every principal and every fault,
// the answer, everything written to stdout and stderr and every file the call wrote under the pin directory are scanned.

const CANARY = "CANARY-sync-7c41e0"

type Fault =
  | "none"
  | "context"
  | "devices"
  | "pending"
  | "service"
  | "mark"
  | "engine"
  | "terminal"
  | "recovery"
  | "switch-server"
  | "switch-error"
  | "enabling"
  | "join-refused"
  | "held-refusal"
const FAULTS: readonly Fault[] = [
  "none",
  "context",
  "devices",
  "pending",
  "service",
  "mark",
  "engine",
  "terminal",
  "recovery",
  "switch-server",
  "switch-error",
  "enabling",
  "join-refused",
  "held-refusal",
]
const PRINCIPALS: readonly OmoPrincipal[] = [
  { kind: "person", uid: 501 },
  { kind: "script", uid: 501 },
  { kind: "session", session_id: "sess-1" },
  { kind: "connector", binding: "binding-1" },
  { kind: "service" },
]

const thrown = (): never => {
  throw new Error(`lower layer: ${CANARY}`)
}

async function canaryContext(fault: Fault): Promise<SyncContext> {
  const pinDir = await temporaryHome()
  const real = syncPinFiles(pinDir)
  const files: SyncPinFiles = { ...real, markOff: fault === "mark" ? async () => thrown() : real.markOff }
  const pairing: PairingHttp = {
    listPending: async () =>
      fault === "pending"
        ? thrown()
        : [
            {
              id: "pend_1",
              account: "acct",
              commitment: CANARY,
              answer: { principal: CANARY } as never,
              reveal: null,
              expires_at: Date.parse("2099-01-01T00:00:00.000Z"),
            },
          ],
    disableDeviceSync: async () => (fault === "service" ? thrown() : { ok: true }),
    setAccountSync: thrown,
    setDeviceSync: thrown,
    openPending: thrown,
    readPending: thrown,
    answerPending: thrown,
    revealPending: thrown,
  }
  return {
    account: "acct",
    serviceDeviceId: "dev_svc",
    keyring: createInMemoryDeviceKeyring(CANARY),
    pinDir,
    chain: {} as AccountHttp,
    pairing,
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
    listDevices: async (): Promise<readonly LiveDevice[]> =>
      fault === "devices" ? thrown() : [{ id: "dev_svc", name: "laptop", current: true, token: CANARY } as LiveDevice],
    files,
  }
}

async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(path).catch(() => [] as string[])
    for (const entry of entries) {
      const child = join(path, entry)
      found.push(child)
      if ((await stat(child)).isDirectory()) await walk(child)
      else found.push(await readFile(child, "utf8"))
    }
  }
  await walk(dir)
  return found
}

let written: string[] = []
const originalOut = process.stdout.write.bind(process.stdout)
const originalErr = process.stderr.write.bind(process.stderr)
beforeEach(() => {
  written = []
  const capture = (chunk: string | Uint8Array): boolean => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }
  process.stdout.write = capture as typeof process.stdout.write
  process.stderr.write = capture as typeof process.stderr.write
})
afterEach(() => {
  process.stdout.write = originalOut
  process.stderr.write = originalErr
})

describe("the sync calls hand no canary to any surface (security design 6)", () => {
  test("#given the scanner #when a canary sits in an answer, a written line and a file #then each is found (negative control)", () => {
    const leaks = (surfaces: readonly unknown[]) =>
      surfaces.filter((surface) => JSON.stringify(surface).includes(CANARY))
    expect(leaks([{ kind: "ok", value: { reason: CANARY } }, `line ${CANARY}`, [`/pin/${CANARY}`]])).toHaveLength(3)
  })

  for (const principal of PRINCIPALS)
    for (const fault of FAULTS)
      test(`#given a ${principal.kind} root and the ${fault} fault #when sync.status and sync.disable run #then no canary reaches an answer, a stream or a written file`, async () => {
        const context = await canaryContext(fault)
        const ports: SyncCorePorts = {
          context: async () => (fault === "context" ? thrown() : context),
          engineStatus: async () => (fault === "engine" ? thrown() : { kind: "no_engine" }),
          terminal: async () => (fault === "terminal" ? thrown() : { admitted: true }),
          enabling: async () => {
            if (fault === "enabling") thrown()
            // A join refusal whose engine reason carries the canary.
            if (fault === "join-refused") return { stage: "join", outcome: { kind: "refused", reason: CANARY } }
            return { stage: "notice_declined" }
          },
          recovery: async () => {
            if (fault === "recovery") thrown()
            // A recovery whose sync switches failed: the server's refusal code, then a plain error, carry the canary.
            if (fault === "switch-server")
              return {
                outcome: { ok: true, state: "recovered", sync: "off" } as never,
                switchError: new AccountHttpError(CANARY, 409),
              }
            if (fault === "switch-error")
              return {
                outcome: { ok: true, state: "recovered", sync: "off" } as never,
                switchError: new Error(`lower layer: ${CANARY}`),
              }
            // A refusal that leaves a write hold on record: the answer may flag it, never describe it.
            if (fault === "held-refusal") return { outcome: { ok: false, reason: "history-incomplete" }, heldWrites: true }
            return { outcome: { ok: false, reason: "cancelled" } }
          },
        }
        const root = assembleOmoSdk(
          { env: { OMO_SERVICE_API_URL: "https://accounts.example.test" }, cwd: "/work", principal },
          { cores: { sync: async () => createSyncCore(ports) } },
        )
        const answers = [
          await root.sync.status({}),
          await root.sync.disable({}),
          await root.sync.recover({ confirm: async () => true }),
          await root.sync.recover({ confirm: async () => false }),
          await root.sync.enable({ confirm: async () => true, onCode: async () => undefined }),
          await root.sync.enable({ confirm: async () => false, onCode: async () => undefined }),
        ]
        const surfaces = [...answers, ...written, ...(await filesUnder(context.pinDir))]
        expect(surfaces.filter((surface) => JSON.stringify(surface).includes(CANARY))).toEqual([])
      })
})
