import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir } from "node:fs/promises"
import { createServer } from "node:net"

import type { AccountHttp, PairingHttp, PendingApproval } from "../../memory-core/src/sync/account/index.ts"
import { trustAnchorDir } from "../../memory-core/src/sync/device-retire.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { Command } from "commander"

import type { LiveDevice } from "../../account-core/src/devices"
import { ApiRefusal } from "../../account-core/src/protocol"
import { temporaryHome } from "../../account-core/src/test-support"
import { keptBackReason } from "../../memory-core/src/sync/engine/kept-back-copy.ts"
import { keptBackUncheckedReason } from "../sdk-sync-kept-back"
import { configureSyncCommands, type SyncCommandDependencies } from "../sync-cli"
import type { SyncContext } from "../sync-context"
import { readEngineSyncStatus } from "../../omo-senpi/src/components/omo-sdk/account/engine-sync-read"
import type { EngineSyncRead } from "../../omo-senpi/src/components/omo-sdk/sync-types"

const initialExitCode = process.exitCode
afterEach(() => {
  process.exitCode = initialExitCode ?? 0
})

const unused = (): never => {
  throw new Error("not used by this case")
}

const DEVICES: LiveDevice[] = [
  {
    id: "dev_svc",
    name: "laptop",
    syncing: true,
    syncPrincipal: "p_svc",
    lastSeenAt: "2026-11-20T01:00:00.000Z",
    current: true,
  },
  {
    id: "dev_b",
    name: "desk",
    syncing: false,
    syncPrincipal: "p_b",
    lastSeenAt: "2026-11-19T01:00:00.000Z",
    current: false,
  },
  { id: "dev_old", name: "old", current: false },
]

const PENDING: PendingApproval = {
  id: "pend_1",
  account: "acct",
  commitment: "c",
  answer: null,
  reveal: null,
  expires_at: Date.parse("2026-11-20T02:00:00.000Z"),
}

async function context(
  options: { readonly joined?: boolean; readonly off?: boolean; readonly devices?: SyncContext["listDevices"] } = {},
): Promise<SyncContext> {
  const pinDir = await temporaryHome()
  if (options.joined === true) await mkdir(trustAnchorDir(pinDir, "acct"), { recursive: true })
  if (options.off === true) {
    const { trustAnchorKey } = await import("../../memory-core/src/sync/device-retire.ts")
    await mkdir(`${pinDir}/sync-off`, { recursive: true })
    await Bun.write(`${pinDir}/sync-off/${trustAnchorKey("acct")}`, "")
  }
  const chain = {} as AccountHttp
  const pairing: PairingHttp = {
    listPending: async () => [PENDING],
    setAccountSync: unused,
    setDeviceSync: unused,
    disableDeviceSync: unused,
    openPending: unused,
    readPending: unused,
    answerPending: unused,
    revealPending: unused,
  }
  return {
    account: "acct",
    serviceDeviceId: "dev_svc",
    keyring: createInMemoryDeviceKeyring("p"),
    pinDir,
    chain,
    pairing,
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
    listDevices: options.devices ?? (async () => DEVICES),
  }
}

async function status(
  args: string[],
  ctx: SyncContext,
  engine: EngineSyncRead,
  keptBack: SyncCommandDependencies["keptBack"] = async () => [],
) {
  const out: string[] = []
  const err: string[] = []
  const program = new Command("omo").exitOverride()
  configureSyncCommands(program, {
    context: async () => ctx,
    clock: { now: () => 0, sleep: async () => undefined },
    output: (line) => out.push(line),
    error: (line) => err.push(line),
    confirm: async () => false,
    interactive: false,
    env: {},
    terminalAvailable: () => false,
    engineStatus: async () => engine,
    keptBack,
    members: async () => new Set(["p_svc", "p_b"]),
  })
  await program.parseAsync(["sync", "status", ...args], { from: "user" })
  return { out, err, exit: process.exitCode }
}

const RUNNING: EngineSyncRead = {
  kind: "running",
  details: {
    kind: "read",
    sync: {
      state: "synced",
      lastSyncedAtISO: "2026-11-20T00:30:00.000Z",
      appliedWhileOffline: 2,
      held: { keys: ["notes/big.md"], reason: "It is over the size limit.", action: "Make it smaller." },
    },
  },
}

