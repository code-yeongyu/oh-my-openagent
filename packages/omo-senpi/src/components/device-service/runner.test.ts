import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { type AddressInfo, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { BootstrapWorkerTimeout, type DeadlineScheduler, runBootstrapWorker } from "./runner"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "dsr-"))
  dirs.push(dir)
  return dir
}

// A stand-in omo whose answer echoes the arguments it was started with, so the argv is part of the observed result.
const launcherScript = (body: string): string => {
  const path = join(scratch(), "omo.js")
  writeFileSync(path, body)
  return path
}

describe("the omo device service bootstrap worker", () => {
  test("an npm launcher (omo.js) runs under this runtime with `__device-service-bootstrap --json` (never a `remote` verb, G4) and its last JSON line is the report", async () => {
    const omoBin = launcherScript(
      'console.log("noise first")\nconsole.log(JSON.stringify({ state: "update_required", notice: process.argv.slice(2).join(" ") }))\nprocess.exitCode = 3\n',
    )
    expect(await runBootstrapWorker(omoBin)).toEqual({
      state: "update_required",
      notice: "__device-service-bootstrap --json",
    })
  })

  test.skipIf(process.platform === "win32")("a compiled omo binary runs directly", async () => {
    const path = join(scratch(), "omo")
    writeFileSync(path, '#!/bin/sh\nprintf \'{"state":"service_degraded","notice":"%s"}\\n\' "$*"\n')
    chmodSync(path, 0o755)
    expect(await runBootstrapWorker(path)).toEqual({
      state: "service_degraded",
      notice: "__device-service-bootstrap --json",
    })
  })

  test.each([
    ["output that is not a report", 'console.log("not json")\n'],
    ["a report without a state", 'console.log(JSON.stringify({ notice: "x" }))\n'],
    ["a stop without a notice", 'console.log(JSON.stringify({ state: "keychain_locked" }))\n'],
    ["no output at all", "process.exit(1)\n"],
  ])("%s is no report", async (_label, body) => {
    expect(await runBootstrapWorker(launcherScript(body))).toBeUndefined()
  })

  // The promise settles only on the child's close event, so the timeout rejection itself proves the child exited.
  test("a worker that never finishes is stopped at its deadline and rejects as timed out", async () => {
    const omoBin = launcherScript("setInterval(() => {}, 1000)\n")
    const atOnce = (expire: () => void) => {
      expire()
      return () => {}
    }
    await expect(runBootstrapWorker(omoBin, { schedule: atOnce })).rejects.toBeInstanceOf(BootstrapWorkerTimeout)
  })

  // While the account read's `run()` is active SIGTERM becomes an abort, so the deadline escalates to SIGKILL. The child
  // sends its pid only after its SIGTERM handler is installed, and the deadline fires on that, so SIGTERM alone can never
  // stop it. A runner that schedules no escalation is known the moment the deadline returns; the test then kills the
  // child itself, so the run fails at once instead of hanging.
  test("a worker that ignores SIGTERM is killed after the grace and rejects as timed out", async () => {
    const handlerInstalled = Promise.withResolvers<number>()
    const server = createServer((socket) => {
      let pid = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        pid += chunk
      })
      socket.on("end", () => {
        socket.destroy()
        handlerInstalled.resolve(Number(pid))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    try {
      const omoBin = launcherScript(
        `process.on("SIGTERM", () => {})\nrequire("node:net").connect(${port}, "127.0.0.1").end(String(process.pid))\nsetInterval(() => {}, 1000)\n`,
      )
      let deadlineScheduled = false
      let escalated = false
      const schedule: DeadlineScheduler = (expire) => {
        if (deadlineScheduled) {
          escalated = true
          queueMicrotask(expire)
          return () => {}
        }
        deadlineScheduled = true
        void handlerInstalled.promise.then((pid) => {
          expire()
          if (!escalated) process.kill(pid, "SIGKILL")
        })
        return () => {}
      }
      const failure = await runBootstrapWorker(omoBin, { schedule }).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(escalated).toBe(true)
      expect(failure).toBeInstanceOf(BootstrapWorkerTimeout)
    } finally {
      server.close()
    }
  })

  // Bun words a missing executable differently per OS (POSIX "ENOENT", Windows "Executable not found in $PATH").
  test("an omo binary that cannot start rejects with the spawn error", async () => {
    const failure = await runBootstrapWorker(join(scratch(), "missing-omo")).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(BootstrapWorkerTimeout)
    const { code, message } = failure as NodeJS.ErrnoException
    expect(`${code ?? ""} ${message}`).toMatch(/ENOENT|Executable not found/)
  })
})
