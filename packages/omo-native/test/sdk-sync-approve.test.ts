import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"

import { type ApproveOutcome, type PendingApproval } from "../../memory-core/src/sync/account/index.ts"
import { enableSync } from "../../memory-core/src/sync/account/enable.ts"
import { createAccountHttp } from "../../memory-core/src/sync/account/http.ts"
import { joinAccount, principalOf } from "../../memory-core/src/sync/account/join.ts"
import { createPairingHttp } from "../../memory-core/src/sync/account/pairing-http.ts"
import { ACCOUNT, fixture } from "../../memory-core/src/sync/account/testing/genesis-enable.test-support.ts"
import { deviceKeyring } from "../../memory-core/src/sync/genesis/vector.test-support.ts"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoPrincipal } from "../../omo-senpi/src/components/omo-sdk/contract/principal.ts"
import { type Approving, deviceApprove } from "../sdk-sync-approve"
import { approve as renderApprove } from "../sync-approve-cli"
import { classifyTerminal } from "../../omo-senpi/src/components/omo-sdk/terminal-check/check"
import {
  terminalPorts,
  virtualConsoleWorld,
  type World,
} from "../../omo-senpi/src/components/omo-sdk/terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import type { SyncContext } from "../sync-context"

const unused = (): never => {
  throw new Error("not used by this case")
}

const authority = { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() }

// The 5.2 check over a fake world: an admitted console unless a case swaps the world in.
const terminalOf = (world: () => World) => async () => classifyTerminal(terminalPorts(world()), TERMINAL_HOSTS)
const admittedTerminal = terminalOf(virtualConsoleWorld)

const portsOver = (
  context: () => Promise<SyncContext>,
  approving: Approving,
  terminal: SyncCorePorts["terminal"] = admittedTerminal,
): SyncCorePorts => ({
  context,
  engineStatus: unused,
  keptBack: unused,
  ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
  cwd: "/work",
  terminal,
  recovery: unused,
  enabling: unused,
  retiring: unused,
  approving,
})

function rootOver(
  context: () => Promise<SyncContext>,
  approving: Approving,
  principal?: OmoPrincipal,
  terminal: SyncCorePorts["terminal"] = admittedTerminal,
) {
  const ports = portsOver(context, approving, terminal)
  return assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: "/work",
      ...(principal === undefined ? {} : { principal }),
    },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
}

const row = (id: string, answered = false): PendingApproval => ({
  id,
  account: ACCOUNT,
  commitment: "c",
  answer: answered ? ({} as PendingApproval["answer"]) : null,
  reveal: null,
  expires_at: 1_000,
})

const pendingContext = (rows: readonly PendingApproval[]) => async (): Promise<SyncContext> => ({
  account: ACCOUNT,
  serviceDeviceId: "service-first",
  keyring: {} as SyncContext["keyring"],
  pinDir: "/pins",
  chain: {} as SyncContext["chain"],
  pairing: { ...({} as SyncContext["pairing"]), listPending: async () => [...rows] },
  authority,
})

// The ceremony as memory-core runs it, reduced to the decision point: it shows the code, waits for the person's answer,
// and appends only on yes. `ends` makes it stop before the code exists.
function scripted(
  options: { readonly ends?: ApproveOutcome; readonly now?: () => number; readonly gate?: Promise<void> } = {},
) {
  const appended: string[] = []
  const started: string[] = []
  const signals: (AbortSignal | undefined)[] = []
  const ended: string[] = []
  const firstEnd = Promise.withResolvers<undefined>()
  const firstStart = Promise.withResolvers<undefined>()
  const timers: { readonly atMs: number; readonly fire: () => void }[] = []
  const approving: Approving = {
    clock: { now: options.now ?? (() => 0) },
    run: async (_context, pendingId, confirmCode, signal) => {
      started.push(pendingId)
      signals.push(signal)
      firstStart.resolve(undefined)
      if (options.ends !== undefined) return options.ends
      await options.gate
      const accepted = await confirmCode("123456")
      ended.push(`${pendingId}:${accepted ? "accepted" : "declined"}`)
      firstEnd.resolve(undefined)
      if (!accepted) return { kind: "declined" }
      appended.push(pendingId)
      return { kind: "approved", seq: 7 }
    },
    schedule: (atMs, fire) => {
      const timer = { atMs, fire }
      timers.push(timer)
      return () => void timers.splice(timers.indexOf(timer), 1)
    },
  }
  // Fires every timer due by `atMs`, as the clock reaching it would; later ones stay.
  const reach = (atMs: number) => {
    const due = timers.filter((timer) => timer.atMs <= atMs)
    timers.splice(0, timers.length, ...timers.filter((timer) => timer.atMs > atMs))
    for (const timer of due) timer.fire()
  }
  return {
    approving,
    appended,
    started,
    ended,
    firstEnd: firstEnd.promise,
    firstStart: firstStart.promise,
    reach,
    timers,
    signals,
  }
}

