/// <reference path="../../../../bun-test.d.ts" />
import { describe, expect, test } from "bun:test"
import { executeCodemode, runCodemodeBatch } from "./codemode"

describe("codemode batch", () => {
  test("#given five calls with a parallel cap of two /#when runCodemodeBatch /#then in-flight never exceeds two and selectors filter payloads", async () => {
    let inflight = 0
    let maxInflight = 0
    const batch = await runCodemodeBatch({
      calls: Array.from({ length: 5 }, (_, i) => ({ name: `c${i}`, args: {}, keep: ["id"] })),
      maxParallel: 2,
      dispatch: async (call) => {
        inflight += 1
        maxInflight = Math.max(maxInflight, inflight)
        await Promise.resolve()
        inflight -= 1
        return { id: call.name, secret: "x".repeat(100) }
      },
    })
    expect(maxInflight).toBeLessThanOrEqual(2)
    expect(batch.callCount).toBe(5)
    expect(batch.keptBytesOut).toBeLessThan(batch.totalBytesIn)
    expect((batch.results[0] as Record<string, unknown>)["id"]).toBe("c0")
    expect((batch.results[0] as Record<string, unknown>)["secret"]).toBeUndefined()
  })
})

describe("codemode execute", () => {
  test("#given a program over a tools shim /#when executeCodemode /#then one filtered result with raw payloads kept out", async () => {
    const result = await executeCodemode({
      code: `
        const s = await tools.status('sw1');
        if (s.spentUsd > 0) return { halted: s.spentUsd };
        const reads = await Promise.all([tools.driveRead('a.md'), tools.driveRead('b.md')]);
        return { versions: reads.map((r) => r.version) };
      `,
      tools: {
        status: async () => ({ spentUsd: 0, huge: "x".repeat(5000) }),
        driveRead: async (path: string) => ({ version: path === "a.md" ? 2 : 5, content: "y".repeat(5000) }),
      },
    })
    expect(result).toEqual({ versions: [2, 5] })
    expect(JSON.stringify(result).length).toBeLessThan(100)
  })

  test("#given code reaching for node globals /#when executeCodemode /#then process and require are unavailable", async () => {
    const result = await executeCodemode({
      code: `return { hasProcess: typeof process !== 'undefined', hasRequire: typeof require !== 'undefined' };`,
      tools: {},
    })
    expect(result).toEqual({ hasProcess: false, hasRequire: false })
  })
})
