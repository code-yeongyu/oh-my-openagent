import { afterEach, describe, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { connect, createServer, Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MessageChannel } from "node:worker_threads"
import { credentialLockPaths } from "@oh-my-opencode/account-core"
import type { DeviceAccountSource } from "../device-session/account-source"
import { accountSourceFromSelection } from "../device-session/selected-account-source"
import { attachDesktopSyncChannel } from "./channel"
import { openDesktopSyncAccount, type DesktopSyncEngineWire } from "./desktopSyncAccount"
import type { MemorySyncSelection } from "./hostSelection"
import { serveWorkerPort, workerMemorySyncSource } from "./workerPort"

// #13325: main retires the account on a live private channel (sign-out, then sign-in with the same or another
// account). The `retired` event ends that account; only a closed stream ends the channel, so the engine reaches the
// next account without a restart.

const origin = "https://api.example.test"
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

const descriptor = (account: string) => ({
  genesis: "unsupported",
  rpId: null,
  userName: null,
  serviceOrigin: origin,
  accountId: account,
  serviceDeviceId: `device-${account}`,
  syncPrincipalId: `principal-${account}`,
  publicKeys: { signing: `signing-${account}`, sealing: `sealing-${account}` },
  generation: `generation-${account}`,
  incarnation: `incarnation-${account}`,
})

/** Main behind the desktop bridge: one engine stream, a child per signed-in account, `retired` when it ends. */
async function desktopMain() {
  const home = await mkdtemp(join(tmpdir(), "omo-desktop-rollover-"))
  const paths = credentialLockPaths(origin, home)
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  const record = (account: string | null) =>
    writeFile(
      paths.desktopRecord,
      JSON.stringify(
        account === null
          ? {
              version: 1,
              state: "cleared",
              generation: "cleared",
              incarnation: "cleared",
              accountId: null,
              serviceDeviceId: null,
              publicKeys: null,
            }
          : (({ generation, incarnation, accountId, serviceDeviceId, publicKeys }) => ({
              version: 1,
              state: "active",
              generation,
              incarnation,
              accountId,
              serviceDeviceId,
              publicKeys,
            }))(descriptor(account)),
      ),
    )
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("missing test endpoint")
  const accepted = once(server, "connection")
  const engine = connect(address.port, "127.0.0.1")
  const [peer] = await accepted
  server.close()
  if (!(peer instanceof Socket)) throw new Error("missing peer")
  cleanups.push(async () => {
    engine.destroy()
    peer.destroy()
    await rm(home, { recursive: true, force: true })
  })
  let account: string | null = null
  let handles = 0
  // Every request main receives, and one operationBegin main may hold unanswered (to cross its reply with `retired`).
  const received: { op: string; handle?: string }[] = []
  let held: { readonly arrived: PromiseWithResolvers<number>; id?: number } | undefined
  const send = (frame: unknown) => peer.write(`${JSON.stringify(frame)}\n`)
  let pending = ""
  peer.setEncoding("utf8")
  peer.on("data", (chunk: string) => {
    pending += chunk
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const packet = JSON.parse(pending.slice(0, end))
      pending = pending.slice(end + 1)
      if (packet.op === "bootstrap") {
        send({ id: packet.id, ok: true, value: { child: "engine-capability" } })
        continue
      }
      const op = packet.request.op
      received.push({ op, handle: packet.request.handle })
      if (held !== undefined && held.id === undefined && op === "operationBegin" && account !== null) {
        held.id = packet.id
        held.arrived.resolve(packet.id)
        continue
      }
      if (account === null && op !== "operationCancel" && op !== "operationEnd") {
        send({ id: packet.id, ok: false, reason: "refused" })
        continue
      }
      const value =
        op === "descriptor"
          ? descriptor(account ?? "")
          : op === "operationBegin"
            ? { handle: `handle-${++handles}` }
            : op === "service"
              ? {}
              : null
      send({ id: packet.id, ok: true, value })
    }
  })
  return {
    home,
    engine,
    received,
    /** Hold main's answer to the next operationBegin; `answer` sends it later, with the handle it would have issued. */
    holdNextBegin() {
      const hold = { arrived: Promise.withResolvers<number>() } as {
        arrived: PromiseWithResolvers<number>
        id?: number
      }
      held = hold
      return {
        arrived: hold.arrived.promise,
        answer: () => {
          const handle = `handle-${++handles}`
          send({ id: hold.id, ok: true, value: { handle } })
          return handle
        },
      }
    },
    async signIn(next: string) {
      await record(next)
      account = next
    },
    async signOut() {
      await record(null)
      account = null
      send({ event: "retired", child: "engine-capability" })
    },
  }
}

