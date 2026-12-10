import { describe, expect, test } from "bun:test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { AccountHttp, PairingHttp, PendingApproval } from "../../memory-core/src/sync/account/index.ts"
import { syncPinFiles } from "../../memory-core/src/sync/account/device-switch.ts"
import {
  retireSyncDevice,
  trustAnchorDir,
  trustAnchorKey,
  trustAnchorRoot,
} from "../../memory-core/src/sync/device-retire.ts"
import { createInMemoryDeviceKeyring } from "../../memory-core/src/sync/keyring-port"
import { keptBackReason } from "../../memory-core/src/sync/engine/kept-back-copy.ts"
import { SyncJournal } from "../../memory-core/src/sync/engine/journal.ts"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import type { LiveDevice } from "../../account-core/src/devices"
import { ApiRefusal, RequestFailure, SignInError } from "../../account-core/src/protocol"
import { temporaryHome } from "../../account-core/src/test-support"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import { deviceKeptBack, type KeptBackUnchecked, keptBackUncheckedReason } from "../sdk-sync-kept-back"
import type { SyncContext } from "../sync-context"

const unused = (): never => {
  throw new Error("not used by this case")
}

const PENDING: PendingApproval = {
  id: "pend_1",
  account: "acct",
  commitment: "c",
  answer: null,
  reveal: null,
  expires_at: Date.parse("2026-11-20T02:00:00.000Z"),
}

const DEVICES: LiveDevice[] = [{ id: "dev_svc", name: "laptop", syncing: true, syncPrincipal: "p_svc", current: true }]

const MEMBERS: SyncCorePorts["members"] = async () => new Set(["p_svc", "p_other"])

type Calls = { disabled: string[] }

async function context(
  calls: Calls,
  options: { readonly joined?: boolean; readonly disable?: PairingHttp["disableDeviceSync"] } = {},
): Promise<SyncContext> {
  const pinDir = await temporaryHome()
  if (options.joined === true) await mkdir(trustAnchorDir(pinDir, "acct"), { recursive: true })
  const pairing: PairingHttp = {
    listPending: async () => [PENDING],
    setAccountSync: unused,
    setDeviceSync: unused,
    disableDeviceSync:
      options.disable ??
      (async (id) => {
        calls.disabled.push(id)
        return { ok: true }
      }),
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
    chain: {} as AccountHttp,
    pairing,
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
    listDevices: async () => DEVICES,
  }
}

const noOwnership: Pick<SyncCorePorts, "ownership" | "cwd" | "terminal" | "recovery"> = {
  ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
  cwd: "/work",
  terminal: unused,
  recovery: unused,
}

function rootOver(
  given: Pick<SyncCorePorts, "context" | "engineStatus"> &
    Partial<Pick<SyncCorePorts, "members" | "retiring" | "keptBack">>,
  principal?: OmoPrincipal,
) {
  const ports: SyncCorePorts = {
    ...noOwnership,
    members: MEMBERS,
    retiring: unused,
    keptBack: async () => [],
    ...given,
    enabling: unused,
    approving: { clock: { now: unused }, run: unused, schedule: unused },
  }
  return assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: "/work",
      ...(principal === undefined ? {} : { principal }),
    },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
}

const engine: SyncCorePorts["engineStatus"] = async () => ({ kind: "no_engine" })

const stillPlaced = async () => {}

/** sync.status's kept-back section over the real state read of every repository under `memoryRoot`. */
async function keptBackSection(memoryRoot: string, confirm: () => Promise<void> = stillPlaced) {
  const answer = await rootOver({
    context: async () => context({ disabled: [] }, { joined: true }),
    engineStatus: engine,
    keptBack: deviceKeptBack(memoryRoot, async (repo) => ({ repo, confirm })),
  }).sync.status({})
  if (answer.kind !== "ok") throw new Error(`sync.status did not answer: ${JSON.stringify(answer)}`)
  return answer.value.keptBack
}

async function keptBackList(memoryRoot: string, confirm?: () => Promise<void>) {
  const section = await keptBackSection(memoryRoot, confirm)
  if (!section.ok) throw new Error(`no kept-back section: ${JSON.stringify(section)}`)
  return section.list
}

const NOT_A_PERSON = [
  { kind: "session", session_id: "sess-1" },
  { kind: "connector", binding: "binding-1" },
  { kind: "service" },
] as const

