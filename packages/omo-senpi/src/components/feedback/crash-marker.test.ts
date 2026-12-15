import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createCrashMarker } from "./crash-marker"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// A launch that has listed the running markers and stopped right before consuming them: its liveness probe (which runs
// after the listing) says "listed" and blocks until the test releases it, so both launches hold the same listing.
const takerSource = (modulePath: string) => `
import { readSync, writeSync } from "node:fs"
import { createCrashMarker } from ${JSON.stringify(modulePath)}
const [stateDir, pid] = process.argv.slice(2)
const marker = createCrashMarker(() => stateDir, {
  pid: Number(pid),
  isAlive: () => {
    writeSync(1, "listed\\n")
    readSync(0, Buffer.alloc(1))
    return false
  },
  now: () => new Date(),
})
writeSync(1, JSON.stringify(marker.takeAbnormalExits()) + "\\n")
`

const BARRIER_TIMEOUT_MS = 15_000

async function untilListed(stdout: ReadableStream<Uint8Array>, pid: number): Promise<() => Promise<string>> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  const deadline = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`launch ${pid} never listed the markers in ${BARRIER_TIMEOUT_MS} ms`)),
      BARRIER_TIMEOUT_MS,
    ).unref(),
  )
  while (!text.includes("listed\n")) {
    const chunk = await Promise.race([reader.read(), deadline])
    if (chunk.done) throw new Error(`launch ${pid} exited before listing: ${text}`)
    text += decoder.decode(chunk.value, { stream: true })
  }
  return async () => {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return text.slice(text.indexOf("listed\n") + "listed\n".length)
      text += decoder.decode(chunk.value, { stream: true })
    }
  }
}

describe("crash markers", () => {
  test("#given two launches that listed the same stale marker #when both consume it #then exactly one reports the exit", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "omo-crash-marker-race-"))
    roots.push(stateDir)
    const running = join(stateDir, "feedback", "running")
    mkdirSync(running, { recursive: true })
    writeFileSync(join(running, "4242.json"), JSON.stringify({ pid: 4242, startedAt: "2026-10-20T01:00:00.000Z" }))
    const script = join(stateDir, "taker.ts")
    writeFileSync(script, takerSource(join(import.meta.dir, "crash-marker.ts")))

    const launches = [5001, 5002].map((pid) => ({
      pid,
      child: Bun.spawn([process.execPath, script, stateDir, String(pid)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    }))
    const rest = await Promise.all(launches.map(({ pid, child }) => untilListed(child.stdout, pid)))
    for (const { child } of launches) {
      child.stdin.write("g")
      await child.stdin.end()
    }
    const outputs = await Promise.all(rest.map((read) => read()))
    const codes = await Promise.all(
      launches.map(async ({ child }) => ({
        code: await child.exited,
        stderr: await new Response(child.stderr).text(),
      })),
    )

    expect(codes).toEqual([
      { code: 0, stderr: "" },
      { code: 0, stderr: "" },
    ])
    const exits = outputs.flatMap((output) => JSON.parse(output) as { startedAt: string }[])
    expect(exits).toEqual([{ startedAt: "2026-10-20T01:00:00.000Z" }])
    expect(readdirSync(running)).toEqual([])
  })

  test("#given a launch that claimed a marker and died before removing it #when later launches start #then none reports it again, and a day later the marker is removed", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "omo-crash-marker-stale-claim-"))
    roots.push(stateDir)
    const running = join(stateDir, "feedback", "running")
    mkdirSync(running, { recursive: true })
    const marker = JSON.stringify({ pid: 4242, startedAt: "2026-10-20T01:00:00.000Z" })
    writeFileSync(join(running, "4242.json"), marker)
    const launch = (pid: number) =>
      createCrashMarker(() => stateDir, { pid, isAlive: () => false, now: () => new Date() }).takeAbnormalExits()
    expect(launch(5001)).toEqual([{ startedAt: "2026-10-20T01:00:00.000Z" }])
    // The claimant died between its claim and the marker's removal: the same marker is back.
    writeFileSync(join(running, "4242.json"), marker)

    expect(launch(5002)).toEqual([])
    expect(readdirSync(running)).toEqual(["4242.json"])

    const claims = join(stateDir, "feedback", "claims")
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    for (const claim of readdirSync(claims)) utimesSync(join(claims, claim), twoDaysAgo, twoDaysAgo)
    expect(launch(5003)).toEqual([])
    expect(readdirSync(running)).toEqual([])
  })
})
