import { expect, test } from "bun:test"
import type { Mode, OpenMode, PathLike } from "node:fs"
import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getProcessStartIdentity } from "@oh-my-opencode/memory-core/process-identity"

async function createTempDirectory(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

function createSignal(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveSignal: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    resolveSignal = resolve
  })

  if (resolveSignal === undefined) {
    throw new Error("signal resolver was not initialized")
  }

  return { promise, resolve: resolveSignal }
}

function createErrnoError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code })
}

test("withLock serializes concurrent work", async () => {
  // given
  const { withLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-serialize-")
  const lockPath = join(rootDirectory, "lock")
  const probePath = join(rootDirectory, "probe.txt")
  await writeFile(probePath, "ready")
  const activeMarkers = new Set<string>()
  const overlapObserved: string[] = []
  const firstAcquired = createSignal()
  const releaseFirst = createSignal()

  // when
  const first = withLock(lockPath, async () => {
    activeMarkers.add("first")
    await writeFile(probePath, "first-start")
    firstAcquired.resolve()
    await releaseFirst.promise
    if (activeMarkers.has("second")) overlapObserved.push("first")
    activeMarkers.delete("first")
    return "first"
  })

  await firstAcquired.promise

  const second = withLock(lockPath, async () => {
    activeMarkers.add("second")
    if (activeMarkers.has("first")) overlapObserved.push("second")
    const currentProbe = await readFile(probePath, "utf8")
    activeMarkers.delete("second")
    return currentProbe
  })

  releaseFirst.resolve()
  const results = await Promise.all([first, second])

  // then
  expect(results[0]).toBe("first")
  expect(results).toHaveLength(2)
  expect(overlapObserved).toEqual([])
  await rm(rootDirectory, { recursive: true, force: true })
})

test("atomicWrite leaves no partial file when rename fails", async () => {
  // given
  const rootDirectory = await createTempDirectory("locks-atomic-")
  const targetPath = join(rootDirectory, "target.txt")
  await writeFile(targetPath, "old content")
  const renameCalls: string[] = []

  const { atomicWrite } = await import("./locks")

  // when
  const result = atomicWrite(targetPath, "new content", {
    rename: async (from: PathLike, to: PathLike) => {
      renameCalls.push(`${from}->${to}`)
      throw new Error("rename failed")
    },
  })

  // then
  await expect(result).rejects.toThrow("rename failed")
  expect(await readFile(targetPath, "utf8")).toBe("old content")
  expect(renameCalls).toHaveLength(1)

  const directoryEntries = await readdir(rootDirectory)
  expect(directoryEntries.some((entry) => entry.startsWith("target.txt.tmp."))).toBe(false)
  await rm(rootDirectory, { recursive: true, force: true })
})

test("lock open treats EPERM as contention when the lock path exists", async () => {
  // given
  const { assertRetryableLockOpenError } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-eperm-existing-")
  const lockPath = join(rootDirectory, "lock")
  await writeFile(lockPath, "owner\n123\n456\n")

  // when
  const result = assertRetryableLockOpenError(lockPath, createErrnoError("EPERM"))

  // then
  await expect(result).resolves.toBeUndefined()
  await rm(rootDirectory, { recursive: true, force: true })
})

test("lock open treats EPERM access probes as possible contention", async () => {
  // given
  const { assertRetryableLockOpenError } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-eperm-access-")
  const lockPath = join(rootDirectory, "lock")
  const accessCalls: string[] = []

  // when
  const result = assertRetryableLockOpenError(lockPath, createErrnoError("EPERM"), {
    access: async (path: PathLike) => {
      accessCalls.push(String(path))
      throw createErrnoError("EPERM")
    },
  })

  // then
  await expect(result).resolves.toBeUndefined()
  expect(accessCalls).toEqual([lockPath])
  await rm(rootDirectory, { recursive: true, force: true })
})

test("lock open treats Windows EPERM with an existing parent as possible contention", async () => {
  // given
  const { assertRetryableLockOpenError } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-eperm-win-parent-")
  const lockPath = join(rootDirectory, "lock")
  const accessCalls: string[] = []

  // when
  const result = assertRetryableLockOpenError(lockPath, createErrnoError("EPERM"), {
    platform: "win32",
    access: async (path: PathLike) => {
      accessCalls.push(String(path))
      if (String(path) === lockPath) {
        throw createErrnoError("ENOENT")
      }
    },
  })

  // then
  await expect(result).resolves.toBeUndefined()
  expect(accessCalls).toEqual([lockPath, rootDirectory])
  await rm(rootDirectory, { recursive: true, force: true })
})

test("lock open rethrows EPERM when the lock path does not exist", async () => {
  // given
  const { assertRetryableLockOpenError } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-eperm-missing-")
  const lockPath = join(rootDirectory, "lock")

  // when
  const result = assertRetryableLockOpenError(lockPath, createErrnoError("EPERM"), { platform: "linux" })

  // then
  await expect(result).rejects.toThrow("EPERM")
  await rm(rootDirectory, { recursive: true, force: true })
})

test("lock open rethrows Windows EPERM when the lock parent does not exist", async () => {
  // given
  const { assertRetryableLockOpenError } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-eperm-win-missing-")
  const lockPath = join(rootDirectory, "missing", "lock")

  // when
  const result = assertRetryableLockOpenError(lockPath, createErrnoError("EPERM"), { platform: "win32" })

  // then
  await expect(result).rejects.toThrow("EPERM")
  await rm(rootDirectory, { recursive: true, force: true })
})

test("atomicWrite syncs temp files through a writable handle", async () => {
  // given
  const rootDirectory = await createTempDirectory("locks-atomic-writable-")
  const targetPath = join(rootDirectory, "target.txt")
  const openFlags: string[] = []

  const { atomicWrite } = await import("./locks")

  // when
  await atomicWrite(targetPath, "new content", {
    rename,
    open: async (filePath: PathLike, flags?: OpenMode, mode?: Mode) => {
      openFlags.push(String(flags))
      return await open(filePath, flags, mode)
    },
  })

  // then
  expect(openFlags).toEqual(["wx"])
  expect(await readFile(targetPath, "utf8")).toBe("new content")
  await rm(rootDirectory, { recursive: true, force: true })
})

test("detects and reaps stale lock entries", async () => {
  // given
  const { detectStaleLock, reapStaleLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-stale-")
  const lockPath = join(rootDirectory, "lock")
  const staleContent = `fake-owner-name\n999999999\n${Date.now() - 600_000}\n`
  await writeFile(lockPath, staleContent)

  // when
  const staleDetected = await detectStaleLock(lockPath, 300_000)
  await reapStaleLock(lockPath)

  // then
  expect(staleDetected).toBe(true)
  await expect(readFile(lockPath, "utf8")).rejects.toThrow()
  await rm(rootDirectory, { recursive: true, force: true })
})

test("#given a lock for this pid from a prior process incarnation #when detectStaleLock runs #then it is stale even while the pid is live", async () => {
  // given
  const { detectStaleLock, lockOwnerInstanceId } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-pid-reuse-")
  const lockPath = join(rootDirectory, "lock")
  const priorInstanceId = "00000000-0000-4000-8000-000000000001"
  expect(priorInstanceId).not.toBe(lockOwnerInstanceId)
  const start = await getProcessStartIdentity(process.pid)
  if (start === null) throw new Error("process-start identity unavailable")
  const priorStart = `${start.slice(0, start.indexOf(":"))}:0`
  await writeFile(lockPath, `prior-owner\n${process.pid}\n${Date.now()}\n${priorInstanceId}\n${priorStart}\n`)

  // when
  const staleDetected = await detectStaleLock(lockPath, 300_000)

  // then
  expect(staleDetected).toBe(true)
  await rm(rootDirectory, { recursive: true, force: true })
})

test("#given this process holds the lock #when detectStaleLock runs from the same process #then it is not stale", async () => {
  // given
  const { detectStaleLock, withLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-same-instance-")
  const lockPath = join(rootDirectory, "lock")

  // when
  const staleDetected = await withLock(lockPath, async () => await detectStaleLock(lockPath, 300_000))

  // then
  expect(staleDetected).toBe(false)
  await rm(rootDirectory, { recursive: true, force: true })
})

test("#given a recycled-pid lock file #when withLock runs #then it reaps and acquires without waiting out the lock timeout", async () => {
  // given
  const { withLock, lockOwnerInstanceId } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-pid-reuse-acquire-")
  const lockPath = join(rootDirectory, "lock")
  const start = await getProcessStartIdentity(process.pid)
  if (start === null) throw new Error("process-start identity unavailable")
  const priorStart = `${start.slice(0, start.indexOf(":"))}:0`
  await writeFile(
    lockPath,
    `prior-owner\n${process.pid}\n${Date.now()}\n00000000-0000-4000-8000-000000000002\n${priorStart}\n`,
  )
  expect(lockOwnerInstanceId).not.toBe("00000000-0000-4000-8000-000000000002")

  // when
  const result = await withLock(lockPath, async () => "acquired", { staleAfterMs: 300_000 })

  // then
  expect(result).toBe("acquired")
  await expect(readFile(lockPath, "utf8")).rejects.toThrow()
  await rm(rootDirectory, { recursive: true, force: true })
}, 2_000)

test("#given legacy 3-line payloads #when detectStaleLock runs #then only a dead pid is stale", async () => {
  const { detectStaleLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-legacy-3line-")
  const livePath = join(rootDirectory, "live.lock")
  const deadPath = join(rootDirectory, "dead.lock")
  await writeFile(livePath, `legacy-live\n${process.pid}\n${Date.now()}\n`)
  await writeFile(deadPath, `legacy-dead\n999999999\n${Date.now() - 600_000}\n`)
  expect(await detectStaleLock(livePath, 300_000)).toBe(false)
  expect(await detectStaleLock(deadPath, 300_000)).toBe(true)
  await rm(rootDirectory, { recursive: true, force: true })
})

test("#given a lock held by a live foreign pid #when detectStaleLock runs #then it is not stale", async () => {
  const { detectStaleLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-foreign-live-")
  const lockPath = join(rootDirectory, "lock")
  const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  })
  try {
    const childPid = child.pid
    if (childPid === undefined) throw new Error("foreign holder spawn produced no pid")
    process.kill(childPid, 0)
    await writeFile(lockPath, `foreign-owner\n${childPid}\n${Date.now()}\nforeign-instance\n`)
    expect(await detectStaleLock(lockPath, 300_000)).toBe(false)
    child.kill()
    await child.exited
    expect(await detectStaleLock(lockPath, 300_000)).toBe(true)
  } finally {
    child.kill()
    await child.exited
    await rm(rootDirectory, { recursive: true, force: true })
  }
})

test("publishes a complete lock record before staleAfterMs zero contenders can observe it", async () => {
  const { publishLockRecord } = await import("./lock-publish")
  const { reapStaleLock } = await import("./locks")
  const rootDirectory = await createTempDirectory("locks-atomic-publish-")
  const lockPath = join(rootDirectory, "lock")
  let firstTempOpened = false
  const firstOpened = createSignal()
  const releaseFirst = createSignal()

  const first = publishLockRecord(lockPath, "first\n1\n1\n", {
    beforeRecordWrite: async () => {
      if (!firstTempOpened) {
        firstTempOpened = true
        firstOpened.resolve()
        await releaseFirst.promise
      }
    },
  })

  await firstOpened.promise
  expect(await reapStaleLock(lockPath, 0)).toBe("absent")
  const second = await publishLockRecord(lockPath, "second\n2\n2\n")
  expect(second).toBe(true)
  expect(await readFile(lockPath, "utf8")).toBe("second\n2\n2\n")

  releaseFirst.resolve()
  expect(await first).toBe(false)
  expect(await readFile(lockPath, "utf8")).toBe("second\n2\n2\n")
  await rm(rootDirectory, { recursive: true, force: true })
})
