import { describe, expect, it, onTestFinished, spyOn } from "bun:test"
import type { PathLike } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { renameWithContentionRetry } from "../../fs/rename-contention"
import * as resilient from "../../fs/resilient"
import { DevicePeerError, loadOrCreateDevicePeer } from "./device-peer"

// The publish rename is driven through the real contention policy as Windows (platform "win32") with the fs call
// injected at the boundary, so both outcomes below are pinned on every OS: a target another writer already saved is
// a lost race the open resolves to the winner, while a permission refusal is the open's own failure (#16540).

const DELAYS_MS: readonly number[] = [5, 7, 9]
const WINNER = "4242"
const MACHINE = "machine-a"

function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: rename refused`), { code })
}

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "memory-device-peer-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function publishAsWindows(refuse: (to: PathLike) => Promise<void>) {
  const calls: PathLike[] = []
  const waits: number[] = []
  let checks = 0
  const spy = spyOn(resilient, "renameToPublish").mockImplementation((from, to, published) =>
    renameWithContentionRetry(from, to, {
      platform: "win32",
      delaysMs: DELAYS_MS,
      sleep: async (ms) => {
        waits.push(ms)
      },
      published: async () => {
        checks += 1
        return published()
      },
      rename: async (_source, target) => {
        calls.push(target)
        await refuse(target)
      },
    }),
  )
  onTestFinished(() => spy.mockRestore())
  return { calls, waits, checks: () => checks }
}

async function saveWinner(target: PathLike): Promise<void> {
  await mkdir(target, { recursive: true })
  await writeFile(join(String(target), "id"), `${WINNER}\n`)
  await writeFile(join(String(target), "machine"), `${MACHINE}\n`)
}

describe("device peer publish on a Windows rename refusal", () => {
  for (const code of ["EPERM", "EACCES", "EEXIST"]) {
    it(`#given another writer already saved the peer #when the publish is refused with ${code} #then the open resolves to the saved peer at once`, async () => {
      const dir = await stateDir()
      const path = join(dir, "peer")
      const publish = publishAsWindows(async (target) => {
        await saveWinner(target)
        throw fsError(code)
      })

      const opened = await loadOrCreateDevicePeer(path, MACHINE)

      expect(opened).toEqual({ peer: WINNER, retired: false })
      expect(publish.calls).toHaveLength(1)
      expect(publish.waits).toEqual([])
      expect(await readdir(dir)).toEqual(["peer"])
    })
  }

  for (const code of ["EPERM", "EACCES"]) {
    it(`#given nothing is saved #when every publish is refused with ${code} (a permission error) #then the open fails with that error after the retry budget`, async () => {
      const dir = await stateDir()
      const path = join(dir, "peer")
      const publish = publishAsWindows(async () => {
        throw fsError(code)
      })

      const opened = loadOrCreateDevicePeer(path, MACHINE)

      await expect(opened).rejects.toMatchObject({ code })
      await expect(opened).rejects.not.toBeInstanceOf(DevicePeerError)
      expect(publish.calls).toHaveLength(DELAYS_MS.length + 1)
      expect(publish.waits).toEqual([...DELAYS_MS])
      expect(publish.checks()).toBe(DELAYS_MS.length)
      expect(await readdir(dir)).toEqual([])
    })
  }
})
