import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"

import { type AccountHttp, AccountHttpError, type PairingHttp } from "../../memory-core/src/sync/account/index.ts"
import type { SyncPinFiles } from "../../memory-core/src/sync/account/device-switch.ts"
import { syncPinFiles } from "../../memory-core/src/sync/account/device-switch.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import type { LiveDevice } from "../../account-core/src/devices"
import { temporaryHome } from "../../account-core/src/test-support"
import type { Admitted } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import type { SyncContext } from "../sync-context"

// Security design 6 for the sync calls (sync.status, sync.disable, sync.ownership.*): the fakes carry a canary in every
// field the core reads but must not answer (a device row's extra field, a pending row's commitment and answer, the
// keyring's seed, an ownership notice's extra field), and each fault throws an exception whose message is a canary. For every principal and every fault,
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
  | "kept-back"
  | "ownership"
  | "terminal"
  | "recovery"
  | "switch-server"
  | "switch-error"
  | "enabling"
  | "join-refused"
  | "held-refusal"
  | "approving"
  | "approve-refused"
  | "retiring"
const FAULTS: readonly Fault[] = [
  "none",
  "context",
  "devices",
  "pending",
  "service",
  "mark",
  "engine",
  "kept-back",
  "ownership",
  "terminal",
  "recovery",
  "switch-server",
  "switch-error",
  "enabling",
  "join-refused",
  "held-refusal",
  "approving",
  "approve-refused",
  "retiring",
]
const PRINCIPALS: readonly OmoPrincipal[] = [
  { kind: "person", uid: 501 },
  { kind: "script", uid: 501 },
  { kind: "session", session_id: "sess-1" },
  { kind: "connector", binding: "binding-1" },
  { kind: "service" },
]

// A notice carries a canary in a field the listing must not answer.
const canaryNotice = { repo: "/memory/agents/a/repo", notice: { account: "acct", files: 2, at: 1, note: CANARY } }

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
            {
              id: "pend_2",
              account: "acct",
              commitment: CANARY,
              answer: null,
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

// Both steps of the approval, accepted once and declined once, with every answer kept.
async function approvals(root: ReturnType<typeof assembleOmoSdk>): Promise<unknown[]> {
  const answers: unknown[] = []
  for (const accept of [true, false]) {
    const ready = await root.sync.approve({ id: "pend_2" })
    answers.push(ready)
    if (ready.kind === "ok") answers.push(await root.sync.confirmApproval({ token: ready.value.token, accept }))
  }
  return answers
}

describe("the sync calls hand no canary to any surface (security design 6)", () => {
  test("#given the scanner #when a canary sits in an answer, a written line and a file #then each is found (negative control)", () => {
    const leaks = (surfaces: readonly unknown[]) =>
      surfaces.filter((surface) => JSON.stringify(surface).includes(CANARY))
    expect(leaks([{ kind: "ok", value: { reason: CANARY } }, `line ${CANARY}`, [`/pin/${CANARY}`]])).toHaveLength(3)
  })

  for (const principal of PRINCIPALS)
    for (const fault of FAULTS)
      test(`#given a ${principal.kind} root and the ${fault} fault #when sync.status, sync.disable, sync.retirePin and the sync.ownership calls run #then no canary reaches an answer, a stream or a written file`, async () => {
        const context = await canaryContext(fault)
        const ports: SyncCorePorts = {
          context: async () => (fault === "context" ? thrown() : context),
          engineStatus: async () => (fault === "engine" ? thrown() : { kind: "no_engine" }),
          keptBack: async () => (fault === "kept-back" ? thrown() : []),
          ownership: {
            waiting: async () => (fault === "ownership" ? thrown() : [canaryNotice]),
            waitingAt: async () => (fault === "ownership" ? thrown() : canaryNotice),
            repoAt: async (path) => (fault === "ownership" ? thrown() : path),
            decide: async () => (fault === "ownership" ? thrown() : { kind: "other_account", account: "acct-other" }),
          },
          terminal: async () => (fault === "terminal" ? thrown() : ({ admitted: true } as Admitted)),
          cwd: "/work",
          approving: {
            clock: { now: () => 0 },
            schedule: () => () => undefined,
            run: async (_context, _id, confirmCode) => {
              if (fault === "approving") thrown()
              // A ceremony memory-core refused with a reason that carries the canary.
              if (fault === "approve-refused") return { kind: "refused", reason: CANARY }
              return (await confirmCode("123456")) ? { kind: "approved", seq: 1 } : { kind: "declined" }
            },
          },
          retiring: async () => (fault === "retiring" ? thrown() : undefined),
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
            if (fault === "held-refusal")
              return { outcome: { ok: false, reason: "history-incomplete" }, heldWrites: true }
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
          await root.sync.ownership.list({}),
          await root.sync.ownership.list({ repo: "/memory/agents/a/repo" }),
          await root.sync.ownership.setAside({}),
          await root.sync.ownership.use({ files: 2 }),
          await root.sync.enable({ confirm: async () => true, onCode: async () => undefined }),
          await root.sync.enable({ confirm: async () => false, onCode: async () => undefined }),
          ...(await approvals(root)),
          await root.sync.retirePin({ account: "acct" }),
        ]
        const surfaces = [...answers, ...written, ...(await filesUnder(context.pinDir))]
        expect(surfaces.filter((surface) => JSON.stringify(surface).includes(CANARY))).toEqual([])
      })
})