describe("sync.approve and sync.confirmApproval on the omo SDK root", () => {
  test("#given one device waiting #when sync.approve runs #then it answers the code and a token, and nothing is appended until accept", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({})
    expect(ready).toMatchObject({
      kind: "ok",
      value: { ready: true, device: "p-1", code: "123456", expires_at: new Date(1_000).toISOString() },
    })
    expect(world.appended).toEqual([])
    if (ready.kind !== "ok") throw new Error("ready")
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toEqual({
      kind: "ok",
      value: { approved: true, device: "p-1" },
    })
    expect(world.appended).toEqual(["p-1"])
  })

  test("#given a ready approval #when the person declines #then nothing is appended and the token is spent", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({ id: "p-1" })
    if (ready.kind !== "ok") throw new Error("ready")
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: false })).toMatchObject({
      kind: "error",
      error: { code: "approval_denied", details: { reason: "declined" } },
    })
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(world.appended).toEqual([])
  })

  test("#given an accepted token #when it is used again #then it is refused and the approval is appended once", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    await root.sync.confirmApproval({ token: ready.value.token, accept: true })
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(world.appended).toEqual(["p-1"])
  })

  test("#given the request's expiry passed on the clock #when the person accepts #then it is refused as expired and nothing is appended", async () => {
    let now = 0
    const world = scripted({ now: () => now })
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    now = 1_000
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "approval_expired" },
    })
    expect(world.appended).toEqual([])
  })

  test("#given a token another root issued #when this root confirms it #then it is refused: a token is bound to its root", async () => {
    const world = scripted()
    const issuing = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await issuing.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    const other = rootOver(pendingContext([row("p-1")]), world.approving)
    expect(await other.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(world.appended).toEqual([])
  })

  test("#given the ceremony ends before a code exists #when sync.approve runs #then it answers a typed refusal without the engine's text", async () => {
    const expired = scripted({ ends: { kind: "expired" } })
    expect(await rootOver(pendingContext([row("p-1")]), expired.approving).sync.approve({})).toMatchObject({
      kind: "error",
      error: { code: "approval_expired" },
    })
    const refused = scripted({ ends: { kind: "refused", reason: "lower-layer-detail-7f3a" } })
    const answer = await rootOver(pendingContext([row("p-1")]), refused.approving).sync.approve({})
    expect(answer).toMatchObject({ kind: "error", error: { code: "approval_denied", details: { reason: "refused" } } })
    expect(JSON.stringify(answer)).not.toContain("lower-layer-detail-7f3a")
  })

  test("#given a token nobody answers #when the request's expiry is reached #then the ceremony is declined, nothing is appended and the token is gone", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    world.reach(999)
    expect(world.ended).toEqual([])
    world.reach(1_000)
    await world.firstEnd
    expect(world.ended).toEqual(["p-1:declined"])
    expect(world.appended).toEqual([])
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
  })

  test("#given a device whose approval this root already holds #when sync.approve runs for it again #then it is refused and no second ceremony starts", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({ id: "p-1" })
    if (ready.kind !== "ok") throw new Error("ready")
    for (const input of [{ id: "p-1" }, {}])
      expect(await root.sync.approve(input)).toMatchObject({
        kind: "error",
        error: { code: "conflict", details: { reason: "approval_in_progress", device: "p-1" } },
      })
    expect(world.started).toEqual(["p-1"])
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({ kind: "ok" })
  })

  test("#given a terminal the 5.2 check does not admit #when the person accepts #then it is refused, nothing is appended and the token still confirms from an admitted terminal", async () => {
    const world = scripted()
    let current: World = { ...virtualConsoleWorld(), terminal: null }
    const root = rootOver(
      pendingContext([row("p-1")]),
      world.approving,
      undefined,
      terminalOf(() => current),
    )
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { reason: "no_controlling_terminal" } },
    })
    expect([world.appended, world.ended]).toEqual([[], []])
    current = virtualConsoleWorld()
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: true })).toMatchObject({
      kind: "ok",
      value: { approved: true, device: "p-1" },
    })
    expect(world.appended).toEqual(["p-1"])
  })

  test("#given a terminal the 5.2 check does not admit #when the person declines #then the decline is taken and nothing is appended", async () => {
    const world = scripted()
    const root = rootOver(
      pendingContext([row("p-1")]),
      world.approving,
      undefined,
      terminalOf(() => ({ ...virtualConsoleWorld(), terminal: null })),
    )
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    expect(await root.sync.confirmApproval({ token: ready.value.token, accept: false })).toMatchObject({
      kind: "error",
      error: { code: "approval_denied", details: { reason: "declined" } },
    })
    expect(world.appended).toEqual([])
  })

  test("#given two sync.approve calls for one device at once #when both run #then one ceremony starts and the other is refused", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const [a, b] = await Promise.all([root.sync.approve({ id: "p-1" }), root.sync.approve({ id: "p-1" })])
    expect([a.kind, b.kind].sort()).toEqual(["error", "ok"])
    expect([a, b].find((answer) => answer.kind === "error")).toMatchObject({
      error: { code: "conflict", details: { reason: "approval_in_progress" } },
    })
    expect(world.started).toEqual(["p-1"])
  })

  test("#given a sync.approve cancelled before its code exists #when the code arrives #then it is declined, nothing is appended and the device can be approved again", async () => {
    const gate = Promise.withResolvers<undefined>()
    const world = scripted({ gate: gate.promise })
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const controller = new AbortController()
    const cancelled = root.sync.approve({ id: "p-1" }, { signal: controller.signal })
    await world.firstStart
    controller.abort()
    expect(await cancelled).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    gate.resolve(undefined)
    await world.firstEnd
    expect([world.ended, world.appended]).toEqual([["p-1:declined"], []])
    expect(await root.sync.approve({ id: "p-1" })).toMatchObject({ kind: "ok" })
    expect(world.started).toEqual(["p-1", "p-1"])
  })

  test("#given an answered approval #when it is confirmed #then its expiry timer is cleared", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error("ready")
    expect(world.timers).toHaveLength(1)
    await root.sync.confirmApproval({ token: ready.value.token, accept: true })
    expect(world.timers).toHaveLength(0)
  })

  test("#given one device held and two others waiting #when sync.approve names none #then it answers ambiguous_target, not approval_in_progress", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("a"), row("b"), row("c")]), world.approving)
    expect(await root.sync.approve({ id: "a" })).toMatchObject({ kind: "ok" })
    expect(await root.sync.approve({})).toMatchObject({ kind: "error", error: { code: "ambiguous_target" } })
  })

  test("#given a request already past its expiry when its code arrives #when sync.approve runs #then it answers approval_expired, declines the code and leaves the device free", async () => {
    const world = scripted({ now: () => 1_000 })
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    expect(await root.sync.approve({ id: "p-1" })).toMatchObject({ kind: "error", error: { code: "approval_expired" } })
    await world.firstEnd
    expect([world.ended, world.appended, world.timers]).toEqual([["p-1:declined"], [], []])
    expect(await root.sync.approve({ id: "p-1" })).toMatchObject({ kind: "error", error: { code: "approval_expired" } })
    expect(world.started).toEqual(["p-1", "p-1"])
  })

  test("#given a sync.approve cancelled while the waiting devices are read #when the read returns #then no ceremony starts and the device stays free", async () => {
    const world = scripted()
    const listed = Promise.withResolvers<undefined>()
    const base = pendingContext([row("p-1")])
    const slowContext = async (): Promise<SyncContext> => {
      const context = await base()
      return {
        ...context,
        pairing: {
          ...context.pairing,
          listPending: async () => {
            await listed.promise
            return [row("p-1")]
          },
        },
      }
    }
    const root = rootOver(slowContext, world.approving)
    const controller = new AbortController()
    const cancelled = root.sync.approve({ id: "p-1" }, { signal: controller.signal })
    controller.abort()
    expect(await cancelled).toMatchObject({ kind: "error", error: { code: "cancelled" } })
    listed.resolve(undefined)
    expect(await root.sync.approve({ id: "p-1" })).toMatchObject({ kind: "ok" })
    expect(world.started).toEqual(["p-1"])
  })

  test("#given a sync.approve with a signal #when its ceremony starts #then the ceremony gets that signal", async () => {
    const world = scripted()
    const root = rootOver(pendingContext([row("p-1")]), world.approving)
    const controller = new AbortController()
    expect(await root.sync.approve({ id: "p-1" }, { signal: controller.signal })).toMatchObject({ kind: "ok" })
    expect(world.signals[0]?.aborted).toBe(false)
    controller.abort()
    expect(world.signals[0]?.aborted).toBe(true)
  })

  test("#given which devices wait #when sync.approve picks one #then none, several and an unknown id are typed refusals and nothing is answered", async () => {
    const world = scripted()
    expect(await rootOver(pendingContext([row("done", true)]), world.approving).sync.approve({})).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "not_found" }),
    })
    expect(await rootOver(pendingContext([row("a"), row("b")]), world.approving).sync.approve({})).toMatchObject({
      kind: "error",
      error: { code: "ambiguous_target", details: { candidates: ["a", "b"] } },
    })
    expect(
      await rootOver(pendingContext([row("a"), row("b")]), world.approving).sync.approve({ id: "c" }),
    ).toMatchObject({ kind: "error", error: { code: "not_found", details: { candidates: ["a", "b"] } } })
    expect(world.started).toEqual([])
  })

  for (const principal of [
    { kind: "session", session_id: "sess-1" },
    { kind: "connector", binding: "binding-1" },
    { kind: "service" },
  ] as const) {
    test(`#given a ${principal.kind} root #when sync.approve or sync.confirmApproval runs #then the boundary refuses it before any device is answered`, async () => {
      const world = scripted()
      const root = rootOver(pendingContext([row("p-1")]), world.approving, principal)
      expect(await root.sync.approve({})).toMatchObject({ kind: "error", error: { code: "sender_not_allowed" } })
      expect(await root.sync.confirmApproval({ token: "t", accept: true })).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed" },
      })
      expect(world.started).toEqual([])
    })
  }
})

