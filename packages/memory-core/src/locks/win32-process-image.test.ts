import { describe, expect, test } from "bun:test"
import { basename } from "node:path"
import { getProcessCommandName } from "./process-identity"
import { liveImageName, readNativeImageName } from "./win32-process-image"

describe("Windows process image for a busy lock", () => {
  test.each([
    ["live", 1, 258, "테스트 helper.exe"],
    ["exited during lookup", 1, 0, null],
    ["wait failed", 1, 0xffffffff, null],
    ["image unavailable", 0, 258, null],
  ] as const)(
    "#given a %s holder #then only a live image is returned and its handle closes",
    (_, ok, state, expected) => {
      const closed: bigint[] = []
      const path = "C:\\fixtures\\테스트 helper.exe"
      const name = liveImageName(
        {
          OpenProcess(_access, inherit, pid) {
            expect(inherit).toBe(0)
            expect(pid).toBe(42)
            return 77n
          },
          QueryFullProcessImageNameW(handle, flags, buffer, size) {
            expect(handle).toBe(77n)
            expect(flags).toBe(0)
            expect(size[0]).toBe(buffer.length)
            new Uint8Array(buffer.buffer).set(Buffer.from(path, "utf16le"))
            size[0] = path.length
            return ok
          },
          WaitForSingleObject(handle, ms) {
            expect(handle).toBe(77n)
            expect(ms).toBe(0)
            return state
          },
          CloseHandle(handle) {
            closed.push(BigInt(handle))
            return 1
          },
        },
        42,
      )
      expect(name).toBe(expected)
      expect(closed).toEqual([77n])
    },
  )

  test("#given an invalid PID #then it cannot wrap to a different live process", async () => {
    for (const pid of [0, -1, 1.5, 2 ** 32 + process.pid]) {
      expect(await readNativeImageName(pid)).toBeNull()
    }
  })

  test.if(process.platform === "win32")(
    "#given a live child #then its name does not depend on a tasklist launch",
    async () => {
      const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      })
      try {
        expect(await readNativeImageName(child.pid)).toBe(basename(process.execPath))
        expect(await getProcessCommandName(child.pid)).toBe(basename(process.execPath))
      } finally {
        child.stdin.end()
        await child.exited
      }
    },
  )
})
