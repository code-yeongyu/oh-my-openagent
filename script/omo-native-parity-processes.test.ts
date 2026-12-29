import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"

const fixture = require.resolve("./fixtures/omo-native-parity-process.mjs")

// The driver must be a standalone process: job membership/subreaping must never be enabled
// in the test host. The observer has the same executable, fixture, connection and sandbox path.
for (const [outcome, expected] of Object.entries({ success: 0, failure: 7, timeout: 124, "first-timeout": 124 })) {
  test(`#given a detached parity worker #when the command ends with ${outcome} #then only the worker exits`, async () => {
    const evidence = mkdtempSync(join(tmpdir(), "parity-fixture-"))
    const root = join(evidence, "sandbox")
    mkdirSync(root)
    const signal = AbortSignal.timeout(4_000)
    const sockets: Socket[] = []
    const server = createServer((socket) => sockets.push(socket))
    const exits: Promise<unknown>[] = []
    try {
      const listening = once(server, "listening", { signal })
      server.listen(0, "127.0.0.1")
      await listening
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("missing fixture address")
      const start = (role: string) => {
        const connected = once(server, "connection", { signal })
        const child = spawn(process.execPath, [fixture, role, root, String(address.port), outcome], {
          stdio: ["pipe", "ignore", "inherit"],
        })
        const exited = once(child, "exit", { signal })
        exits.push(exited)
        return { child, connected, exited }
      }
      const control = start("echo")
      const [observer] = await control.connected
      observer.write("ready")
      const driver = start("driver")
      const [worker] = await driver.connected
      // Windows may send a reset rather than FIN when the process is terminated.
      const disconnected = once(worker, "close", { signal }).catch((error) => {
        if (error.code !== "ECONNRESET") throw error
      })
      worker.write("ready")
      // Force the command deadline only after this run proved a real worker exists.
      if (outcome.endsWith("timeout")) driver.child.stdin.write("expire")
      expect(await driver.exited).toEqual([expected, null])
      await disconnected
      const echo = once(observer, "data", { signal })
      observer.write("still here")
      const [reply] = await echo
      expect(String(reply)).toBe("still here")
      expect(existsSync(root)).toBe(false)
      const receipt = JSON.parse(readFileSync(join(evidence, "cleanup.json"), "utf8"))
      expect(receipt.remaining).toBe(0)
      expect(receipt.requested).toBeGreaterThan(0)
      if (outcome === "first-timeout") {
        const startup = JSON.parse(readFileSync(join(evidence, "legacy-credentials.json"), "utf8"))
        expect(startup).toMatchObject({ errorCode: "ETIMEDOUT", versionAnswered: false, removed: false })
      }
    } finally {
      for (const socket of sockets) socket.destroy()
      server.close()
      await Promise.allSettled(exits)
      removeTreeSync(evidence)
    }
  })
}

test("#given a missing download #when startup fails before spawning #then both startup and cleanup have receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-missing-"))
  try {
    const smoke = require.resolve("./qa/omo-native-parity-smoke.mjs")
    const result = spawnSync(process.execPath, [smoke, "--binary", join(dir, "missing"), "--evidence-dir", dir], {
      cwd: dir,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir },
      encoding: "utf8",
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("error=ENOENT")
    const startup = JSON.parse(readFileSync(join(dir, "legacy-credentials.json"), "utf8"))
    expect(startup).toMatchObject({ errorCode: "ENOENT", versionAnswered: false, removed: false })
    const cleanup = JSON.parse(readFileSync(join(dir, "cleanup.json"), "utf8"))
    expect(cleanup).toEqual({ requested: 0, remaining: 0, removed: true })
  } finally {
    removeTreeSync(dir)
  }
})
