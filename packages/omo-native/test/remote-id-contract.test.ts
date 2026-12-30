import { describe, expect, spyOn, test } from "bun:test"
import { existsSync, readdirSync, statSync } from "node:fs"
import { Server } from "node:net"
import { dirname } from "node:path"
import { awaitWithinTestBudget } from "../../../test-support/test-deadline"
import { connectDeviceService } from "../../device-service-core/src/index.ts"
import { startFakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import {
  defaultWorld,
  OFFLINE_PEER,
  PEER,
  SESSION_ID,
} from "../../device-service-core/test/local-api/conformance/world.ts"
import { prepareRemoteAttach, REMOTE_EXIT } from "../remote-cli"
import { owners, privateDir, run, SIGNED_IN, useRemoteCliCleanup } from "./remote-cli-harness"

useRemoteCliCleanup()

const DURABLE = "durable-session-42"
const MODEL = { provider: "test", id: "model" }

// `duplicate` lists DURABLE on a second device too: another device of the account, or this device ("dev-self").
async function owner(duplicate: false | "other" | "self" = false) {
  const world = defaultWorld()
  const session = world.sessions[0]
  const row = world.listing.revisions.at(-1)?.rows.find((item) => item.device === PEER)
  if (session === undefined || row === undefined) throw new Error("missing conformance session")
  const applied = [{ state: "engine_applied", retryable: false }] as const
  const fake = await startFakeOwner({
    stateDir: privateDir(),
    world: {
      ...world,
      // The conformance owner implements locate, but not the newer single-probe request field.
      service_version: "0.1.12",
      // A second holder is a device of the account: the module drops the rows of a device the roster no longer has.
      devices: world.devices.filter(
        (device) => device.device === PEER || (duplicate === "other" && device.device === OFFLINE_PEER),
      ),
      listing: {
        revisions: [
          {
            rows: [
              { ...row, durable_id: DURABLE },
              ...(duplicate === false
                ? []
                : [{ ...row, device: duplicate === "other" ? OFFLINE_PEER : "dev-self", durable_id: DURABLE }]),
            ],
            incomplete: [],
          },
        ],
        devices: { [PEER]: "answered" },
      },
      endpoints: { [PEER]: [SESSION_ID] },
      primary: { [PEER]: SESSION_ID },
      located: { [PEER]: { [DURABLE]: SESSION_ID } },
      endpointCommand: { data: { state: { durableSessionId: DURABLE } }, outcome: applied },
      sessions: [
        {
          ...session,
          records: [],
          outcome: applied,
          delegated: {
            data: {
              models: [MODEL],
              ...MODEL,
              // get_state's fields (#14939): the switch to MODEL is in effect.
              model: MODEL,
              thinkingLevel: "off",
              pendingModelSwitch: null,
              isStreaming: false,
              disposition: "started",
              turnId: "turn-42",
              outcome: "unloaded",
              sessionPath: "/work/session.jsonl",
            },
            frames: [],
          },
        },
      ],
    },
  })
  owners.push(fake)
  return fake
}

type CloseSeen = { fired?: number }

// The servers a call starts listening, captured by identity (#15681, #15693): whatever listens during `run` is the attach
// endpoint's server, on every platform (a socket path here, a named pipe derived from it on Windows), so nothing matches
// on an address. Each one's 'close' event is when remote-attach removes the endpoint's directory (synchronously in the
// server.close callback), so after `closed` the removal has happened or never will.
async function capturingListeners<T>(
  run: () => Promise<T>,
): Promise<{ readonly value: T; readonly servers: readonly Server[] }> {
  const servers: Server[] = []
  const listen = Server.prototype.listen
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return (listen as (...a: unknown[]) => Server).apply(this, args)
  })
  try {
    return { value: await run(), servers }
  } finally {
    spy.mockRestore()
  }
}

function observeClose(server: Server): { readonly seen: CloseSeen; readonly closed: Promise<void> } {
  const seen: CloseSeen = {}
  const closed = new Promise<void>((resolve) => {
    server.once("close", () => {
      seen.fired = performance.now()
      resolve()
    })
  })
  return { seen, closed }
}

// What a wait-out leaves to read: whether the endpoint still exists, and what its server did since the service closed.
function closeDiagnostics(endpoint: string, closedAt: number, server: Server, close: CloseSeen): string {
  const after = (at?: number) => (at === undefined ? "never" : `${(at - closedAt).toFixed(1)} ms after the close`)
  let left: string
  try {
    const entries = readdirSync(endpoint).join(", ")
    left = `still exists (${statSync(endpoint).isDirectory() ? "a directory" : "a file"} holding [${entries}])`
  } catch (error) {
    left = existsSync(endpoint) ? `still exists (${String(error)})` : "is gone"
  }
  return `the attach endpoint ${endpoint} ${left}; its server is ${server.listening ? "STILL LISTENING" : "not listening"}, its close event fired: ${after(close.fired)}`
}