// sync.retirePin over memory-core's one retirement seam (#12280), on a real pin directory: the desktop calls it when it
// discards its own sealed session, so it needs no signed-in context.
async function pinned(account: string | null) {
  const pinDir = await temporaryHome()
  if (account !== null) await mkdir(trustAnchorDir(pinDir, account), { recursive: true })
  const retiring: SyncCorePorts["retiring"] = (named) => retireSyncDevice({ pinDir, account: named })
  const signedOut: SyncCorePorts["context"] = async () => {
    throw new SignInError("Not signed in. Run omo login first.")
  }
  const anchors = () => readdir(trustAnchorRoot(pinDir)).catch(() => [] as string[])
  return { retiring, signedOut, anchors }
}

describe("sync.status on the omo SDK root", () => {
  test("#given a joined, signed-in device #when sync.status runs #then it answers the report omo sync status --json prints", async () => {
    const ctx = await context({ disabled: [] }, { joined: true })
    const answer = await rootOver({ context: async () => ctx, engineStatus: engine }).sync.status({})
    expect(answer).toEqual({
      kind: "ok",
      value: {
        account: "acct",
        deviceId: "dev_svc",
        device: { ok: true, joined: true, switch: "on" },
        devices: { ok: true, list: [{ id: "dev_svc", name: "laptop", sync: "syncing", syncing: true, current: true }] },
        pending: { ok: true, list: [{ id: "pend_1", expiresAt: "2026-11-20T02:00:00.000Z", answered: false }] },
        engine: { kind: "no_engine" },
        keptBack: { ok: true, list: [] },
      },
    })
  })

  test.each([
    ["has not joined", { joined: false, off: false }, { ok: true, joined: false, switch: "on" }],
    ["turned its switch off", { joined: true, off: true }, { ok: true, joined: true, switch: "off" }],
  ] as const)(
    "#given the service reports this device as syncing #when it %s #then its row is not syncing, and a member device's row still is (#15647)",
    async (_name, local, device) => {
      const ctx = await context({ disabled: [] }, { joined: local.joined })
      if (local.off) await syncPinFiles(ctx.pinDir).markOff("acct", "dev_svc")
      const other: LiveDevice = {
        id: "dev_other",
        name: "desk",
        syncing: true,
        syncPrincipal: "p_other",
        current: false,
      }
      const answer = await rootOver({
        context: async () => ({ ...ctx, listDevices: async () => [...DEVICES, other] }),
        engineStatus: engine,
      }).sync.status({})
      expect(answer).toMatchObject({
        kind: "ok",
        value: {
          device,
          devices: {
            ok: true,
            list: [
              { id: "dev_svc", sync: local.off ? "off" : "not_member", syncing: false, current: true },
              { id: "dev_other", sync: "syncing", syncing: true, current: false },
            ],
          },
        },
      })
    },
  )

  test.each([
    ["never joined (its key is not in the verified chain)", "p_fresh", MEMBERS, "not_member"],
    ["left (its key is no longer a member)", "p_gone", MEMBERS, "not_member"],
    ["holds no sync key (the service lists no principal)", null, MEMBERS, "not_member"],
    ["cannot be checked because the chain walk failed", "p_other", async () => null, "unknown"],
  ] as const)(
    "#given another device the service lists as syncing #when it %s #then its row says so instead of syncing (#15647)",
    async (_name, syncPrincipal, members, sync) => {
      const ctx = await context({ disabled: [] }, { joined: true })
      const fresh: LiveDevice = { id: "dev_fresh", name: "fresh", syncing: true, syncPrincipal, current: false }
      const answer = await rootOver({
        context: async () => ({ ...ctx, listDevices: async () => [...DEVICES, fresh] }),
        engineStatus: engine,
        members,
      }).sync.status({})
      if (answer.kind !== "ok" || !answer.value.devices.ok) throw new Error("expected a device list")
      const row = answer.value.devices.list.find((device) => device.id === "dev_fresh")
      expect(row).toEqual({
        id: "dev_fresh",
        name: "fresh",
        sync,
        ...(sync === "unknown" ? {} : { syncing: false }),
        current: false,
      })
    },
  )

  test("#given an engine whose last cycle kept files back by their name #when sync.status runs #then each one is listed with its rule and a sentence, read from the engine's recorded state", async () => {
    const memoryRoot = await temporaryHome()
    const repo = join(memoryRoot, "agents", "agent-a", "repo")
    const files = [
      { path: "CON.md", rule: "reserved-device-name" },
      { path: "colon:name.md", rule: "reserved-character" },
      { path: "link.md", rule: "symlink" },
    ] as const
    await new SyncJournal(join(repo, ".git")).updateState({ keptBack: { files, since: 1 } })
    expect(await keptBackList(memoryRoot)).toEqual([
      { repo, checked: true, files: files.map(({ path, rule }) => ({ path, rule, reason: keptBackReason(rule) })) },
    ])
  })

  test("#given repositories whose names no engine cycle has checked, or whose record cannot be trusted #when sync.status runs #then each is listed as not checked, and only a clean record leaves the list empty", async () => {
    const memoryRoot = await temporaryHome()
    const repoOf = (id: string) => join(memoryRoot, "agents", id, "repo")
    const stateOf = (id: string) => join(repoOf(id), ".git", "omo-sync", "state.json")
    const write = async (id: string, text: string) => {
      await mkdir(join(repoOf(id), ".git", "omo-sync"), { recursive: true })
      await writeFile(stateOf(id), text)
    }
    await mkdir(join(repoOf("a-fresh"), ".git"), { recursive: true })
    await write("b-corrupt", "{ not json")
    await write("c-old-build", JSON.stringify({ refused: 0, held: null }))
    await write(
      "d-unknown-rule",
      JSON.stringify({ keptBack: { files: [{ path: "x.md", rule: "from-a-newer-build" }], since: 1 } }),
    )
    await write("e-not-a-list", JSON.stringify({ keptBack: { files: "CON.md", since: 1 } }))
    await write("f-array-state", JSON.stringify([{ keptBack: null }]))
    await write(
      "g-no-since",
      JSON.stringify({ keptBack: { files: [{ path: "CON.md", rule: "reserved-device-name" }] } }),
    )
    await write("h-empty-files", JSON.stringify({ keptBack: { files: [], since: 1 } }))
    // A state path that exists but cannot be read as a file.
    await mkdir(stateOf("i-unreadable"), { recursive: true })
    await new SyncJournal(join(repoOf("j-clean"), ".git")).updateState({ held: null })
    const unchecked = (id: string, why: KeptBackUnchecked) => ({
      repo: repoOf(id),
      checked: false as const,
      why,
      reason: keptBackUncheckedReason(why),
    })
    expect(await keptBackList(memoryRoot)).toEqual([
      unchecked("a-fresh", "no_cycle_yet"),
      unchecked("b-corrupt", "unreadable"),
      unchecked("c-old-build", "not_recorded"),
      unchecked("d-unknown-rule", "unreadable"),
      unchecked("e-not-a-list", "unreadable"),
      unchecked("f-array-state", "unreadable"),
      unchecked("g-no-since", "unreadable"),
      unchecked("h-empty-files", "unreadable"),
      unchecked("i-unreadable", "unreadable"),
    ])

    const clean = await temporaryHome()
    await new SyncJournal(join(clean, "agents", "only", "repo", ".git")).updateState({ held: null })
    expect(await keptBackList(clean)).toEqual([])
  })

  test("#given a repository that moves while its record is read #when sync.status runs #then what was read is not trusted, and it is listed as not checked", async () => {
    const memoryRoot = await temporaryHome()
    const repo = join(memoryRoot, "agents", "agent-a", "repo")
    await new SyncJournal(join(repo, ".git")).updateState({ held: null })
    const moved = async () => {
      throw new Error("moved during use")
    }
    expect(await keptBackList(memoryRoot, moved)).toEqual([
      { repo, checked: false, why: "unreadable", reason: keptBackUncheckedReason("unreadable") },
    ])
  })

  test("#given memory repositories that cannot be listed #when sync.status runs #then the section says it could not be read, never that nothing is kept back", async () => {
    const memoryRoot = await temporaryHome()
    await writeFile(join(memoryRoot, "agents"), "not a directory")
    expect(await keptBackSection(memoryRoot)).toMatchObject({ ok: false })

    const noMemoryYet = await temporaryHome()
    expect(await keptBackSection(noMemoryYet)).toEqual({ ok: true, list: [] })
  })

  test("#given a device that is not signed in #when sync.status runs #then it answers signed_out in the sign-in's own words and reads no engine", async () => {
    let engineReads = 0
    const answer = await rootOver({
      context: async () => {
        throw new SignInError("Not signed in. Run omo login first.")
      },
      engineStatus: async () => {
        engineReads += 1
        return { kind: "no_engine" }
      },
    }).sync.status({})
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "signed_out", message: "Not signed in. Run omo login first." },
    })
    expect(engineReads).toBe(0)
  })

  test("#given a connector root #when sync.status runs #then the boundary refuses it before the sync context is built", async () => {
    let built = 0
    const answer = await rootOver(
      {
        context: async () => {
          built += 1
          return context({ disabled: [] })
        },
        engineStatus: engine,
      },
      { kind: "connector", binding: "binding-1" },
    ).sync.status({})
    expect(answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
    expect(built).toBe(0)
  })
})

