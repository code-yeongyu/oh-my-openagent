import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ACQUISITION_WAIT_MS, withLocalJournalLock } from "./lock"

const dirs: string[] = []
const realDateNow = Date.now
afterEach(() => {
  Date.now = realDateNow
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshLockPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-journal-lock-guard-"))
  dirs.push(dir)
  return join(dir, "state.lock")
}

async function waitForFile(file: string, child: ReturnType<typeof Bun.spawn>): Promise<void> {
  while (!existsSync(file)) {
    if (child.exitCode !== null) throw new Error(`child exited before writing ${file}`)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function holderSource(): string {
  const lockUrl = new URL("./lock.ts", import.meta.url).href
  return `
import { existsSync, writeFileSync } from "node:fs";
const { withLocalJournalLock } = await import(${JSON.stringify(lockUrl)});
const [lockPath, readyPath, releasePath] = process.argv.slice(1);
await withLocalJournalLock(lockPath, async () => {
  writeFileSync(readyPath, String(process.pid));
  while (!existsSync(releasePath)) await new Promise((resolve) => setImmediate(resolve));
});
`
}

function installClock(start: number) {
  let now = start
  const waiters: Array<{ readonly resolve: (value: undefined) => void }> = []
  Date.now = () => {
    for (const waiter of waiters.splice(0)) waiter.resolve(undefined)
    return now
  }
  return {
    set: (value: number) => {
      now = value
    },
    afterNextRead: (): Promise<undefined> => {
      const { promise, resolve } = Promise.withResolvers<undefined>()
      waiters.push({ resolve })
      return promise
    },
  }
}

describe("withLocalJournalLock directory guard", () => {
  // Windows has no lock on a folder; there the lock file alone decides, as before.
  test.skipIf(process.platform === "win32")(
    "#given a new holder whose lock an old contender removed #when a new contender tries #then the directory guard keeps it out",
    async () => {
      const lockPath = freshLockPath()
      const ready = join(lockPath, "..", "ready")
      const release = join(lockPath, "..", "release")
      const child = Bun.spawn({
        cmd: [process.execPath, "-e", holderSource(), lockPath, ready, release],
        stdout: "ignore",
        stderr: "pipe",
      })
      try {
        await waitForFile(ready, child)
        expect(readFileSync(lockPath, "utf8").startsWith(`${child.pid}\n`)).toBe(true)
        // An old omo stale reclaimer unlinks the live new holder's lock without taking the directory guard.
        unlinkSync(lockPath)
        const start = realDateNow()
        const clock = installClock(start)
        const firstRead = clock.afterNextRead()
        const acquisition = withLocalJournalLock(lockPath, async () => "entered").then(
          () => "entered",
          (error: unknown) => error,
        )
        await firstRead
        clock.set(start + ACQUISITION_WAIT_MS + 1)
        const result = await acquisition
        expect(result).toBeInstanceOf(Error)
        expect((result as Error).name).toBe("JournalLockTimeoutError")
        expect(existsSync(ready)).toBe(true)
        expect(existsSync(lockPath)).toBe(false)
      } finally {
        writeFileSync(release, "go")
        await child.exited
      }
    },
  )

  test("#given a live owner recorded in a different identity scheme #when a contender takes its turn #then the owner's lock is kept", async () => {
    const lockPath = freshLockPath()
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", "setTimeout(() => undefined, 60_000)"],
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      writeFileSync(lockPath, `${child.pid}\nps-lstart: Jan  1 00:00:00 2000\n`, {
        encoding: "utf8",
        mode: 0o600,
      })
      const start = realDateNow()
      const clock = installClock(start)
      const firstRead = clock.afterNextRead()
      const realKill = process.kill
      const probed = Promise.withResolvers<undefined>()
      process.kill = ((pid: number, signal?: string | number) => {
        const result = realKill.call(process, pid, signal)
        if (pid === child.pid && signal === 0) probed.resolve(undefined)
        return result
      }) as typeof process.kill
      const acquisition = withLocalJournalLock(lockPath, async () => "entered").then(
        () => "entered",
        (error: unknown) => error,
      )
      try {
        await firstRead
        await probed.promise
        clock.set(start + ACQUISITION_WAIT_MS + 1)
        const result = await acquisition
        expect(result).toBeInstanceOf(Error)
        expect((result as Error).name).toBe("JournalLockTimeoutError")
        expect(readFileSync(lockPath, "utf8")).toBe(`${child.pid}\nps-lstart: Jan  1 00:00:00 2000\n`)
      } finally {
        process.kill = realKill
      }
    } finally {
      child.kill()
      await child.exited
    }
  })
})
