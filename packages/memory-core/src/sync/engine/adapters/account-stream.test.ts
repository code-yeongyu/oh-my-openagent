import { expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm } from "../../../fs/resilient"
import { awaitWithinTestBudget } from "../../../../../../test-support/test-deadline"
import { type Device, GIT_TEST_TIMEOUT, makeDevice } from "../engine-harness.test-support"
import { FakeSyncServer } from "../fake-server.test-support"
import { createHttpTransport } from "./http-transport"

test("#given five memories #when the service allows two streams #then one request wakes all five", async () => {
  const pinDir = await mkdtemp(join(tmpdir(), "account-stream-"))
  const streamScope = { pinDir, account: "account", device: "device" }
  let requests = 0
  const delivered = Promise.withResolvers<void>()
  const heads = new Set<number>()
  const states = new Map<number, number>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!request.url.endsWith("/events")) return Response.json({ head: { seq: 7 } })
      if (++requests > 2) return Response.json({}, { status: 429 })
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"sync.state.changed"}\n\ndata: {"type":"sync.advanced","head":{"seq":8}}\n\n',
              ),
            )
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const stops: (() => void)[] = []
  try {
    const ready = Array.from({ length: 5 }, (_, i) => {
      const connected = Promise.withResolvers<void>()
      const transport = createHttpTransport({ baseUrl: server.url.origin, token: () => "fixture", streamScope })
      stops.push(
        transport.subscribe({
          onConnected: () => connected.resolve(),
          onAdvanced: (head) => {
            if (head === 8) heads.add(i)
            if (heads.size === 5) delivered.resolve()
          },
          onStateChanged: () => {
            states.set(i, (states.get(i) ?? 0) + 1)
          },
        }),
      )
      return connected.promise
    })
    await Promise.all(ready)
    expect(requests).toBe(1)
    await delivered.promise
    expect(heads.size).toBe(5)
    expect([...states.values()]).toEqual([1, 1, 1, 1, 1])
  } finally {
    for (const stop of stops) stop()
    await server.stop(true)
    await rm(pinDir, { recursive: true, force: true })
  }
})

test(
  "#given a holder killed between edits #then all surviving memories catch up on the replacement stream",
  async () => {
    const pinDir = await mkdtemp(join(tmpdir(), "takeover-"))
    let requests = 0
    const data = new FakeSyncServer()
    const readers: Device[] = []
    const first = Promise.withResolvers<void>()
    const replacement = Promise.withResolvers<void>()
    let body: ReadableStreamDefaultController<Uint8Array>
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        if (!request.url.endsWith("/events")) return Response.json({ head: { seq: data.head } })
        if (++requests === 1) first.resolve()
        else await replacement.promise
        return new Response(
          new ReadableStream({
            start(controller) {
              body = controller
              body.enqueue(new TextEncoder().encode(": open\n\n"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const child = Bun.spawn([
      process.execPath,
      join(import.meta.dir, "account-stream-holder.test-support.ts"),
      server.url.origin,
      pinDir,
    ])
    const writer = await makeDevice(data, "writer")
    const edit = async (text: string) => {
      await writer.write("edit.md", text)
      await writer.engine.runCycle()
    }
    const received = async (text: string) => {
      await awaitWithinTestBudget(Promise.all(readers.map((reader) => reader.engine.nextCycle())), "edit applied")
      for (const reader of readers) expect(await reader.read("edit.md")).toBe(text)
    }
    try {
      await awaitWithinTestBudget(first.promise, "holder stream")
      const connected = Promise.withResolvers<void>()
      let count = 0
      for (let index = 0; index < 4; index++) {
        const transport = createHttpTransport({
          baseUrl: server.url.origin,
          token: () => "fixture",
          streamScope: { pinDir, account: "account", device: "device" },
        })
        readers.push(
          await makeDevice(data, "receiver" + index, undefined, {
            subscribe: transport.subscribe,
            log(line) {
              if (line === "sync event stream connected" && ++count === 4) connected.resolve()
            },
          }),
        )
      }
      for (const reader of readers) reader.engine.start()
      await awaitWithinTestBudget(connected.promise, "four followers")
      await Promise.all(readers.map((reader) => reader.engine.runCycle()))
      expect(requests).toBe(1)
      await edit("live\n")
      const live = received("live\n")
      body!.enqueue(new TextEncoder().encode('data: {"type":"sync.advanced","head":{"seq":1}}\n\n'))
      await live
      child.kill("SIGKILL")
      await child.exited
      await edit("gap\n")
      const gap = received("gap\n")
      replacement.resolve()
      await gap
      expect(requests).toBe(2)
      await Promise.all(readers.map((reader) => reader.engine.runCycle()))
      await edit("state only\n")
      const state = received("state only\n")
      body!.enqueue(new TextEncoder().encode('data: {"type":"sync.state.changed"}\n\n'))
      await state
    } finally {
      replacement.resolve()
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await child.exited
      for (const device of [writer, ...readers]) {
        await device.engine.stop()
        await device.dispose()
      }
      await server.stop(true)
      await rm(pinDir, { recursive: true, force: true })
    }
  },
  GIT_TEST_TIMEOUT,
)
