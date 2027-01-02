import { expect, test } from "bun:test"
import { sha256Object } from "./mirror-object"

const key = "releases/v5.1.213/omo-darwin-x64"
const bytes = new TextEncoder().encode("mirror fixture")
const real = { size: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }

/** A bucket whose first reads hang after half the file, or break; its later reads are whole. */
function bucket(bad: number, how: "hangs" | "breaks" | "ends early" = "hangs") {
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
          else if (how === "ends early") controller.close()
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
  const read = () => sha256Object(store, key, bytes.length, limit, async (ms) => pauses.push(ms))
  return { read, pauses, limits, reads: () => reads }
}

test("a whole object reports its real bytes and sha256 from one read", async () => {
  const { read, reads } = bucket(0)
  expect(await read()).toEqual(real)
  expect(reads()).toBe(1)
})

test.each(["hangs", "breaks", "ends early"] as const)(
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

test("an object of other bytes is read once and left to the caller", async () => {
  const store = { stream: () => new Blob(["other bytes, and more"]).stream() }
  let reads = 0
  const counted = { stream: () => ((reads += 1), store.stream()) }
  expect((await sha256Object(counted, key, bytes.length)).sha256).not.toBe(real.sha256)
  expect(reads).toBe(1)
})