const cliCanary = (): DeviceAccountSource => {
  throw new Error("the CLI credential source was constructed on a desktop host")
}

async function mainThreadSelection(engine: Socket): Promise<MemorySyncSelection> {
  const attached = await attachDesktopSyncChannel(engine)
  if (attached.kind !== "connected") throw new Error("channel unavailable")
  cleanups.push(() => attached.channel.close())
  return { kind: "desktop", channel: attached.channel }
}

async function workerSelection(engine: Socket): Promise<MemorySyncSelection> {
  const host = mainThreadSelection(engine)
  const { port1, port2 } = new MessageChannel()
  const closed = new AbortController()
  serveWorkerPort(host, port1, closed.signal)
  cleanups.push(() => {
    closed.abort()
    port1.close()
    port2.close()
  })
  return workerMemorySyncSource(port2)
}

const aborted = (signal: AbortSignal) =>
  signal.aborted ? Promise.resolve() : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))

describe("an account rollover on a live desktop channel (#13325)", () => {
  for (const [where, select] of [
    ["the main thread", mainThreadSelection],
    ["a session Worker", workerSelection],
  ] as const) {
    for (const [rollover, next] of [
      ["sign-out then sign-in with another account", "account-2"],
      ["sign-out then sign-in with the same account", "account-1"],
    ] as const) {
      test(`${where}: ${rollover} reaches the new account without a restart`, async () => {
        const main = await desktopMain()
        await main.signIn("account-1")
        const selection = await select(main.engine)
        if (selection.kind !== "desktop") throw new Error(`selection ${selection.kind}`)
        const source = accountSourceFromSelection({
          selection: async () => selection,
          cli: cliCanary,
          openAccount: (wire: DesktopSyncEngineWire) => openDesktopSyncAccount(wire, main.home),
        })
        const first = await source()
        if (first === null || first.kind !== "desktop") throw new Error(`first account ${JSON.stringify(first)}`)
        expect(first.descriptor.accountId).toBe("account-1")
        let ended = 0
        first.signal.addEventListener("abort", () => (ended += 1))

        // when: main retires the account and keeps the channel
        await main.signOut()
        await aborted(first.signal)

        // then: the old account ended, the channel did not, and a refused describe reads as signed out (null) on
        // both threads: no error, which the sync runner would treat as a failure rather than signed out
        expect(await source()).toBeNull()
        expect(selection.channel.signal.aborted).toBe(false)
        await main.signIn(next)
        const second = await source()
        if (second === null || second.kind !== "desktop") throw new Error(`second account ${JSON.stringify(second)}`)
        expect(second).not.toBe(first)
        expect(second.descriptor.accountId).toBe(next)
        expect(await second.isCurrent()).toBe(true)
        expect(second.signal.aborted).toBe(false)
        expect(ended).toBe(1)
      })
    }
  }

  for (const [where, select] of [
    ["the main thread", mainThreadSelection],
    ["a session Worker", workerSelection],
  ] as const) {
    test(`${where}: an account replaced without a retired event ends, and stops listening for one`, async () => {
      const main = await desktopMain()
      await main.signIn("account-1")
      const selection = await select(main.engine)
      if (selection.kind !== "desktop") throw new Error(`selection ${selection.kind}`)
      const source = accountSourceFromSelection({
        selection: async () => selection,
        cli: cliCanary,
        openAccount: (wire: DesktopSyncEngineWire) => openDesktopSyncAccount(wire, main.home),
      })
      const first = await source()
      if (first === null || first.kind !== "desktop") throw new Error(`first account ${JSON.stringify(first)}`)
      let ended = 0
      first.signal.addEventListener("abort", () => (ended += 1))

      // when: main moves to another account and sends no `retired` (its describe and record changed)
      await main.signIn("account-2")
      const second = await source()

      // then: the source replaced the account, and the replaced one ended exactly once
      if (second === null || second.kind !== "desktop") throw new Error(`second account ${JSON.stringify(second)}`)
      expect(second.descriptor.accountId).toBe("account-2")
      expect(first.signal.aborted).toBe(true)
      expect(ended).toBe(1)
      expect(second.signal.aborted).toBe(false)
      expect(selection.channel.signal.aborted).toBe(false)
    })
  }

  test("a session Worker: an operationBegin whose reply crosses main's retirement leaves no handle the Worker can use", async () => {
    const main = await desktopMain()
    await main.signIn("account-1")
    const selection = await workerSelection(main.engine)
    if (selection.kind !== "desktop") throw new Error(`selection ${selection.kind}`)
    const hold = main.holdNextBegin()
    const begin = selection.channel.request({ op: "operationBegin" })
    await hold.arrived

    // when: main retires the account, then answers the begin it received before retiring
    await main.signOut()
    const stale = hold.answer()

    // then: the Worker gets no handle from the old account, and the host never forwards that handle to main
    expect(
      await begin.then(
        () => "resolved",
        (error: unknown) => (error instanceof Error ? error.name : String(error)),
      ),
    ).toBe("DesktopSyncRefused")
    await main.signIn("account-2")
    expect(await selection.channel.request({ op: "service", handle: stale, data: {} }).catch(() => "refused")).toBe(
      "refused",
    )
    expect(main.received.filter((request) => request.handle === stale)).toEqual([])
  })

  test("a closed stream still ends the channel for good", async () => {
    const main = await desktopMain()
    await main.signIn("account-1")
    const selection = await mainThreadSelection(main.engine)
    if (selection.kind !== "desktop") throw new Error(`selection ${selection.kind}`)
    const source = accountSourceFromSelection({
      selection: async () => selection,
      cli: cliCanary,
      openAccount: (wire: DesktopSyncEngineWire) => openDesktopSyncAccount(wire, main.home),
    })
    expect((await source())?.kind).toBe("desktop")
    main.engine.destroy()
    await aborted(selection.channel.signal)
    expect(await source()).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
  })
})

// #16582 F8: the host's desktop channel serves every session Worker for the host's lifetime; each Worker's retire
// listener on the channel's signal must leave with that Worker's port.
test("#given one desktop channel kept across Workers #when three Worker ports are served and closed #then the channel's signal holds no listener of theirs", async () => {
  const lifetime = new AbortController()
  const signal = lifetime.signal
  let listening = 0
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    listening += 1
    add(...args)
  }) as AbortSignal["addEventListener"]
  signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    listening -= 1
    remove(...args)
  }) as AbortSignal["removeEventListener"]
  const channel: DesktopSyncEngineWire = {
    signal,
    request: async () => null,
    onEvent: () => () => undefined,
    close: () => undefined,
  }
  const selection: Promise<MemorySyncSelection> = Promise.resolve({ kind: "desktop", channel })
  for (let i = 0; i < 3; i++) {
    const { port1, port2 } = new MessageChannel()
    const closed = new AbortController()
    const outcome = once(port2, "message")
    serveWorkerPort(selection, port1, closed.signal)
    expect((await outcome)[0]).toEqual({ kind: "outcome", outcome: "desktop" })
    closed.abort()
    port1.close()
    port2.close()
  }
  expect(listening).toBe(0)
})
