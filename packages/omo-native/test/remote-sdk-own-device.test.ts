import { cpSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, expect, test } from "bun:test"
import { withContractHost } from "../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import { freshStateDir, listenRaw, startOwner } from "../../device-service-core/test/local-api/support.ts"
import { type EngineRecord, handleOf } from "../remote-sdk.ts"
import { clientOn, closeClients, local, openClient, publish, valueOf } from "./remote-sdk-own-device.test-support"

afterEach(closeClients)

test("#given no service #when every local session member runs #then the selected engine answers", () =>
  withContractHost(
    { auth: true, state: { isStreaming: false, model: { provider: "p", id: "m" }, thinkingLevel: "high" } },
    async (host) => {
      const stateDir = freshStateDir()
      const remote = clientOn(host, stateDir)
      const s = remote.sessions
      expect((await valueOf(s.open({ device: "local", workspace: host.root }))).thread).toBe(local)
      expect((await valueOf(s.list())).rows.map((row) => row.thread)).toEqual([local])
      let dials = 0
      await listenRaw(stateDir, (peer) => {
        dials++
        peer.close()
      })
      expect((await valueOf(s.resolve(local))).thread).toBe(local)
      expect(await s.resolve("local/unknown")).toMatchObject({ code: "not_found" })
      expect(await valueOf(s.get(local))).toMatchObject({ thread: local })
      expect(await valueOf(s.send(local, { text: "status?" }))).toMatchObject({ thread: local })
      expect(await valueOf(s.read(local))).toHaveProperty("entries")
      expect(await valueOf(s.wait(local))).toMatchObject({ outcome: "settled" })
      const stream = s.follow(local)
      expect((await stream[Symbol.asyncIterator]().next()).value).toMatchObject({ kind: "waiting", state: "idle" })
      stream.stop()
      expect(await valueOf(s.interrupt(local))).toMatchObject({ interrupted: true })
      await valueOf(s.setModel(local, "p/m"))
      await valueOf(s.setReasoning(local, "high"))
      await valueOf(s.archive(local, true))
      expect(await valueOf(s.close(local))).toMatchObject({ closed: true })
      expect(dials).toBe(0)
      expect(host.frames.map(({ frame }) => frame.type)).toEqual(
        expect.arrayContaining([
          "open_session",
          "prompt",
          "get_messages",
          "get_snapshot",
          "set_model",
          "set_thinking_level",
          "set_session_archived",
        ]),
      )
    },
  ))

test("#given stopped, signed out and signed in service states #then the local handle survives sign-in", () =>
  withContractHost({}, async (host) => {
    const stateDir = freshStateDir()
    writeFileSync(join(stateDir, "device-identity.json"), "{}")
    const remote = clientOn(host, stateDir)
    await (await valueOf(remote.attach(local))).detach()
    const world = defaultWorld()
    const out = await startOwner({ ...world, status: { ...world.status, device: null } }, stateDir)
    expect((await valueOf(clientOn(host, stateDir).sessions.list())).rows.map((r) => r.thread)).toContain(local)
    const [row] = (await valueOf(remote.sessions.list({ device: "local" }))).rows
    if (!row) throw Error("The signed-out engine listed no session")
    expect(row.thread).toBe(local)
    await (await valueOf(remote.attach(local))).detach()
    await out.stop()
    const owner = await startOwner(world, stateDir)
    const signed = handleOf("dev-self", "dur-selected")
    expect((await valueOf(remote.sessions.list())).rows.map((r) => r.thread)).toContain(signed)
    expect((await valueOf(remote.sessions.list({ device: "dev-self" }))).rows.map((r) => r.thread)).toContain(signed)
    for (const thread of [row.thread, signed]) {
      await valueOf(remote.sessions.get(thread))
      await (await valueOf(remote.attach(thread))).detach()
    }
    expect(owner.state.commands).toHaveLength(0)
  }))

test("#given two engines and a registered shard #then only the owning socket receives unchanged commands", () =>
  withContractHost({ durableId: "operator" }, async (operator) => {
    await withContractHost({ auth: true, keyRoot: operator.root }, async (shard) => {
      publish(operator.root, shard.socket)
      const a = clientOn(operator)
      await withContractHost({ durableId: "another" }, async (other) => {
        const b = clientOn(other)
        expect((await valueOf(b.sessions.list({ device: "local" }))).rows.map((r) => r.durable_id)).toEqual(["another"])
        expect(await b.attach(local)).toMatchObject({ code: "not_found" })
        const handle = await valueOf(a.attach(local))
        const commands: EngineRecord[] = [
          {
            type: "prompt",
            message: "hi",
            images: [{ type: "image", data: "AQ==", mimeType: "image/png" }],
            clientMessageId: "m1",
            streamingBehavior: "steer",
          },
          { type: "get_effect_status", clientMessageId: "m1" },
          { type: "get_state" },
          { type: "interrupt" },
        ]
        for (const rpc of commands) {
          await valueOf(handle.command(rpc))
          expect(shard.frames.at(-1)?.frame).toMatchObject(rpc)
        }
        await handle.detach()
        await shard.disconnected()
        expect(operator.frames.some(({ frame }) => frame.type === "attach_session")).toBe(false)
      })
    })
  }))

