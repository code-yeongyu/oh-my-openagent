import { engineState, MODELS, LEVELS } from "./thread-models"
import type {
  RemoteSessionRow,
  RemoteThreadSurface,
} from "../../../packages/omo-senpi/src/components/thread/remote/ports"
import { createRemoteThreadFixture } from "../../../packages/omo-senpi/src/components/thread/thread-remote-fixture"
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
  retire_session: "sessions.retire",
}

type Fn = (...args: never[]) => unknown

export function remotePort(recorder: Recorder): {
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
  const fixture = createRemoteThreadFixture()
  const { remote } = fixture.account({
    rows: [row, ...hereRows],
    online,
    live: [STUDIO_THREAD],
    devices,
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
  const offered = (rpc: unknown): Record<string, unknown> | undefined => {
    const type = Reflect.get(Object(rpc), "type")
    if (type === "get_available_models") return { models: MODELS.map((model) => ({ ...model })) }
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
          if (key === "sessionCommand") {
            const catalog = offered(args[2])
            if (catalog) return reply(args[2], catalog)
          }
          const [op, recorded] = named(...args)
          const { result } = recorder.record("remote", op, recorded)
          const code = refusalOf(result)
          if (code !== undefined) return refused(code)
          if (object === remote.client.sessions) {
            if (key === "read") return { kind: "ok", value: { entries: [], next_before: null } }
            if (key === "wait") return { kind: "ok", value: { outcome: "settled", status: "idle", waited_ms: 1 } }
            if (key === "get")
              return { kind: "ok", value: { thread: args[0], model: "fixture/model", reasoning: "low" } }
          }
          // A state the scenario states for the session's get_state is the device's answer (#14939's model switches).
          const rpc: unknown = key === "sessionCommand" ? args[2] : undefined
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
          ...(Reflect.get(rpc, "type") === "get_messages" ? { all: true } : {}),
          ...(Reflect.get(rpc, "type") === "set_model"
            ? { model: `${Reflect.get(rpc, "provider")}/${Reflect.get(rpc, "modelId")}` }
            : {}),
          ...Object.fromEntries(
            ["name", "archived", "level", "scope", "provider", "modelId", "force", "graceful", "wait_ms"]
              .filter((k) => Reflect.has(rpc, k))
              .map((k) => [k, Reflect.get(rpc, k)]),
          ),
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
            transfer: (input: { alias: string; to: { session_id: string }; expected_from?: string }) => [
              "aliases.move",
              {
                thread: input.to.session_id,
                alias: input.alias,
                ...(input.expected_from === undefined ? {} : { from: input.expected_from }),
              },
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
          name === "resolve"
            ? { address: first, ...(second === undefined ? {} : { scope: second }) }
            : typeof first === "string"
              ? { thread: first.replace(/^b\//, "studio/") }
              : {},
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
  return {
    remote: {
      ...remote,
      sessions,
      ...(aliases === undefined ? {} : { aliases }),
      client: { ...remote.client, sessions: clientSessions, devices: clientDevices },
    },
    dispose: fixture.cleanup,
  }
}