describe("sync.approve against the account service, with a second device joining", () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close()
  })

  // A ceremony clock whose sleep resolves on the next server write, never on time.
  const mailbox = () => {
    let queued = 0
    let waiter: (() => void) | undefined
    return {
      signal() {
        if (waiter === undefined) queued++
        else {
          const resolve = waiter
          waiter = undefined
          resolve()
        }
      },
      sleep: async () => {
        if (queued > 0) {
          queued--
          return
        }
        await new Promise<void>((resolve) => {
          waiter = resolve
        })
      },
      now: () => 0,
    }
  }

  async function pairing(accept: boolean) {
    const f = await fixture()
    cleanups.push(f.close)
    expect(await enableSync(f.input)).toEqual({ kind: "joined", created: true })
    const second = await deviceKeyring(20)
    const http = { baseUrl: f.server.url, token: () => f.server.tokenFor(principalOf(second), "service-second") }
    const approver = mailbox()
    const joining = mailbox()
    const opened = Promise.withResolvers<undefined>()
    f.server.onWrite = () => {
      approver.signal()
      joining.signal()
      if (f.server.pending().length > 0) opened.resolve(undefined)
    }
    const shown: string[] = []
    const joined = joinAccount({
      account: ACCOUNT,
      keyring: second,
      pinDir: join(f.input.pinDir, "second"),
      chain: createAccountHttp(http),
      pairing: createPairingHttp(http),
      clock: joining,
      showCode: (code) => void shown.push(code),
    })
    await opened.promise
    const root = rootOver(async () => ({ ...f.input, authority }), deviceApprove(approver))
    const ready = await root.sync.approve({})
    if (ready.kind !== "ok") throw new Error(JSON.stringify(ready))
    const before = f.entries.length
    const confirmed = await root.sync.confirmApproval({ token: ready.value.token, accept })
    const appended = f.entries.length - before
    // A declined device keeps waiting until its request expires, so only an accepted one is awaited; a waiting one
    // ends when the fixture's server stops, which is not what this test observes.
    if (!accept) joined.catch(() => undefined)
    const outcome = accept ? await joined : undefined
    f.server.onWrite = null
    return { code: ready.value.code, shown, confirmed, appended, outcome }
  }

  test("#given a second device asking to join #when the person sees the same code on both screens and accepts #then that device joins", async () => {
    const { code, shown, confirmed, appended, outcome } = await pairing(true)
    expect(shown).toEqual([code])
    expect(confirmed).toMatchObject({ kind: "ok", value: { approved: true } })
    expect(appended).toBe(1)
    expect(outcome).toEqual({ kind: "joined" })
  })

  test("#given a second device asking to join #when the person declines #then nothing is appended to the account's chain", async () => {
    const { confirmed, appended } = await pairing(false)
    expect(confirmed).toMatchObject({ kind: "error", error: { code: "approval_denied" } })
    expect(appended).toBe(0)
  })
})

