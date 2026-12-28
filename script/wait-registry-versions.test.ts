import { describe, expect, test } from "bun:test"
import {
  parseSpec,
  pendingSpecs,
  platformPackageNames,
  registryWaitFailureLines,
  waitForRegistryVersions,
  type RegistryFetch,
} from "./wait-registry-versions.mjs"

/** Virtual time: every waiter blocks on `sleep`, and `run` advances the clock to the earliest timer only once all
 * in-flight work has settled, so concurrent package loops see exactly the time each of them spent. */
function virtualClock() {
  let now = 0
  const timers: { at: number; wake: () => void }[] = []
  const sleep = (ms: number) =>
    new Promise<void>((wake) => {
      timers.push({ at: now + ms, wake })
    })
  const run = async <T>(work: Promise<T>): Promise<T> => {
    let settled = false
    const tracked = work.finally(() => {
      settled = true
    })
    for (;;) {
      await new Promise((flushed) => setImmediate(flushed))
      if (settled) return tracked
      timers.sort((a, b) => a.at - b.at)
      const next = timers.shift()
      if (next === undefined) throw new Error("virtual clock: the wait is blocked on something other than a timer")
      now = next.at
      next.wake()
    }
  }
  return { now: () => now, sleep, run }
}

/** Time that never moves, for tests that assert on waitedMs without waiting: the real Date.now() can tick a
 * millisecond across concurrent probes under load and turn an expected 0 ms wait into 1 ms (#16443). */
const frozenClock = { now: () => 0, sleep: async () => {} }

const second = 1000
const hangingPlatforms = Array.from({ length: 12 }, (_, i) => `oh-my-opencode-platform-${i}@5.1.38`)

const registry =
  (served: Record<string, string>): RegistryFetch =>
  async (url) => {
    const parts = new URL(url).pathname.split("/").filter(Boolean)
    const name = decodeURIComponent(parts.slice(0, -1).join("/"))
    const version = served[name]
    return version === undefined ? new Response("not found", { status: 404 }) : Response.json({ name, version })
  }

