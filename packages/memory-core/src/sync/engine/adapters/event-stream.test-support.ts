import { jest, spyOn } from "bun:test"
import { remainingTestTime } from "../../../../../../test-support/test-deadline"
import { streamLoop } from "./http-event-stream"

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

async function observed<T>(event: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      event,
      new Promise<never>((_, reject) => {
        timer = realSetTimeout(() => reject(new Error("stream event did not arrive")), remainingTestTime())
      }),
    ])
  } finally {
    realClearTimeout(timer)
  }
}

export function streamFixture() {
  jest.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), doNotFake: ["performance", "queueMicrotask"] })
  const random = spyOn(Math, "random").mockReturnValue(0.5)
  const timers = spyOn(globalThis, "setTimeout")
  const abort = new AbortController()
  const requests: Headers[] = []
  let next = Promise.withResolvers<boolean>()
  let body: ReadableStreamDefaultController<Uint8Array> | undefined
  const fixture = {
    status: 429,
    retryAfter: null as string | null,
    abortOnDown: false,
    connectDelay: 0,
    cursor: false,
    networkError: false,
    date: "Fri, 01 Jan 2027 00:00:00 GMT",
    requests,
    abort,
    random,
    advance: (ms: number) => jest.advanceTimersByTime(ms),
    report: () => observed(next.promise),
    wait: () => Number(timers.mock.calls.at(-1)?.[1]),
    end: (broken = false) => {
      if (broken) body?.error(new Error("stream interrupted"))
      else body?.close()
    },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      requests.push(request.headers)
      if (fixture.status !== 200 && fixture.status !== 201) {
        return Response.json(
          { error: { code: "refused" } },
          {
            status: fixture.status,
            headers: {
              date: fixture.date,
              ...(fixture.retryAfter === null ? {} : { "retry-after": fixture.retryAfter }),
            },
          },
        )
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller
            controller.enqueue(new TextEncoder().encode(fixture.cursor ? "id: cursor\n\n" : ": open\n\n"))
          },
        }),
        { status: fixture.status, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const done = streamLoop(
    {
      url: String(server.url),
      headers: async () => {
        fixture.advance(fixture.connectDelay)
        return { authorization: "Bearer fixture" }
      },
      fetch: Object.assign(async (...args: Parameters<typeof fetch>) => {
        if (fixture.networkError) throw new TypeError("network unavailable")
        return fetch(...args)
      }, fetch),
    },
    {
      onConnected(up) {
        const report = next
        next = Promise.withResolvers<boolean>()
        report.resolve(up)
        if (!up && fixture.abortOnDown) abort.abort()
      },
      onAdvanced: () => undefined,
      onStateChanged: () => undefined,
    },
    abort.signal,
  )
  return {
    ...fixture,
    // Keep the mutable response settings on the object the server reads.
    settings: fixture,
    async stop() {
      abort.abort()
      jest.runOnlyPendingTimers()
      try {
        await observed(done)
      } finally {
        await server.stop(true)
        timers.mockRestore()
        random.mockRestore()
        jest.useRealTimers()
      }
    },
  }
}