describe("omo sync status", () => {
  test("reports account, join, switch, the account's devices, pending joins and the engine as JSON", async () => {
    // given a joined device with sync on, three live devices (one from a service without the newer fields), one pending join
    const ctx = await context({ joined: true })
    // when status runs with --json
    const { out, exit } = await status(["--json"], ctx, RUNNING)
    // then one typed object carries every section
    expect(exit).toBe(0)
    expect(JSON.parse(out.join(""))).toEqual({
      account: "acct",
      deviceId: "dev_svc",
      device: { ok: true, joined: true, switch: "on" },
      devices: {
        ok: true,
        list: [
          {
            id: "dev_svc",
            name: "laptop",
            sync: "syncing",
            syncing: true,
            lastSeenAt: "2026-11-20T01:00:00.000Z",
            current: true,
          },
          {
            id: "dev_b",
            name: "desk",
            sync: "off",
            syncing: false,
            lastSeenAt: "2026-11-19T01:00:00.000Z",
            current: false,
          },
          { id: "dev_old", name: "old", sync: "unknown", current: false },
        ],
      },
      pending: { ok: true, list: [{ id: "pend_1", expiresAt: "2026-11-20T02:00:00.000Z", answered: false }] },
      engine: RUNNING,
      keptBack: { ok: true, list: [] },
    })
  })

  test("names every memory file kept back by its name with why, under its repository", async () => {
    // given a repository holding a file a Windows device cannot hold and a symlink
    const ctx = await context({ joined: true })
    const files = [
      { path: "CON.md", rule: "reserved-device-name" as const },
      { path: "link.md", rule: "symlink" as const },
    ]
    // when status runs
    const { out, exit } = await status([], ctx, RUNNING, async () => [
      { repo: "/m/agents/a/repo", checked: true, files },
    ])
    // then each file is on its own line with the rule's sentence, never the rule code alone
    expect(exit).toBe(0)
    expect(out).toContain("  /m/agents/a/repo:")
    for (const { path, rule } of files) expect(out).toContain(`    ${path}: ${keptBackReason(rule)}`)
    expect(out.some((line) => line.includes("reserved-device-name"))).toBe(false)
  })

  test("a repository whose names are not checked yet is named as not checked, never counted as none", async () => {
    // given one repository whose engine has not recorded a cycle
    const ctx = await context({ joined: true })
    // when status runs
    const { out, exit } = await status([], ctx, RUNNING, async () => [
      { repo: "/m/agents/a/repo", checked: false, why: "no_cycle_yet" },
    ])
    // then it is listed as not checked with why, and the status never says no file is kept back
    expect(exit).toBe(0)
    expect(out).toContain(`  /m/agents/a/repo: not checked (${keptBackUncheckedReason("no_cycle_yet")})`)
    expect(out).not.toContain("Files not syncing: none")
  })

  test("a device that is not joined and switched off says so, and no engine is reported as such", async () => {
    // given no trust pin, the local off mark, and no engine
    const ctx = await context({ off: true })
    // when status runs
    const { out, exit } = await status([], ctx, { kind: "no_engine" })
    // then the human lines name both facts, the unknown membership and the missing engine
    expect(exit).toBe(0)
    expect(out).toContain("This device: dev_svc, not joined, sync off")
    expect(out).toContain("    old (dev_old): sync unknown")
    expect(out).toContain("  pend_1: expires 2026-11-20T02:00:00.000Z, waiting")
    expect(out).toContain("Engine: no engine is running on this machine.")
  })

  test("a running engine's memory sync details, or why it gave none, are shown as lines (#14456)", async () => {
    // given a joined device, and an engine that answers, one too old to answer, and one with nothing loaded
    const ctx = await context({ joined: true })
    // when status runs against each
    const read = (await status([], ctx, RUNNING)).out
    const old = (
      await status([], ctx, { kind: "running", details: { kind: "not_offered", reason: "engine_predates_read" } })
    ).out
    const idle = (
      await status([], ctx, { kind: "running", details: { kind: "not_offered", reason: "no_session_loaded" } })
    ).out
    // then the answer's state, last sync, held files and offline count are lines, and each gap says why
    expect(read).toContain("Engine: running; memory sync synced, last synced 2026-11-20T00:30:00.000Z.")
    expect(read).toContain("  Held back (1): notes/big.md. Make it smaller.")
    expect(read).toContain("  Memories updated after the last offline gap: 2")
    expect(old.some((line) => line.startsWith("Engine: running. It is older"))).toBe(true)
    expect(idle).toContain("Engine: running, with no session loaded to report its memory sync.")
  })

  test("a refused device list reports its own reason and leaves the other sections readable", async () => {
    // given a device list the account service refuses
    const refusal = new ApiRefusal("unavailable", 503)
    const ctx = await context({
      devices: async () => {
        throw refusal
      },
    })
    // when status runs
    const { out, exit } = await status([], ctx, RUNNING)
    // then the command still succeeds, the device list names why, and the local and pending sections still report
    expect(exit).toBe(0)
    expect(out).toContain(`Devices: could not be read (${refusal.message}).`)
    expect(out).toContain("This device: dev_svc, not joined, sync on")
    expect(out).toContain("  pend_1: expires 2026-11-20T02:00:00.000Z, waiting")
  })

  test("a device list that fails with an unexpected exception is named generically, never in the exception's words", async () => {
    // given a device list whose lower layer throws its own text
    const ctx = await context({
      devices: async () => {
        throw new Error("lower-layer-text-41c2")
      },
    })
    // when status runs
    const { out, exit } = await status([], ctx, RUNNING)
    // then the section says only that the read failed
    expect(exit).toBe(0)
    expect(out).toContain("Devices: could not be read (the read failed).")
    expect(out.join("\n")).not.toContain("lower-layer-text-41c2")
  })

  // Search permission is a POSIX mode bit; Windows has no mode bits, so chmod cannot make a directory unreadable there.
  test.skipIf(process.platform === "win32")(
    "a pin dir this user cannot search reports its own reason and leaves the other sections readable",
    async () => {
      // given a pin dir with its search bit removed
      const ctx = await context()
      await chmod(ctx.pinDir, 0o000)
      try {
        // when status runs
        const { out, exit } = await status([], ctx, RUNNING)
        // then the command still succeeds and the local section names why (root bypasses mode bits, so it reads fine)
        expect(exit).toBe(0)
        expect(out.some((line) => line.startsWith("This device: dev_svc, local sync state could not be read ("))).toBe(
          process.getuid?.() !== 0,
        )
        expect(out).toContain("    desk (dev_b): not syncing, last seen 2026-11-19T01:00:00.000Z")
        expect(out).toContain("  pend_1: expires 2026-11-20T02:00:00.000Z, waiting")
      } finally {
        await chmod(ctx.pinDir, 0o700)
      }
    },
  )

  test.skipIf(process.platform === "win32")(
    "the engine is read with one observing read_extension_state: its answer, an older engine and nothing loaded (#14456)",
    async () => {
      // given an agent dir with no socket, then a stale regular file at the path, then a host answering line records
      const home = await temporaryHome()
      const socket = `${home}/rpc.sock`
      const env = { OMO_CODING_AGENT_DIR: home, OMO_RPC_SOCKET: socket }
      const absent = await readEngineSyncStatus(env, home)
      await Bun.write(socket, "")
      const stale = await readEngineSyncStatus(env, home)
      await Bun.file(socket).delete()
      const requests: Record<string, unknown>[] = []
      let answer: Record<string, unknown> = {}
      const server = createServer((connection) => {
        let buffered = ""
        connection.on("data", (chunk: Buffer) => {
          buffered += chunk.toString("utf8")
          for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
            const request = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>
            buffered = buffered.slice(end + 1)
            requests.push(request)
            const reply = request.type === "get_protocol_info" ? { success: true, data: {} } : answer
            connection.write(
              `${JSON.stringify({ id: request.id, type: "response", command: request.type, ...reply })}\n`,
            )
          }
        })
      })
      await new Promise<void>((resolve) => server.listen(socket, resolve))
      try {
        // when the engine answers, then refuses as an older engine, then has no session loaded
        answer = { success: true, data: { sync: { state: "synced", lastSyncedAtISO: "2026-11-20T00:30:00.000Z" } } }
        const read = await readEngineSyncStatus(env, home)
        answer = { success: false, error: "Unknown command: read_extension_state", errorCode: "unknown_command" }
        const older = await readEngineSyncStatus(env, home)
        answer = { success: false, error: "extension_runtime_unavailable" }
        const idle = await readEngineSyncStatus(env, home)
        // then each answer maps to its details, and every request was an observing read of the sync state only
        expect(absent).toEqual({ kind: "no_engine" })
        expect(stale).toEqual({ kind: "no_engine" })
        expect(read).toEqual({
          kind: "running",
          details: { kind: "read", sync: { state: "synced", lastSyncedAtISO: "2026-11-20T00:30:00.000Z" } },
        })
        expect(older).toEqual({ kind: "running", details: { kind: "not_offered", reason: "engine_predates_read" } })
        expect(idle).toEqual({ kind: "running", details: { kind: "not_offered", reason: "no_session_loaded" } })
        expect(requests.map((request) => [request.type, request.observe, request.sessionId])).toEqual(
          Array.from({ length: 3 }, () => [
            ["get_protocol_info", true, undefined],
            ["read_extension_state", true, undefined],
          ]).flat(),
        )
        expect(requests.filter((request) => request.type === "read_extension_state").map((r) => r.name)).toEqual([
          "omo.memory.sync.state",
          "omo.memory.sync.state",
          "omo.memory.sync.state",
        ])
        // and a socket this user may not open is "could not be checked", never "no engine"
        if (process.getuid?.() !== 0) {
          await chmod(socket, 0o000)
          expect((await readEngineSyncStatus(env, home)).kind).toBe("unreadable")
        }
      } finally {
        server.close()
      }
    },
  )
})
