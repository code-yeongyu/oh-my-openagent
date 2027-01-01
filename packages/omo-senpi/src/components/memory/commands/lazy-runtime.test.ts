import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

import { MemoryFakeExtensionAPI } from "../memory.test-support"
import { fakeCommandContext, fakeDeps, invoke } from "./commands.test-support"
import { registerMemoryCommands } from "./register"
import { createMemoryCommandsRuntimeLoader } from "./runtime-loader"

const PROBE = fileURLToPath(new URL("./lazy-runtime-probe.test-support.ts", import.meta.url))

async function runProbe(...args: string[]): Promise<Record<string, unknown>> {
  const child = Bun.spawn([process.execPath, PROBE, ...args], { stdout: "pipe", stderr: "pipe", env: process.env })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const line = stdout.split("\n").find((entry) => entry.startsWith("PROBE_RESULT "))
  if (exitCode !== 0 || line === undefined)
    throw new Error(`probe exited ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  return JSON.parse(line.slice("PROBE_RESULT ".length)) as Record<string, unknown>
}

describe("lazy memory commands sidecar", () => {
  test("#given a fresh process #when the suite registers and two commands run #then the sidecar loads once, on first use, and replies and metadata match the direct registrations", async () => {
    const result = await runProbe()

    expect(result.loadsAfterRegistration).toBe(0)
    expect(result.loadsAfterFirstUse).toBe(1)
    expect(result.loadsTotal).toBe(1)
    expect(result.lazy).toEqual(result.eager)
    expect(result.lazyMetadata).toEqual(result.eagerMetadata)
    const [memory] = result.lazy as Array<{ result: string }>
    expect(memory?.result).toContain("lazy probe")
  })

  test("#given unavailable budget code #when checking a miss #then pressure proceeds without writing or notifying", async () => {
    // given / when
    const result = await runProbe("--missing-budget")
    // then
    expect(result).toEqual({
      withoutHistory: 0,
      lockedAtImport: false,
      status: "active",
      notices: 0,
      untouched: true,
      warnings: [1, 1, 1],
    })
  })

  test.each(["--old-commands", "--no-commands"])(
    "#given %s #when preparing a reflection and a dream #then both keep confinement and omit unavailable inputs",
    async (mode) => {
      // given / when
      const result = await runProbe(mode)
      // then
      const guarded = { guarded: true, target: 240 }
      expect(result).toEqual({ runs: [guarded, guarded], warnings: 1 })
    },
  )

  test("#given two older runtimes #when neither can write confinement #then preparation explains how to recover", async () => {
    // given / when
    const preparation = runProbe("--old-commands", "--old-memfs")
    // then
    await expect(preparation).rejects.toThrow(/different versions.*restart omo.*update/i)
  })

  test("#given a sidecar that fails to load #when a lazy command runs #then the actionable error is the reply and its error notification", async () => {
    const failure = new Error("Cannot load /fixture/extensions/omo-memory-commands.js")
    const loader = createMemoryCommandsRuntimeLoader(() => Promise.reject(failure))
    const pi = new MemoryFakeExtensionAPI()
    const diagnostics: unknown[] = []
    const logger = { error: (_message: string, details?: unknown) => diagnostics.push(details) }
    registerMemoryCommands(pi, { ...fakeDeps(undefined), logger }, loader)
    const ctx = fakeCommandContext()

    const reply = await invoke(pi, "sleeptime", "", ctx)

    expect(ctx.ui.notifications).toEqual([{ message: reply, level: "error" }])
    expect(reply).toContain("/sleeptime")
    expect(reply).toContain("memory commands runtime")
    expect(reply).not.toContain("extensions/")
    expect(reply).not.toContain(failure.message)
    expect(diagnostics).toEqual([expect.objectContaining({ error: failure.stack })])
    expect(reply).toContain("reinstall omo")
  })

  test("#given one load failure #when the sidecar is requested again #then the loader retries and later calls share one load", async () => {
    let attempts = 0
    const runtime = { runMemoryCommand: async () => "" }
    const loader = createMemoryCommandsRuntimeLoader(() => {
      attempts += 1
      return attempts === 1 ? Promise.reject(new Error("transient")) : Promise.resolve(runtime)
    })

    await expect(loader()).rejects.toThrow("transient")
    const [first, second] = await Promise.all([loader(), loader()])

    expect(first).toBe(runtime)
    expect(second).toBe(runtime)
    expect(attempts).toBe(2)
  })
})
