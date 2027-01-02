import { expect, test } from "bun:test"
import { streamFixture } from "./event-stream.test-support"

test.each([
  [200, 30_000, false, 5_000],
  [200, 55_000, false, 5_000],
  [200, 0, true, 5_000],
  [401, 0, false, 5_000],
  [400, 0, false, 5_000],
  [500, 0, false, 5_000],
  [426, 0, false, 900_000],
] as const)(
  "#given status %s, open %s ms, network error %s #then ten retries wait %s ms without changing refusal history",
  async (status, openMs, networkError, delay) => {
    const stream = streamFixture()
    Object.assign(stream.settings, { status, networkError })
    try {
      for (let batch = 0; batch < 2; batch++) {
        for (let attempt = 0; attempt < 10; attempt++) {
          const up = await stream.report()
          if (status === 200 && !networkError) {
            expect(up).toBe(true)
            const closed = stream.report()
            stream.advance(openMs)
            stream.end()
            expect(await closed).toBe(false)
          } else expect(up).toBe(false)
          expect(stream.wait()).toBe(delay)
          if (attempt < 9) stream.advance(delay)
        }
        // when a refusal interrupts the ordinary failures, only the refusal count grows.
        Object.assign(stream.settings, { status: batch === 0 ? 429 : 503, networkError: false })
        const refused = stream.report()
        stream.advance(delay)
        expect(await refused).toBe(false)
        expect(stream.wait()).toBe(batch === 0 ? 5_500 : 10_500)
        Object.assign(stream.settings, { status, networkError })
        stream.advance(stream.wait())
      }
    } finally {
      await stream.stop()
    }
  },
)

test.each([1_000, 60_000])(
  "#given a cursor stream open %s ms #then it resumes immediately with its cursor and preserves or resets refusal history",
  async (openMs) => {
    const stream = streamFixture()
    try {
      await stream.report()
      const refused = stream.report()
      stream.advance(stream.wait())
      await refused
      expect(stream.wait()).toBe(10_500)
      Object.assign(stream.settings, { status: 200, cursor: true })
      const opened = stream.report()
      stream.advance(stream.wait())
      expect(await opened).toBe(true)
      stream.advance(openMs)
      stream.settings.status = 429
      const resumed = stream.report()
      stream.end()
      expect(await resumed).toBe(false)
      expect(stream.requests).toHaveLength(4)
      expect(stream.requests.at(-1)?.get("last-event-id")).toBe("cursor")
      expect(stream.wait()).toBe(openMs === 60_000 ? 5_500 : 20_500)
    } finally {
      await stream.stop()
    }
  },
)

test.each([
  ["Fri, 01 Jan 2027 01:00:00 GMT", "Fri, 01 Jan 2027 01:02:00 GMT", 120_500],
  ["Thu, 31 Dec 2026 23:00:00 GMT", "Thu, 31 Dec 2026 23:02:00 GMT", 120_500],
  ["invalid", "Fri, 01 Jan 2027 00:02:00 GMT", 120_500],
  ["", "Fri, 01 Jan 2027 00:02:00 GMT", 120_500],
] as const)("#given response Date %s and Retry-After %s #then wait is %s ms", async (date, retryAfter, delay) => {
  const stream = streamFixture()
  Object.assign(stream.settings, { date, retryAfter })
  try {
    await stream.report()
    expect(stream.wait()).toBe(delay)
  } finally {
    await stream.stop()
  }
})
