import { describe, expect, it, onTestFinished } from "bun:test"
import type { PathLike } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { rename as resilientRename, renameToPublish } from "./resilient"
import { renameWithContentionRetry } from "./rename-contention"

function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: rename refused`), { code })
}

function flakyRename(failures: readonly string[]) {
  const calls: Array<[PathLike, PathLike]> = []
  const rename = async (from: PathLike, to: PathLike): Promise<void> => {
    calls.push([from, to])
    const code = failures[calls.length - 1]
    if (code !== undefined) throw fsError(code)
  }
  return { calls, rename }
}

describe("rename under Windows contention", () => {
  it("#given win32 #when the target is held open twice #then the rename retries and lands", async () => {
    const { calls, rename } = flakyRename(["EPERM", "EBUSY"])
    const waits: number[] = []
    await renameWithContentionRetry("a.tmp", "a", {
      rename,
      platform: "win32",
      delaysMs: [5, 7, 9],
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(calls).toHaveLength(3)
    expect(waits).toEqual([5, 7])
  })

  it("#given win32 #when the target stays held #then the rename gives up after the retry budget", async () => {
    const { calls, rename } = flakyRename(["EACCES", "EACCES", "EACCES", "EACCES"])
    const settled = renameWithContentionRetry("a.tmp", "a", {
      rename,
      platform: "win32",
      delaysMs: [1, 1],
      sleep: async () => {},
    })
    await expect(settled).rejects.toMatchObject({ code: "EACCES" })
    expect(calls).toHaveLength(3)
  })

  it("#given win32 and a publish-once target another writer already published #when the rename is refused #then it fails at once without waiting (#16540)", async () => {
    const { calls, rename } = flakyRename(["EPERM", "EPERM"])
    const waits: number[] = []
    const settled = renameWithContentionRetry("peer.tmp", "peer", {
      rename,
      platform: "win32",
      delaysMs: [5, 7, 9],
      sleep: async (ms) => {
        waits.push(ms)
      },
      published: async () => true,
    })
    await expect(settled).rejects.toMatchObject({ code: "EPERM" })
    expect(calls).toHaveLength(1)
    expect(waits).toEqual([])
  })

  it("#given win32 and a publish-once target nobody published yet #when the target is held open once #then the rename retries and lands", async () => {
    const { calls, rename } = flakyRename(["EBUSY"])
    const waits: number[] = []
    await renameWithContentionRetry("peer.tmp", "peer", {
      rename,
      platform: "win32",
      delaysMs: [5, 7, 9],
      sleep: async (ms) => {
        waits.push(ms)
      },
      published: async () => false,
    })
    expect(calls).toHaveLength(2)
    expect(waits).toEqual([5])
  })

  it("#given the memory fs boundary #when a candidate directory is published onto an existing peer #then it is refused and the winner is untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-publish-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    await mkdir(join(dir, "peer"))
    await writeFile(join(dir, "peer", "id"), "1\n")
    await mkdir(join(dir, "peer.tmp"))
    await writeFile(join(dir, "peer.tmp", "id"), "2\n")
    let checks = 0
    const published = async () => {
      checks += 1
      return true
    }
    await expect(renameToPublish(join(dir, "peer.tmp"), join(dir, "peer"), published)).rejects.toHaveProperty("code")
    expect(await readFile(join(dir, "peer", "id"), "utf8")).toBe("1\n")
    expect(checks).toBe(process.platform === "win32" ? 1 : 0)
  })

  it("#given a POSIX platform #when rename reports EPERM #then it fails at once (a real permission error)", async () => {
    const { calls, rename } = flakyRename(["EPERM"])
    const settled = renameWithContentionRetry("a.tmp", "a", {
      rename,
      platform: "darwin",
      delaysMs: [1, 1],
      sleep: async () => {},
    })
    await expect(settled).rejects.toMatchObject({ code: "EPERM" })
    expect(calls).toHaveLength(1)
  })

  it("#given win32 #when the source is missing #then it fails at once (not contention)", async () => {
    const { calls, rename } = flakyRename(["ENOENT"])
    const settled = renameWithContentionRetry("a.tmp", "a", {
      rename,
      platform: "win32",
      delaysMs: [1, 1],
      sleep: async () => {},
    })
    await expect(settled).rejects.toMatchObject({ code: "ENOENT" })
    expect(calls).toHaveLength(1)
  })

  it("#given the memory fs boundary #when it renames a real file #then the file moves", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-rename-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, "state.json.tmp"), "{}\n")
    await resilientRename(join(dir, "state.json.tmp"), join(dir, "state.json"))
    expect(await readFile(join(dir, "state.json"), "utf8")).toBe("{}\n")
  })
})
