import { expect, test } from "bun:test"
import { sha256Object } from "./mirror-object"

const key = "releases/v5.1.213/omo-darwin-x64"
const bytes = new TextEncoder().encode("mirror fixture")
const real = { size: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }

/** A bucket whose first reads hang after half the file, or break; its later reads are whole. */
function bucket(bad: number, how: "hangs" | "breaks" = "hangs") {
  const limits: AbortController[] = []
  const pauses: number[] = []
  let reads = 0
  const store = {
    stream: () => {
      reads += 1
      if (reads > bad) return new Blob([bytes]).stream()
      const limit = limits.at(-1)
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 5))
        },
        pull(controller) {
          if (how === "breaks") controller.error(new Error("connection reset"))
          else limit?.abort()
        },
      })
    },
  }
  const limit = () => {
    const controller = new AbortController()
    limits.push(controller)
    return controller.signal
  }
  const read = () => sha256Object(store, key, limit, async (ms) => pauses.push(ms))
  return { read, pauses, limits, reads: () => reads }
}

test("a whole object reports its real bytes and sha256 from one read", async () => {
  const { read, reads } = bucket(0)
  expect(await read()).toEqual(real)
  expect(reads()).toBe(1)
})

test.each(["hangs", "breaks"] as const)(
  "a read that %s is done again from the start, with a limit of its own",
  async (how) => {
    const { read, reads, limits, pauses } = bucket(2, how)
    expect(await read()).toEqual(real)
    expect(reads()).toBe(3)
    expect(new Set(limits).size).toBe(3)
    expect(pauses).toHaveLength(2)
  },
)

test("an object that never arrives stops the mirror after three reads and names the key (#12304)", async () => {
  const { read, reads } = bucket(9)
  await expect(read()).rejects.toThrow(`Timed out reading ${key}`)
  expect(reads()).toBe(3)
})
