import { afterEach, describe, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { connect, createServer, Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MessageChannel } from "node:worker_threads"
import { credentialLockPaths } from "@oh-my-opencode/account-core"
import { attachDesktopSyncChannel } from "./desktop-sync/channel"
import { openDesktopSyncAccount } from "./desktop-sync/desktopSyncAccount"
import { readFrames, writeFrame } from "./desktop-sync/framing"
import { serveWorkerPort, workerMemorySyncSource } from "./desktop-sync/workerPort"
import type { SyncRpcAccount } from "./sync-rpc-ports"
import { disposeSyncRpcFixtures, owner, setup } from "./sync-rpc-test-support"

const DEVICE = { device_id: "device-2", sealing_key: "s".repeat(43) }
const CODE = "0123456789012345678901234"
const DESCRIPTOR = {
  genesis: "unsupported",
  rpId: null,
  userName: null,
  serviceOrigin: "https://api.example.test",
  accountId: "account-1",
  serviceDeviceId: "device-1",
  syncPrincipalId: "principal-1",
  publicKeys: { signing: "signing-1", sealing: "e".repeat(43) },
  generation: "generation-1",
  incarnation: "incarnation-1",
}
const WRAP = Buffer.from("sealed").toString("base64url")

type Request = { readonly op: string; readonly handle?: string; readonly data?: Record<string, unknown> }
type Answers = {
  /** What main answers a key operation; a missing one is refused as an operation the person did not confirm. */
  readonly keys?: Record<string, unknown>
  readonly wrap?: { readonly epoch: number; readonly wrapped_key: string } | null
  /** The descriptor's two flags, when main does not send both as a desktop with the device list does. */
  readonly flags?: Record<string, unknown>
}

const closers: (() => Promise<void> | void)[] = []
afterEach(async () => {
  await disposeSyncRpcFixtures()
  for (const close of closers.splice(0)) await close()
})

/**
 * The engine's account behind both real hops of a session: the private socket with its framing and bootstrap, and the
 * session Worker's message port. Only desktop main's answers are scripted, frame by frame.
 */
async function sessionAccount(
  answers: Answers,
): Promise<{ readonly account: SyncRpcAccount; readonly sent: Request[] }> {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("missing test endpoint")
  const accepted = once(server, "connection")
  const stream = connect(address.port, "127.0.0.1")
  const [main] = await accepted
  server.close()
  if (!(main instanceof Socket)) throw new Error("missing peer")
  const sent: Request[] = []
  let handles = 0
  const answer = (request: Request): unknown => {
    switch (request.op) {
      case "descriptor":
        return { ...DESCRIPTOR, ...(answers.flags ?? { deviceListKeys: "supported", ceremonyIntent: "enforced" }) }
      case "operationBegin":
        handles += 1
        return { handle: `h-${handles}` }
      case "keys":
        return answers.keys?.[String(request.data?.["op"])] ?? { ok: false, reason: "refused" }
      case "service":
        return { kind: "json", status: 200, body: { key_path: "wraps", current_epoch: 2, wrap: answers.wrap ?? null } }
      case "keyring":
        return { op: "unseal", plaintext: Buffer.from("opened").toString("base64url") }
      default:
        return {}
    }
  }
  readFrames(
    main,
    (packet) => {
      const { id, op, request } = packet as { id: number; op: string; request: Request }
      if (op === "bootstrap") return writeFrame(main, { id, ok: true, value: { child: "child-1" } })
      sent.push(request)
      writeFrame(main, { id, ok: true, value: answer(request) })
    },
    () => main.destroy(),
  )
  const attached = await attachDesktopSyncChannel(stream)
  if (attached.kind !== "connected") throw new Error("the channel did not attach")
  const { port1, port2 } = new MessageChannel()
  const closed = new AbortController()
  port1.once("close", () => closed.abort())
  serveWorkerPort(Promise.resolve({ kind: "desktop", channel: attached.channel }), port1, closed.signal)
  const selection = await workerMemorySyncSource(port2)
  if (selection.kind !== "desktop") throw new Error("the Worker port offered no desktop account")
  // The durable record main keeps for the signed-in account: the engine's boundary reads it before every answer.
  const home = await mkdtemp(join(tmpdir(), "omo-sync-keys-"))
  const { directory, desktopRecord } = credentialLockPaths(DESCRIPTOR.serviceOrigin, home)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const { generation, incarnation, accountId, serviceDeviceId, publicKeys } = DESCRIPTOR
  const record = { version: 1, state: "active", generation, incarnation, accountId, serviceDeviceId, publicKeys }
  await writeFile(desktopRecord, JSON.stringify(record))
  closers.push(async () => {
    port2.close()
    attached.channel.close()
    main.destroy()
    await rm(home, { recursive: true, force: true })
  })
  return { account: await openDesktopSyncAccount(selection.channel, home), sent }
}

const keysSent = (sent: readonly Request[]) => sent.filter((request) => request.op === "keys").map(({ data }) => data)

async function rpc(answers: Answers) {
  const { account, sent } = await sessionAccount(answers)
  let enabled = 0
  const f = await setup({
    source: async () => account,
    runtime: {
      ...(await setup()).runtime,
      enableSync: async () => {
        enabled += 1
        return { kind: "joined" }
      },
    },
  })
  const { context } = owner("desktop")
  return { call: (verb: string, data: unknown = {}) => f.call(verb, context, data), sent, enabled: () => enabled }
}

describe("omo.memory.sync.keys over the desktop's private channel", () => {
  test.each([
    [{ action: "enable" }, { op: "enable" }],
    [{ action: "confirm_pairing" }, { op: "confirmPairing" }],
    [
      { action: "add", device: DEVICE },
      { op: "addDevice", device: DEVICE },
    ],
    [
      { action: "remove", deviceId: "device-2" },
      { op: "removeDevice", deviceId: "device-2" },
    ],
  ])(
    "#given a confirmed change %j #when it is asked for #then main receives exactly %j on the operation's handle",
    async (request, data) => {
      const f = await rpc({ keys: { [data.op]: { ok: true } } })

      expect(await f.call("keys", request)).toEqual({ kind: "done" })

      expect(keysSent(f.sent)).toEqual([data])
      const begun = f.sent.filter(({ op }) => op === "operationBegin").length
      expect(f.sent.find(({ op }) => op === "keys")?.handle).toBe(`h-${begun}`)
    },
  )

  test("#given a change the person did not confirm #when it is asked for #then the refusal is typed and nothing else is sent", async () => {
    const f = await rpc({})

    expect(await f.call("keys", { action: "remove", deviceId: "device-2" })).toEqual({
      kind: "keys_refused",
      code: "refused",
    })
    expect(keysSent(f.sent)).toEqual([{ op: "removeDevice", deviceId: "device-2" }])
  })

  test("#given a joining device #when it asks for its code #then it gets the code and itself as a member adds it", async () => {
    const f = await rpc({ keys: { pairingCode: { ok: true, code: CODE } } })

    expect(await f.call("keys", { action: "pairing_code" })).toEqual({
      kind: "pairing_code",
      code: CODE,
      device: { device_id: "device-1", sealing_key: "e".repeat(43) },
    })
  })

  test("#given a wrap at epoch 2 #when the device refreshes #then it opens that wrap under the service's device id", async () => {
    const f = await rpc({ keys: { refresh: { ok: true } }, wrap: { epoch: 2, wrapped_key: WRAP } })

    expect(await f.call("keys", { action: "refresh" })).toEqual({ kind: "refreshed", epoch: 2 })
    expect(f.sent.filter(({ op }) => op === "keyring").map(({ data }) => data)).toEqual([
      { op: "unseal", wrap: WRAP, binding: { account: "account-1", epoch: 2, id: "device-1" } },
    ])
  })

  test("#given a device the list no longer names #when it refreshes #then it is refused and opens nothing", async () => {
    const f = await rpc({
      keys: { refresh: { ok: false, reason: "recipient_not_listed" } },
      wrap: { epoch: 1, wrapped_key: WRAP },
    })

    expect(await f.call("keys", { action: "refresh" })).toEqual({ kind: "keys_refused", code: "recipient_not_listed" })
    expect(f.sent.some(({ op }) => op === "keyring")).toBe(false)
  })

  test.each([
    { action: "migrate" },
    { action: "add" },
    { action: "add", device: { ...DEVICE, wrapped_key: WRAP } },
    { action: "confirm_pairing", code: CODE },
  ])("#given the request %j #when it arrives #then nothing reaches main", async (request) => {
    const f = await rpc({})

    expect(await f.call("keys", request)).toMatchObject({ kind: "refused" })
    expect(keysSent(f.sent)).toEqual([])
  })
})

describe("which key operations an account gets", () => {
  test.each([
    [{}],
    [{ deviceListKeys: "later", ceremonyIntent: "enforced" }],
    [{ deviceListKeys: "supported" }],
    [{ deviceListKeys: "supported", ceremonyIntent: "yes" }],
  ])(
    "#given a desktop that sends the flags %j #when sync is turned on #then the chain runs and main is asked for no key operation",
    async (flags) => {
      const f = await rpc({ flags })

      expect(await f.call("features")).toEqual({ features: ["enable-method", "acknowledge", "disable"] })
      expect(await f.call("enable")).toEqual({ kind: "joined" })
      expect(await f.call("keys", { action: "enable" })).toEqual({ kind: "keys_refused", code: "not_launched" })
      expect(keysSent(f.sent)).toEqual([])
    },
  )

  test("#given an account on the keyring chain #when sync is turned on #then the chain still runs", async () => {
    const f = await rpc({ keys: { refresh: { ok: false, reason: "chain_path" } } })

    expect(await f.call("features")).toMatchObject({ features: expect.arrayContaining(["device-list"]) })
    expect(await f.call("enable")).toEqual({ kind: "joined" })
    expect(f.enabled()).toBe(1)
  })

  test.each([[{ ok: true }], [{ ok: false, reason: "list_missing" }]])(
    "#given an account on the device list (refresh answers %j) #when the chain's enable is called #then no chain ceremony starts",
    async (refresh) => {
      const f = await rpc({ keys: { refresh } })

      expect(await f.call("enable")).toMatchObject({ kind: "refused" })
      expect(f.enabled()).toBe(0)
    },
  )
})
