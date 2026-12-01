import type {
  RemoteSessionRow,
  RemoteThreadSurface,
} from "../../../packages/omo-senpi/src/components/thread/remote/ports"
import { createRemoteThreadFixture } from "../../../packages/omo-senpi/src/components/thread/thread-remote-fixture"
import { CATALOG, engineState, LEVELS } from "./host"
import { nextActionFor, type RemoteCode, remoteFailure } from "../../../packages/omo-senpi/src/components/remote/codes"
import { scriptedAttach } from "../../../packages/omo-senpi/src/components/remote/testing/scripted-attach"
import { thisDeviceSession } from "../../../packages/omo-senpi/src/components/remote/this-device"
import type {
  FollowEvent,
  FollowOpts,
  RemoteStream,
  ThreadHandle,
} from "../../../packages/omo-senpi/src/components/remote/types"
import type { Recorder } from "./recorder"

// The thread core's cross-device port (RemoteThreadSurface) over the remote fixture's account, every member it reaches
// recorded in the table's vocabulary. The account holds one other device, "studio" (the fixture's device b), running
// thread t-2; a thread there is
// named in the trace by its address `studio/<durable id>`. An engine record sent to a device is named by its `type`
// (set_session_name is sessions.rename); a record with no port operation is refused loudly. Reads of the connection's
// own state (service status, this device, capabilities) carry no operation of the table and pass through unrecorded.

const STUDIO = { id: "b", label: "studio" } as const
const STUDIO_THREAD = "t-2"

const RPC_OPS: Readonly<Record<string, string>> = {
  set_session_name: "sessions.rename",
  prompt: "sessions.send",
  admit_external_message: "sessions.send",
  abort: "sessions.interrupt",
  interrupt: "sessions.interrupt",
  get_state: "sessions.get",
  get_protocol_info: "sessions.get",
  get_available_models: "sessions.get",
  get_messages: "sessions.read",
  get_entries: "sessions.read",
  open_session: "sessions.open",
  list_sessions: "sessions.list",
  find_session: "sessions.resolve",
  set_model: "sessions.setModel",
  set_thinking_level: "sessions.setReasoning",
  close_session: "sessions.close",
  unload_session: "sessions.close",
  set_session_archived: "sessions.archive",
}

type Fn = (...args: never[]) => unknown