describe("wait-registry-versions", () => {
  test("#given one package npm never served #when the window closes #then it fails naming only that package and why", async () => {
    const result = await waitForRegistryVersions({
      specs: ["omo-ai@5.1.38", "oh-my-openagent@5.1.38", "oh-my-openagent-linux-x64@5.1.38"],
      budgetMs: 0,
      delayMs: 0,
      fetchImpl: registry({ "omo-ai": "5.1.38", "oh-my-openagent-linux-x64": "5.1.38" }),
      ...frozenClock,
      log: () => {},
    })
    expect(result).toEqual({
      ok: false,
      pending: [{ spec: "oh-my-openagent@5.1.38", reason: "HTTP 404", probes: 1, waitedMs: 0 }],
    })
  })

  test("#given packages at different versions #when waited together #then one window checks each at its own version", async () => {
    const result = await waitForRegistryVersions({
      specs: ["omo-ai@5.2.0-0.beta.1", "oh-my-openagent@5.2.0-beta.1"],
      budgetMs: 0,
      delayMs: 0,
      fetchImpl: registry({ "omo-ai": "5.2.0-0.beta.1", "oh-my-openagent": "5.2.0-beta.1" }),
      ...frozenClock,
      log: () => {},
    })
    expect(result.ok).toBe(true)
  })

  test("#given a package that lands on the second probe #when waiting #then it succeeds", async () => {
    let calls = 0
    const late: RegistryFetch = async () => {
      calls++
      return calls === 1 ? new Response("", { status: 404 }) : Response.json({ version: "5.1.38" })
    }
    const result = await waitForRegistryVersions({
      specs: ["oh-my-openagent@5.1.38"],
      budgetMs: 60_000,
      delayMs: 0,
      fetchImpl: late,
      ...frozenClock,
      log: () => {},
    })
    expect(result.ok).toBe(true)
  })

  test("#given the registry serves a different version or the probe throws #when checked #then each stays pending with its reason", async () => {
    expect(await pendingSpecs(["omo-ai@5.1.38"], registry({ "omo-ai": "5.1.37" }))).toEqual([
      { spec: "omo-ai@5.1.38", reason: "serves 5.1.37" },
    ])
    const failing: RegistryFetch = async () => {
      throw new Error("socket hang up")
    }
    expect(await pendingSpecs(["omo-ai@5.1.38"], failing)).toEqual([
      { spec: "omo-ai@5.1.38", reason: "probe failed: socket hang up" },
    ])
  })

  test("#given a probe #when sent #then it bypasses caches and carries a bounded timeout", async () => {
    const seen: { headers?: Record<string, string>; signal?: AbortSignal }[] = []
    await pendingSpecs(["omo-ai@5.1.38"], async (_url, init) => {
      seen.push(init ?? {})
      return Response.json({ version: "5.1.38" })
    })
    expect(seen[0]?.headers?.["Cache-Control"]).toBe("no-cache")
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  test("#given a scoped spec #when parsed #then the scope stays in the name", () => {
    expect(parseSpec("@code-yeongyu/senpi@2026.10.19")).toEqual({ name: "@code-yeongyu/senpi", version: "2026.10.19" })
  })
})

describe("wait-registry-versions per-package budget", () => {
  // Every probe of a hanging package spends its whole 15 s probe timeout, as a stuck registry edge does.
  const hangingRegistry =
    (clock: ReturnType<typeof virtualClock>, probeTimes: number[], landsAt: number): RegistryFetch =>
    async (url) => {
      if (url.includes("oh-my-opencode-platform-")) {
        await clock.sleep(15 * second)
        throw new Error("The operation timed out.")
      }
      probeTimes.push(clock.now())
      return clock.now() >= landsAt ? Response.json({ version: "5.1.38" }) : new Response("", { status: 404 })
    }

  test("#given hanging siblings #when a package lands #then its own probes keep their cadence instead of queueing behind the siblings", async () => {
    const clock = virtualClock()
    const probeTimes: number[] = []
    const result = await clock.run(
      waitForRegistryVersions({
        specs: [...hangingPlatforms, "oh-my-openagent@5.1.38"],
        budgetMs: 90 * second,
        delayMs: 15 * second,
        fetchImpl: hangingRegistry(clock, probeTimes, 60 * second),
        now: clock.now,
        sleep: clock.sleep,
        log: () => {},
      }),
    )
    expect(probeTimes).toEqual([0, 15, 30, 45, 60].map((s) => s * second))
    expect(result.pending.map((p) => p.spec)).toEqual(hangingPlatforms)
  })

  test("#given packages that never land #when each budget runs out #then each fails on its own clock, named with its own probe count and wait", async () => {
    const clock = virtualClock()
    const result = await clock.run(
      waitForRegistryVersions({
        specs: [...hangingPlatforms, "oh-my-openagent@5.1.38"],
        budgetMs: 90 * second,
        delayMs: 15 * second,
        fetchImpl: hangingRegistry(clock, [], Number.POSITIVE_INFINITY),
        now: clock.now,
        sleep: clock.sleep,
        log: () => {},
      }),
    )
    // A package overruns its budget by at most one probe timeout, however many siblings hang beside it.
    expect(clock.now()).toBe(105 * second)
    expect(result.ok).toBe(false)
    expect(result.pending).toContainEqual({
      spec: "oh-my-openagent@5.1.38",
      reason: "HTTP 404",
      probes: 7,
      waitedMs: 90 * second,
    })
    expect(result.pending).toContainEqual({
      spec: "oh-my-opencode-platform-0@5.1.38",
      reason: "probe failed: The operation timed out.",
      probes: 4,
      waitedMs: 105 * second,
    })
    expect(result.pending).toHaveLength(13)
  })

  test("#given failed packages #when reported #then each gets its own error annotation naming it", () => {
    const lines = registryWaitFailureLines(
      [
        { spec: "oh-my-openagent@5.1.38", reason: "HTTP 404", probes: 361, waitedMs: 5_400_000 },
        { spec: "@scope/pkg@1.0.0", reason: "serves 0.9.0", probes: 361, waitedMs: 5_400_000 },
      ],
      5_400_000,
    )
    expect(lines).toHaveLength(2)
    expect(lines[0]?.startsWith("::error::oh-my-openagent@5.1.38 ")).toBe(true)
    expect(lines[0]).toContain("https://www.npmjs.com/package/oh-my-openagent ")
    expect(lines[1]?.startsWith("::error::@scope/pkg@1.0.0 ")).toBe(true)
    expect(lines[1]).toContain("https://www.npmjs.com/package/@scope/pkg ")
  })
})

describe("platformPackageNames", () => {
  test("#given the root manifest #when platform packages are derived #then the oh-my-opencode family comes from optionalDependencies", () => {
    expect(
      platformPackageNames({
        optionalDependencies: {
          "oh-my-opencode-linux-x64": "5.1.38",
          "oh-my-opencode-windows-arm64": "5.1.38",
          "left-pad": "1.0.0",
        },
      }),
    ).toEqual(["oh-my-opencode-linux-x64", "oh-my-opencode-windows-arm64"])
  })

  test("#given a manifest with no platform packages #when derived #then it fails closed", () => {
    expect(() => platformPackageNames({})).toThrow(/no oh-my-opencode-<platform> package/)
  })
})