describe("#13010 remote CLI session identity", () => {
  // #13409: the model rides on the one open_session (the engine's launch profile), so no later model step can miss the
  // session whose durable id differs from its attach key.
  test("open --model succeeds when its durable ID differs from its attach key", async () => {
    const fake = await owner()
    const result = await run(["open", PEER, "--project", "/work/b", "--model", "test/model", "--json"], fake.stateDir)
    expect({ code: result.code, json: JSON.parse(result.out.join("")) }).toMatchObject({
      code: REMOTE_EXIT.ok,
      // --json prints the client's OpenResult: the thread as <device>/<listing key> and the model it opened on.
      json: { thread: `${PEER}/${SESSION_ID}`, model: MODEL },
    })
    expect(JSON.stringify(fake.state.commands)).not.toContain("set_model")
  })

  test("#given a session no device lists #when a verb addresses it #then it refuses not_found without sending a command", async () => {
    const fake = await owner()
    const result = await run(["interrupt", "missing-session", "--json"], fake.stateDir)
    expect({ code: result.code, json: JSON.parse(result.out.join("")), commands: fake.state.commands }).toMatchObject({
      code: REMOTE_EXIT.failed,
      json: { kind: "error", code: "not_found" },
      commands: [],
    })
  })

  // A session verb never picks one of two holders of one durable id (close --force must not land on a sealed copy):
  // ambiguous_target naming both, and nothing is sent (#14305 review L2, the module's unique_holder).
  // #14305 delta review H2: this device counts as a holder too (a thread brought here leaves a sealed copy behind).
  test.each([
    ["other", ["interrupt", DURABLE]],
    ["self", ["interrupt", DURABLE]],
    ["self", ["close", DURABLE, "--force"]],
    ["self", ["send", DURABLE, "hello", "--no-wait"]],
  ] as const)(
    "#given the same durable id listed by another device and %s #when %p addresses it #then it refuses ambiguous_target and sends nothing",
    async (second, args) => {
      const fake = await owner(second)
      const result = await run([...args, "--json"], fake.stateDir)
      expect({ code: result.code, json: JSON.parse(result.out.join("")), commands: fake.state.commands }).toMatchObject(
        {
          code: REMOTE_EXIT.failed,
          json: { kind: "error", code: "ambiguous_target" },
          commands: [],
        },
      )
    },
  )

  test.each([
    ["send", ["hello", "--no-wait"]],
    ["model", ["test/model"]],
    ["interrupt", []],
    ["close", []],
  ] as const)("%s accepts the durable ID and both device-prefixed ID forms", async (verb, tail) => {
    const fake = await owner()
    for (const target of [DURABLE, `${PEER}/${DURABLE}`, `${PEER}/${SESSION_ID}`]) {
      const result = await run([verb, target, ...tail, "--json"], fake.stateDir)
      expect({ target, code: result.code, json: result.out.map((line) => JSON.parse(line)) }).toMatchObject({
        target,
        code: REMOTE_EXIT.ok,
        // A listing key typed behind its device names the session by that key, as before the address module (#14305
        // review L2); any other form names it by its durable id.
        json: [{ thread: `${PEER}/${target === `${PEER}/${SESSION_ID}` ? SESSION_ID : DURABLE}` }],
      })
    }
  })

  test("attach accepts the durable ID and both device-prefixed ID forms", async () => {
    const fake = await owner()
    for (const target of [DURABLE, `${PEER}/${DURABLE}`, `${PEER}/${SESSION_ID}`]) {
      const service = await connectDeviceService({ version: "5.1.72", stateDir: fake.stateDir })
      const { value: prepared, servers } = await capturingListeners(() =>
        prepareRemoteAttach(
          {
            accountShow: async () => SIGNED_IN,
            stateDir: fake.stateDir,
            connect: async () => service,
            now: () => 0,
            output: () => {},
            write: () => {},
            error: () => {},
          },
          [target],
        ),
      )
      try {
        expect(typeof prepared).toBe("object")
        if (typeof prepared === "number") return
        // The attach port only borrowed the CLI's own connection (#13761): it still answers.
        expect((await service.status()).state).toBe("connected")
        const socket = prepared.engineArgs[1]
        if (socket === undefined) throw new Error("attach did not name its endpoint")
        const endpoint = dirname(socket)
        expect(existsSync(endpoint)).toBe(true)
        // Closing the service ends the attach (#13414 4c-2: the client's attach owns the endpoint), and the attach's end
        // removes the endpoint's directory.
        // The attach started exactly one server, its endpoint's, and it is listening.
        expect(servers.length).toBe(1)
        const server = servers[0] as Server
        expect(server.listening).toBe(true)
        const close = observeClose(server)
        const closedAt = performance.now()
        service.close()
        await awaitWithinTestBudget(close.closed, "the attach endpoint server's close").catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error)
          throw new Error(`${reason}: ${closeDiagnostics(endpoint, closedAt, server, close.seen)}`)
        })
        expect(existsSync(endpoint)).toBe(false)
      } finally {
        service.close()
      }
    }
  })
})