describe("omo sync approve renders the two calls", () => {
  test("#given the comparison prompt cannot be answered (its input closed) #when it throws #then the CLI prints the message, declines the approval and exits 1", async () => {
    const world = scripted()
    const core = createSyncCore(portsOver(pendingContext([row("p-1")]), world.approving))
    const errors: string[] = []
    const exit = await renderApprove(
      {
        context: unused,
        clock: { now: () => 0, sleep: unused },
        output: unused,
        error: (line) => void errors.push(line),
        confirm: async () => {
          throw new Error("The prompt's input closed.")
        },
        interactive: true,
      },
      core,
      undefined,
      admittedTerminal,
    )
    expect(exit).toBe(1)
    expect(errors).toEqual(["The prompt's input closed."])
    expect([world.ended, world.appended]).toEqual([["p-1:declined"], []])
  })

  const cli = (errors: string[], confirm: () => Promise<boolean> = async () => true) => ({
    context: unused,
    clock: { now: () => 0, sleep: unused },
    output: () => undefined,
    error: (line: string) => void errors.push(line),
    confirm,
    interactive: true,
  })

  test("#given a terminal the 5.2 check does not admit #when omo sync approve runs #then it starts nothing, asks nothing and exits 2", async () => {
    const world = scripted()
    const core = createSyncCore(portsOver(pendingContext([row("p-1")]), world.approving))
    const errors: string[] = []
    let asked = 0
    const notAdmitted = terminalOf(() => ({ ...virtualConsoleWorld(), terminal: null }))
    const exit = await renderApprove(
      cli(errors, async () => {
        asked += 1
        return true
      }),
      core,
      undefined,
      notAdmitted,
    )
    expect([exit, asked, world.started]).toEqual([2, 0, []])
    expect(errors.length).toBeGreaterThan(0)
  })

  test("#given a terminal that stops being admitted after the code was shown #when the person accepts #then omo sync approve declines the approval and exits 2", async () => {
    const world = scripted()
    let current: World = virtualConsoleWorld()
    const core = createSyncCore(
      portsOver(
        pendingContext([row("p-1")]),
        world.approving,
        terminalOf(() => current),
      ),
    )
    const exit = await renderApprove(
      cli([], async () => {
        current = { ...virtualConsoleWorld(), terminal: null }
        return true
      }),
      core,
      undefined,
      admittedTerminal,
    )
    await world.firstEnd
    expect([exit, world.ended, world.appended]).toEqual([2, ["p-1:declined"], []])
  })
})