test("#given a missing selected operator #then open fails without paths or raw engine text", async () => {
  const agentDir = freshStateDir()
  const remote = openClient({ agentDir })
  const failure = await remote.sessions.open({ device: "local", workspace: agentDir })
  expect(failure).toMatchObject({ kind: "error", code: "device_unavailable" })
  expect(JSON.stringify(failure)).not.toMatch(/rpc\.sock|ENOENT|ECONNREFUSED/)
  expect(JSON.stringify(failure)).not.toContain(agentDir)
})

const sdk = join(import.meta.dir, "../../omo-senpi/plugin/runtime/remote-sdk/sdk.js")
test("#given the shipped plugin #then plain Node attaches through the same bundle as omo-ai/remote", () =>
  withContractHost({ auth: true, history: [], silent: ["prompt"] }, async (host) => {
    expect(readFileSync(sdk).equals(readFileSync(join(import.meta.dir, "../bin/lib/remote-sdk.generated.js")))).toBe(
      true,
    )
    const installed = freshStateDir()
    for (const path of ["package.json", "extensions/omo-thread-client.js", "runtime/remote-sdk/sdk.js"])
      cpSync(join(import.meta.dir, "../../omo-senpi/plugin", path), join(installed, path))
    const child = Bun.spawn(
      [
        "node",
        "--input-type=module",
        "-e",
        `
      import { registerHooks } from "node:module"
      import { Socket } from "node:net"
      const sockets = [], { connect } = Socket.prototype
      Socket.prototype.connect = function(...to) { sockets.push(this); return connect.apply(this, to) }
      let loaded = false
      registerHooks({resolve(name,context,next){
        if(name==="#omo-thread-client-runtime") loaded=true
        return next(name,context)
      }})
      const {openRemote} = await import(${JSON.stringify(pathToFileURL(join(installed, "runtime/remote-sdk/sdk.js")).href)})
      const client = openRemote(${JSON.stringify({ stateDir: freshStateDir(), engine: { agentDir: host.root, socket: host.socket } })})
      if(loaded) throw Error("sidecar eagerly loaded")
      const result = await client.attach("local/dur-selected")
      if(result.kind !== "ok") throw Error(JSON.stringify(result))
      if(!loaded) throw Error("missing sidecar")
      const listed = await client.sessions.list({device:"local"})
      if(listed.value?.rows[0]?.thread !== "local/dur-selected") throw Error("missing local listing")
      const page = await result.value.read({before:"missing"})
      if(page.code !== "invalid_arguments") throw Error(JSON.stringify(page))
      await result.value.detach()
      // The bundle and its sidecar each have their own error classes: the mark has to pass from one to the other.
      const again = (await client.attach("local/dur-selected")).value
      const asked = again.command({type:"prompt",message:"once"})
      sockets.at(-1).end()
      const lost = await asked
      if(lost.uncertain !== true) throw Error(JSON.stringify(lost))
      client.close()
    `,
      ],
      { stderr: "pipe" },
    )
    expect(await new Response(child.stderr).text()).toBe("")
    expect(await child.exited).toBe(0)
    expect(host.frames.map(({ frame }) => frame.type)).toContain("release_attachment")
  }))

test.each(["stopped", "restarting", "broken handshake"])(
  "#given a service with %s #then the account listing fails but local listing works",
  async (state) => {
    const dir = freshStateDir()
    writeFileSync(join(dir, "device-identity.json"), "{}")
    if (state === "restarting")
      writeFileSync(
        join(dir, "owner.info"),
        JSON.stringify({ pid: process.pid, since_ms: 0, owner: "service", version: "0.1.42" }),
      )
    if (state === "broken handshake") await listenRaw(dir, (peer) => peer.close())
    await withContractHost({}, async (host) => {
      const remote = clientOn(host, dir)
      expect(await remote.sessions.list()).toMatchObject({ code: "device_unavailable" })
      expect((await valueOf(remote.sessions.list({ device: "local" }))).rows[0]?.thread).toBe(local)
    })
  },
)
