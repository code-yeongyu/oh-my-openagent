import { expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtemp, rm } from "../../fs/resilient"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { createHttpTransport } from "./adapters/http-transport"
import { type Device, GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

test.each(["refused", "lost"])(
  "#given a %s account stream #then each memory polls after ten seconds",
  async (mode) => {
    const pinDir = await mkdtemp(join(tmpdir(), "poll-"))
    const data = new FakeSyncServer()
    const devices: Device[] = []
    let requests = 0
    let close: () => void
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (!request.url.endsWith("/events")) return Response.json({ head: { seq: data.head } })
        requests++
        if (mode === "refused") return Response.json({}, { status: 429 })
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": open\n\n"))
              close = () => controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    try {
      const writer = await makeDevice(data, "writer")
      devices.push(writer)
      const readers: Device[] = []
      const down = Promise.withResolvers<void>()
      let disconnected = 0
      const up = Promise.withResolvers<void>()
      let connected = 0
      for (let index = 0; index < 5; index++) {
        const transport = createHttpTransport({
          baseUrl: server.url.origin,
          token: () => "fixture",
          streamScope: { account: "account", device: "device", pinDir },
        })
        const reader = await makeDevice(data, "reader" + index, undefined, {
          subscribe: transport.subscribe,
          log(line) {
            if (line.startsWith("sync event stream down") && ++disconnected === 5) down.resolve()
            if (line === "sync event stream connected" && ++connected === 5) up.resolve()
          },
        })
        devices.push(reader)
        readers.push(reader)
      }
      for (const reader of readers) reader.engine.start()
      if (mode === "lost") {
        await awaitWithinTestBudget(up.promise, "all streams connected")
        close!()
      }
      await awaitWithinTestBudget(down.promise, "all poll timers armed")
      expect(requests).toBe(1)
      await Promise.all(readers.map((reader) => reader.engine.runCycle()))
      for (let poll = 1; poll <= 2; poll++) {
        await writer.write("edit.md", "change " + poll + "\n")
        await writer.engine.runCycle()
        const cycles = readers.map((reader) => reader.engine.cyclesRun)
        const received = readers.map((reader) => reader.engine.nextCycle())
        for (const reader of readers) reader.clock.advance(9_999)
        expect(readers.map((reader) => reader.engine.cyclesRun)).toEqual(cycles)
        for (const reader of readers) reader.clock.advance(1)
        await awaitWithinTestBudget(Promise.all(received), "all five polls")
        for (const reader of readers) expect(await reader.read("edit.md")).toBe("change " + poll + "\n")
      }
    } finally {
      for (const device of devices) {
        await device.engine.stop()
        await device.dispose()
      }
      await server.stop(true)
      await rm(pinDir, { recursive: true, force: true })
    }
  },
  GIT_TEST_TIMEOUT,
)