export function remotePort(
  recorder: Recorder,
  clock: { readonly advance: (ms: number) => void } = { advance: () => undefined },
): {
  readonly remote: RemoteThreadSurface
  readonly dispose: () => Promise<void>
} {
  const given = recorder.given("remote")
  const online = !(given["device"] === STUDIO.label && given["online"] === false)
  const row: RemoteSessionRow = {
    device: STUDIO.id,
    session_id: STUDIO_THREAD,
    durable_id: STUDIO_THREAD,
    // `title` renames b's thread, e.g. to share a name with a thread on this device.
    title: typeof given["title"] === "string" ? given["title"] : `lane ${STUDIO_THREAD}`,
    project: "/work/studio",
    path: "/work/studio",
    state: "idle",
    updated_ms: 1_700_000_000_000,
  }
  // `given: {port: "remote", state: {here: [threads]}}` lists those threads of this device in the account listing too, as
  // the service lists every device's rows; without it the listing holds b's thread only.
  const here = Array.isArray(given["here"]) ? (given["here"] as readonly string[]) : []
  const hereRows = here.map((thread): RemoteSessionRow => ({
    ...row,
    device: "here",
    session_id: thread,
    durable_id: thread,
    title: `lane ${thread}`,
  }))
  // `devices: [{device, label, online?}]` adds devices to the roster; `devicesFail: true` makes the device reads fail as
  // a device service that is not installed answers.
  const devices = Array.isArray(given["devices"])
    ? (given["devices"] as readonly { device: string; label: string; online?: boolean }[]).map((device) => ({
        online: true,
        ...device,
      }))
    : []
  // This device's own service (#15689): `signed_out` is a device not signed in, `unreachable` a service that cannot answer.
  const service = given["service"]
  // `aliases: {<alias>: <thread>}` holds those aliases in the account's registry: `studio/<id>` held on b, any other
  // thread on this device.
  const held = (given["aliases"] ?? {}) as Readonly<Record<string, string>>
  const heldAliases = new Map(
    Object.entries(held).map(([alias, thread]) =>
      thread.startsWith(`${STUDIO.label}/`)
        ? [alias, { session_id: thread.slice(STUDIO.label.length + 1), device: STUDIO.id }]
        : [alias, { session_id: thread, device: "here" }],
    ),
  )
  const fixture = createRemoteThreadFixture()
  const { remote } = fixture.account({
    rows: [row, ...hereRows],
    online,
    live: [STUDIO_THREAD],
    devices,
    aliases: heldAliases,
    ...(given["devicesFail"] === true ? { devicesFail: true } : {}),
    // `listingFails: true`: the account listing (sessions.list) fails, as a device service that cannot read it does.
    ...(given["listingFails"] === true ? { failSessionsList: true } : {}),
    ...(service === "signed_out" ? { plan: "signed_out" } : {}),
    ...(service === "unreachable" ? { selfDevice: "throws" as const } : {}),
  })
  const label = (device: unknown): string => (device === STUDIO.id ? STUDIO.label : String(device))
  const address = (device: unknown, session: unknown): string => `${label(device)}/${String(session)}`
  const refusalOf = (result: unknown): string | undefined => {
    const code = Reflect.get(Object(result), "code")
    return typeof code === "string" ? code : undefined
  }
  // #14939: a session's model catalog and levels are reads of what the device offers, with no table operation; they are
  // answered from the host fake's catalog, so a model switch resolves the same models on either target.
  const offered = (rpc: unknown): Record<string, unknown> | undefined => {
    const type = Reflect.get(Object(rpc), "type")
    if (type === "get_available_models") return { models: CATALOG.map((model) => ({ ...model })) }
    if (type === "get_available_thinking_levels") return { levels: [...LEVELS] }
    return undefined
  }
  const reply = (rpc: unknown, data: Record<string, unknown>) => ({
    kind: "ok" as const,
    response: { type: "response", id: null, command: Reflect.get(Object(rpc), "type") ?? null, success: true, data },
  })
  const rpcOp = (rpc: unknown): string => {
    const type = String(Reflect.get(Object(rpc), "type"))
    const op = RPC_OPS[type]
    if (op === undefined) throw new Error(`fake remote: engine record ${type} has no port operation`)
    return op
  }
  const wrap = <T extends object>(
    target: T,
    ops: Readonly<Record<string, (...args: never[]) => [string, Record<string, unknown>]>>,
    refused: (code: string) => unknown,
  ): T =>
    new Proxy(target, {
      get: (object, key, receiver) => {
        const value = Reflect.get(object, key, receiver) as unknown
        const named = typeof key === "string" ? ops[key] : undefined
        if (typeof value !== "function" || named === undefined) return value
        return async (...args: never[]) => {
          const rpc: unknown = key === "sessionCommand" ? args[2] : undefined
          const catalog = offered(rpc)
          if (catalog !== undefined) return reply(rpc, catalog)
          const [op, recorded] = named(...args)
          const { result } = recorder.record("remote", op, recorded)
          const code = refusalOf(result)
          if (code !== undefined) return refused(code)
          // A state the scenario states for the session's get_state is the device's answer (#14939's model switches).
          if (Reflect.get(Object(rpc), "type") === "get_state" && typeof result === "object" && result !== null)
            return reply(rpc, { isStreaming: false, ...engineState(result as Record<string, unknown>) })
          return await (value as Fn).apply(object, args)
        }
      },
    })
  const deviceFilter = (filter?: { readonly device?: string }): [string, Record<string, unknown>] => [
    "sessions.list",
    filter?.device === undefined ? {} : { device: label(filter.device) },
  ]
  const commandRefusal = (code: string) => ({ kind: "refused", reason: code })
  const sessions = wrap(
    remote.sessions,
    {
      sessions: deviceFilter,
      listing: deviceFilter,
      devices: () => ["devices.list", {}],
      endpointCommand: (device: string, rpc: object) => [rpcOp(rpc), { device: label(device) }],
      sessionCommand: (device: string, session: string, rpc: object) => [
        rpcOp(rpc),
        {
          thread: address(device, session),
          ...(Reflect.get(rpc, "name") === undefined ? {} : { name: Reflect.get(rpc, "name") }),
          // A model switch names the model as provider/id, the form a caller passes it in.
          ...(Reflect.get(rpc, "type") === "set_model"
            ? { model: `${String(Reflect.get(rpc, "provider"))}/${String(Reflect.get(rpc, "modelId"))}` }
            : {}),
          ...(Reflect.get(rpc, "type") === "set_thinking_level" ? { level: Reflect.get(rpc, "level") } : {}),
        },
      ],
      read: (device: string, session: string) => ["sessions.read", { thread: address(device, session) }],
      locate: (device: string, engineId: string) => ["sessions.resolve", { thread: address(device, engineId) }],
      lookup: (device: string, durableId: string) => ["sessions.resolve", { thread: address(device, durableId) }],
      watch: (device: string, session: string) => ["sessions.follow", { thread: address(device, session) }],
      wake: (device: string, durableId: string) => ["sessions.send", { thread: address(device, durableId) }],
    },
    commandRefusal,
  )
  const aliasError = (code: string) => ({ kind: "error", error: { code, message: `fake alias registry: ${code}` } })
  const aliases =
    remote.aliases === undefined
      ? undefined
      : wrap(
          remote.aliases,
          {
            claim: (input: { alias: string; holder: { session_id: string } }) => [
              "aliases.set",
              { thread: input.holder.session_id, alias: input.alias },
            ],
            rename: (input: { session_id: string; to: string }) => [
              "aliases.set",
              { thread: input.session_id, alias: input.to },
            ],
            release: (input: { session_id: string; alias: string }) => [
              "aliases.clear",
              { thread: input.session_id, alias: input.alias },
            ],
            resolve: (alias: string) => ["aliases.resolve", { alias }],
            aliasesOf: (ids: readonly string[]) => ["aliases.resolve", { threads: ids }],
          },
          aliasError,
        )
  const clientSessions = wrap(
    remote.client.sessions,
    Object.fromEntries(
      Object.keys(remote.client.sessions).map((name) => [
        name,
        (first: unknown, second: unknown) => [
          `sessions.${name}`,
          name === "resolve" ? { address: first, ...(second === undefined ? {} : { scope: second }) } : {},
        ],
      ]),
    ),
    (code: string) => ({ kind: "error", error: { code, message: `fake remote client: ${code}` } }),
  )
  const clientDevices = wrap(
    remote.client.devices,
    { list: () => ["devices.list", {}], resolve: (idOrName: string) => ["devices.resolve", { device: idOrName }] },
    (code: string) => ({ kind: "error", error: { code, message: `fake remote client: ${code}` } }),
  )
  // sessions.follow (remote/follow.ts) as a stream: recorded as remote.sessions.follow {thread, from?: the receipt's
  // delivery id}, then the remote given's `follow` events and a settled end. A stated `"pending"` is a follow that does not
  // end: the virtual clock moves past any deadline and it holds until the call's signal ends it, as follow answers then.
  const followEvents = Array.isArray(given["follow"]) ? (given["follow"] as readonly FollowEvent[]) : []
  const followed = (thread: ThreadHandle, opts?: FollowOpts): RemoteStream<FollowEvent> => {
    const slash = thread.indexOf("/")
    const from = Reflect.get(Object(opts?.from), "delivery_id")
    const { result } = recorder.record("remote", "sessions.follow", {
      thread: address(thread.slice(0, slash), thread.slice(slash + 1)),
      ...(typeof from === "string" ? { from } : {}),
    })
    const signal = opts?.signal
    const cancelled: FollowEvent = {
      kind: "failed",
      failure: remoteFailure("cancelled", "The follow was cancelled.", nextActionFor("cancelled")),
    }
    return {
      stop: () => undefined,
      async *[Symbol.asyncIterator]() {
        if (signal?.aborted === true) return yield cancelled
        if (result === "pending") {
          await new Promise((resolve) => {
            signal?.addEventListener("abort", resolve, { once: true })
            clock.advance(60_000)
          })
          return yield cancelled
        }
        const code = refusalOf(result)
        if (code !== undefined)
          return yield {
            kind: "failed",
            failure: remoteFailure(
              code as RemoteCode,
              `fake remote follow: ${code}`,
              nextActionFor(code as RemoteCode),
            ),
          }
        yield* followEvents
        yield { kind: "end", outcome: { reason: "settled" } }
      },
    }
  }
  // attach (remote/attach.ts): recorded as remote.sessions.attach {thread}; its handle is the remote module's own
  // attachment over a scripted engine, so the root reads a real snapshot and its detach ends the attach.
  const attached = async (thread: ThreadHandle) => {
    const slash = thread.indexOf("/")
    const device = thread.slice(0, slash)
    const session = thread.slice(slash + 1)
    recorder.record("remote", "sessions.attach", { thread: address(device, session) })
    const engine = scriptedAttach({ device, session })
    return await thisDeviceSession({
      sender: { kind: "cli", uid: "0" },
      thread,
      attach: async () => engine.attach,
    }).attach()
  }
  return {
    remote: {
      ...remote,
      sessions,
      ...(aliases === undefined ? {} : { aliases }),
      client: {
        ...remote.client,
        sessions: { ...clientSessions, follow: followed },
        devices: clientDevices,
        attach: attached,
      },
    },
    dispose: fixture.cleanup,
  }
}