describe("the sync calls' wait options", () => {
  test("#given a signal that already fired #when sync.status runs #then it answers cancelled and never builds the sync context", async () => {
    let built = 0
    const controller = new AbortController()
    controller.abort()
    const answer = await rootOver({
      context: async () => {
        built += 1
        return context({ disabled: [] })
      },
      engineStatus: engine,
    }).sync.status({}, { signal: controller.signal })
    expect(answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    expect(built).toBe(0)
  })

  test("#given a sync context that never answers #when sync.status runs with a deadline #then it answers timeout", async () => {
    const answer = await rootOver({
      context: () => new Promise<SyncContext>(() => undefined),
      engineStatus: engine,
    }).sync.status({}, { deadline_ms: 5 })
    expect(answer).toMatchObject({ kind: "error", error: { code: "timeout" } })
  })

  test("#given the service's switch request has started #when the caller's signal fires #then the call answers the service's real outcome and the off mark follows", async () => {
    const controller = new AbortController()
    let requestSignal: AbortSignal | undefined = new AbortController().signal
    const ctx = await context(
      { disabled: [] },
      {
        disable: async (_id, operation) => {
          requestSignal = operation?.signal
          controller.abort()
          return { ok: true }
        },
      },
    )
    const answer = await rootOver({ context: async () => ctx, engineStatus: engine }).sync.disable(
      {},
      { signal: controller.signal },
    )
    expect(answer).toEqual({ kind: "ok", value: { enabled: false } })
    expect(requestSignal).toBeUndefined()
    expect(await readdir(`${ctx.pinDir}/sync-off`)).toEqual([trustAnchorKey("acct")])
  })

  test("#given the sync context is still being built #when the deadline passes #then sync.disable answers timeout and the service is never asked", async () => {
    const calls: Calls = { disabled: [] }
    const built = Promise.withResolvers<SyncContext>()
    const answer = await rootOver({ context: () => built.promise, engineStatus: engine }).sync.disable(
      {},
      { deadline_ms: 5 },
    )
    built.resolve(await context(calls))
    expect(answer).toMatchObject({ kind: "error", error: { code: "timeout" } })
    expect(calls.disabled).toEqual([])
  })
})

describe("sync.disable on the omo SDK root", () => {
  test("#given a signed-in device #when sync.disable runs #then the service's switch goes off first and this device's mark follows", async () => {
    const calls: Calls = { disabled: [] }
    const ctx = await context(calls)
    const answer = await rootOver({ context: async () => ctx, engineStatus: engine }).sync.disable({})
    expect(answer).toEqual({ kind: "ok", value: { enabled: false } })
    expect(calls.disabled).toEqual(["dev_svc"])
    expect(await readdir(`${ctx.pinDir}/sync-off`)).toEqual([trustAnchorKey("acct")])
  })

  test("#given the service refuses the switch #when sync.disable runs #then it answers service_refused and leaves no mark", async () => {
    const ctx = await context({ disabled: [] }, { disable: async () => ({ ok: false, code: "not_member" }) })
    const answer = await rootOver({ context: async () => ctx, engineStatus: engine }).sync.disable({})
    expect(answer).toMatchObject({
      kind: "error",
      error: {
        code: "service_refused",
        message: "The service did not turn memory sync off for this device. Run `omo sync disable` again.",
        details: { code: "not_member" },
      },
    })
    await expect(readdir(`${ctx.pinDir}/sync-off`)).rejects.toThrow()
  })

  test("#given the service answers with a refusal #when sync.disable runs #then it answers service_refused in the refusal's own words", async () => {
    const refusal = new ApiRefusal("forbidden", 403)
    const answer = await rootOver({
      context: async () => {
        throw refusal
      },
      engineStatus: engine,
    }).sync.disable({})
    expect(answer).toMatchObject({ kind: "error", error: { code: "service_refused", message: refusal.message } })
  })

  test("#given the service cannot be reached #when sync.disable runs #then it answers service_unreachable", async () => {
    const answer = await rootOver({
      context: async () => {
        throw new RequestFailure(true)
      },
      engineStatus: engine,
    }).sync.disable({})
    expect(answer).toMatchObject({
      kind: "error",
      error: {
        code: "service_unreachable",
        message: "Unable to complete the service request. Check the connection and retry.",
      },
    })
  })

  test("#given an unexpected exception inside the core #when sync.disable runs #then it answers internal_error with the core's own text, not the exception's", async () => {
    const answer = await rootOver({
      context: async () => {
        throw new Error("lower-layer-detail-7f3a")
      },
      engineStatus: engine,
    }).sync.disable({})
    expect(answer).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect(JSON.stringify(answer)).not.toContain("lower-layer-detail-7f3a")
  })

  for (const principal of NOT_A_PERSON) {
    test(`#given a ${principal.kind} root #when sync.disable runs #then it is refused before the service is asked`, async () => {
      const calls: Calls = { disabled: [] }
      const ctx = await context(calls)
      const answer = await rootOver({ context: async () => ctx, engineStatus: engine }, principal).sync.disable({})
      expect(answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
      expect(calls.disabled).toEqual([])
    })
  }
})

describe("sync.retirePin on the omo SDK root", () => {
  test("#given a signed-out device holding the account's pin #when sync.retirePin runs #then the pin is set aside, never deleted", async () => {
    const { retiring, signedOut, anchors } = await pinned("acct")
    const answer = await rootOver({ context: signedOut, engineStatus: engine, retiring }).sync.retirePin({
      account: "acct",
    })
    expect(answer).toEqual({ kind: "ok", value: { retired: true } })
    const left = await anchors()
    expect(left).toHaveLength(1)
    expect(left[0]).toStartWith(`${trustAnchorKey("acct")}.retired-`)
  })

  test("#given no pin for the account #when sync.retirePin runs #then it answers retired and creates nothing", async () => {
    const { retiring, signedOut, anchors } = await pinned(null)
    const answer = await rootOver({ context: signedOut, engineStatus: engine, retiring }).sync.retirePin({
      account: "acct",
    })
    expect(answer).toEqual({ kind: "ok", value: { retired: true } })
    expect(await anchors()).toEqual([])
  })

  test("#given a signal that already fired #when sync.retirePin runs #then it answers cancelled and the pin stays", async () => {
    const { retiring, signedOut, anchors } = await pinned("acct")
    const controller = new AbortController()
    controller.abort()
    const answer = await rootOver({ context: signedOut, engineStatus: engine, retiring }).sync.retirePin(
      { account: "acct" },
      { signal: controller.signal },
    )
    expect(answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    expect(await anchors()).toEqual([trustAnchorKey("acct")])
  })

  test("#given the pin cannot be set aside #when sync.retirePin runs #then it answers internal_error without the exception's text", async () => {
    const answer = await rootOver({
      context: unused,
      engineStatus: engine,
      retiring: async () => {
        throw new Error("lower-layer-detail-9c1e")
      },
    }).sync.retirePin({ account: "acct" })
    expect(answer).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect(JSON.stringify(answer)).not.toContain("lower-layer-detail-9c1e")
  })

  for (const principal of NOT_A_PERSON) {
    test(`#given a ${principal.kind} root #when sync.retirePin runs #then it is refused and the pin stays`, async () => {
      const { retiring, signedOut, anchors } = await pinned("acct")
      const answer = await rootOver({ context: signedOut, engineStatus: engine, retiring }, principal).sync.retirePin({
        account: "acct",
      })
      expect(answer).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
      expect(await anchors()).toEqual([trustAnchorKey("acct")])
    })
  }
})
