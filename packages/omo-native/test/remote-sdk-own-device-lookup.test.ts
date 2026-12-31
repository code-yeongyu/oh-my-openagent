import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import { afterEach, expect, test } from "bun:test"
import { fakeHostTransport } from "../../senpi-task/src/runners/rpc-host/__fixtures__/fake-host-transport"
import { withContractHost } from "../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { freshStateDir } from "../../device-service-core/test/local-api/support.ts"
import { tuiTurnPublisher } from "../../omo-senpi/src/components/thread/tui-turn"
import { handleOf } from "../remote-sdk.ts"
import { clientOn, closeClients, local, openClient, publish, valueOf } from "./remote-sdk-own-device.test-support"

afterEach(closeClients)

test("#given a stopped engine #then attach, follow, wait and get preserve the binding", async () => {
  const remote = openClient({ agentDir: freshStateDir() })
  const failed = { code: "device_unavailable" }
  expect(
    await Promise.all([
      remote.attach(local),
      remote.sessions.wait(local),
      remote.sessions.get(local),
      Array.fromAsync(remote.sessions.follow(local)),
    ]),
  ).toMatchObject([failed, failed, failed, [{ kind: "failed", failure: failed }]])
})

test.each(["attach", "get", "missing", "terminal", "busy terminal"])(
  "#given another registered endpoint #when %s runs #then only a complete miss means absence",
  async (mode) => {
    await withContractHost({ durableId: mode.endsWith("terminal") ? "other" : "dur-selected" }, async (host) => {
      const socket = join(host.root, "extra.sock")
      const terminal = mode.endsWith("terminal")
      publish(host.root, socket, terminal ? "tui" : "rpc_host")
      const secret = randomBytes(32)
      if (terminal) writeFileSync(socket + ".secret", secret)
      const turn = tuiTurnPublisher(socket, { durableId: "dur-selected", sessionPath: () => null }, () => {})
      if (mode === "busy terminal") turn.publish()
      const frames: string[] = []
      const peers = new Set<Socket>()
      const closed = Promise.withResolvers<void>()
      const server = createServer((peer) => {
        peers.add(peer)
        peer.on("error", () => peer.destroy())
        peer.once("close", () => {
          peers.delete(peer)
          closed.resolve()
        })
        let input = Buffer.alloc(0)
        peer.on("data", (chunk: Buffer) => {
          if (mode === "missing") return peer.destroy()
          if (!terminal) return
          input = Buffer.concat([input, chunk])
          const line = input.subarray(secret.length).toString()
          if (!line.includes("\n")) return
          const { id, type } = JSON.parse(line)
          frames.push(type)
          peer.end(
            JSON.stringify({
              id,
              type: "response",
              command: type,
              success: true,
              data: { sessions: [{ sessionId: "dur-selected", cwd: host.root }] },
            }) + "\n",
          )
        })
      })
      // A terminal listens on the socket path itself. An engine on Windows listens on the pipe its secret record names.
      server.listen(terminal ? socket : fakeHostTransport(socket).listenAddress)
      await once(server, "listening")
      try {
        const remote = clientOn(host)
        if (terminal) {
          expect(await remote.attach(local)).toMatchObject({ code: "unsupported" })
          expect(await remote.sessions.send(local, { text: "refuse" })).toMatchObject({ code: "unsupported" })
          expect(frames).toContain("list_sessions")
          expect(frames.filter((f) => !["list_sessions", "get_protocol_info"].includes(f))).toEqual([])
        } else if (mode === "missing") {
          const missing = handleOf("local", "unknown")
          for (const result of [await remote.attach(missing), await remote.sessions.get(missing)])
            expect(result).toMatchObject({ code: "device_unavailable", details: { reason: "listing_incomplete" } })
        } else {
          // The peer sends no reply. Only cancellation of the losing lookup can release this gate.
          if (mode === "attach") await (await valueOf(remote.attach(local))).detach()
          else await valueOf(remote.sessions.get(local))
          await closed.promise
          expect(peers.size).toBe(0)
        }
      } finally {
        turn.stop()
        for (const peer of peers) peer.destroy()
        server.close()
      }
    })
  },
)

test.each(["operator", "shard"])(
  "#given a dead %s beside a live endpoint #then only the operator can confirm absence",
  async (dead) => {
    await withContractHost({ durableId: "different" }, async (host) => {
      const missing = join(host.root, "gone.sock")
      publish(host.root, dead === "operator" ? host.socket : missing)
      const remote = openClient({ agentDir: host.root, socket: dead === "operator" ? missing : host.socket })
      const expected =
        dead === "operator"
          ? { code: "device_unavailable", details: { reason: "listing_incomplete" } }
          : { code: "not_found" }
      expect(await Promise.all([remote.attach(local), remote.sessions.get(local)])).toMatchObject([expected, expected])
    })
  },
)

test("#given an endpoint registered after a listing #when its session is addressed #then it is found, not absent", () =>
  withContractHost({ durableId: "operator" }, async (operator) => {
    const remote = clientOn(operator)
    await valueOf(remote.sessions.list({ device: "local" }))
    expect(await remote.attach(local)).toMatchObject({ code: "not_found" })
    await withContractHost({ auth: true, keyRoot: operator.root }, async (shard) => {
      publish(operator.root, shard.socket)
      await (await valueOf(remote.attach(local))).detach()
      expect(await valueOf(remote.sessions.get(local))).toMatchObject({ thread: local })
    })
  }))
