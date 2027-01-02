import { expect, jest, test } from "bun:test"
import { version } from "../../../../../../package.json"
import { streamFixture } from "./event-stream.test-support"

test.each([
  [429, "30", 30_500],
  [503, "Fri, 01 Jan 2027 00:02:00 GMT", 120_500],
  [429, "999999999", 900_000],
  [503, "600", 600_500],
  [429, "5".repeat(400), 5_500],
  [503, "Fri, 32 Jan 2027 00:02:00 GMT", 5_500],
  [503, "Fri, 01 Jan 2027 01:00:00 GMT", 900_000],
  [429, null, 5_500],
  [503, "nonsense", 5_500],
  [429, "-10", 5_500],
  [429, "1.5", 5_500],
  [503, "1e3", 5_500],
  [429, "Infinity", 5_500],
  [429, "", 5_500],
  [503, "Thu, 31 Dec 2026 23:59:59 GMT", 5_500],
  [500, "120", 5_000],
] as const)("#given HTTP %s Retry-After %s #then the reconnect waits %s ms", async (status, header, delay) => {
  const stream = streamFixture()
  stream.settings.status = status
  stream.settings.retryAfter = header
  try {
    expect(await stream.report()).toBe(false)
    expect(stream.wait()).toBe(delay)
    const retried = stream.report()
    stream.advance(delay - 1)
    expect(stream.requests).toHaveLength(1)
    stream.advance(1)
    expect(await retried).toBe(false)
    expect(stream.requests).toHaveLength(2)
  } finally {
    await stream.stop()
  }
})

test.each([null, "5"])(
  "#given repeated refusals with Retry-After %s #then backoff grows to five minutes",
  async (header) => {
    const stream = streamFixture()
    stream.settings.retryAfter = header
    stream.random.mockReturnValue(0)
    try {
      await stream.report()
      for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
        expect(stream.wait()).toBe(delay)
        const retried = stream.report()
        stream.advance(delay)
        await retried
      }
    } finally {
      await stream.stop()
    }
  },
)

test.each([0, 0.9])("#given random %s #then jitter only adds to the service delay", async (random) => {
  const stream = streamFixture()
  stream.random.mockReturnValue(random)
  stream.settings.retryAfter = "30"
  try {
    await stream.report()
    expect(stream.wait()).toBe(30_000 + random * 1_000)
  } finally {
    await stream.stop()
  }
})

test.each([
  [59_999, 0, false, false, 20_000, 200],
  [58_000, 2_000, false, false, 20_000, 200],
  [60_000, 0, false, false, 5_000, 200],
  [60_000, 0, true, false, 5_000, 200],
  [1_000, 0, false, true, 20_000, 200],
  [60_000, 0, false, true, 5_000, 200],
  [60_000, 0, false, false, 20_000, 201],
] as const)(
  "#given a stream open for %s ms after %s ms connecting (broken %s, cursor %s) #then next refusal wait is %s ms (accepted status %s)",
  async (openMs, connectMs, broken, cursor, delay, status) => {
    const stream = streamFixture()
    stream.random.mockReturnValue(0)
    try {
      await stream.report()
      const refused = stream.report()
      stream.advance(5_000)
      await refused
      expect(stream.wait()).toBe(10_000)
      stream.settings.status = status
      stream.settings.connectDelay = connectMs
      stream.settings.cursor = cursor
      const opened = stream.report()
      stream.advance(stream.wait())
      expect(await opened).toBe(true)
      stream.advance(openMs)
      stream.settings.status = 429
      const closed = stream.report()
      stream.end(broken)
      expect(await closed).toBe(false)
      if (!cursor) {
        expect(stream.wait()).toBe(5_000)
        const refusedAgain = stream.report()
        stream.advance(5_000)
        expect(await refusedAgain).toBe(false)
      }
      expect(stream.wait()).toBe(delay)
    } finally {
      await stream.stop()
    }
  },
)

test("#given reconnects #then every request identifies only the product version and memory sync", async () => {
  const stream = streamFixture()
  try {
    await stream.report()
    const retried = stream.report()
    stream.advance(stream.wait())
    await retried
    expect(stream.requests.map((headers) => headers.get("user-agent"))).toEqual([
      `omo/${version} memory-sync`,
      `omo/${version} memory-sync`,
    ])
  } finally {
    await stream.stop()
  }
})

test.each([
  [429, "900", false],
  [503, null, false],
  [426, null, false],
  [429, "900", true],
  [426, null, true],
] as const)(
  "#given a %s wait (%s), abort in callback %s #then stop cancels all timers immediately",
  async (status, header, inCallback) => {
    const stream = streamFixture()
    Object.assign(stream.settings, { status, retryAfter: header, abortOnDown: inCallback })
    try {
      await stream.report()
      stream.abort.abort()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      await stream.stop()
    }
  },
)

test.each([
  [401, 5_000],
  [426, 900_000],
])("#given repeated HTTP %s #then the existing %s ms wait is preserved", async (status, delay) => {
  const stream = streamFixture()
  Object.assign(stream.settings, { status, retryAfter: "120" })
  try {
    await stream.report()
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(stream.wait()).toBe(delay)
      const retried = stream.report()
      stream.advance(delay)
      await retried
    }
  } finally {
    await stream.stop()
  }
})
