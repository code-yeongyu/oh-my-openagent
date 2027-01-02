import { expect, test } from "bun:test"
import { readVerifiedObject, sha256Object } from "./mirror-object"
import { MirrorPlanError } from "./mirror-plan"

const NO_SLEEP = async () => {}

test("an object read that overruns its deadline stops the mirror and names the key (#12304)", async () => {
  const deadline = new AbortController()
  const key = "releases/v5.1.60/omo-darwin-arm64"
  const store = {
    stream: () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          deadline.abort()
          controller.close()
        },
      }),
  }
  await expect(sha256Object(store, key, deadline.signal)).rejects.toThrow(key)
})

test("a completed object read reports the real bytes and sha256", async () => {
  const bytes = new TextEncoder().encode("mirror fixture")
  const store = { stream: () => new Blob([bytes]).stream() }
  const result = await sha256Object(store, "releases/v5/fixture")
  expect(result.size).toBe(bytes.length)
  expect(result.sha256).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"))
})

test("retries a hanging read and succeeds on the second attempt (#18484)", async () => {
  const bytes = new TextEncoder().encode("verified binary")
  const expectedSha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const key = "releases/v5.1.213/omo-darwin-x64"
  let attempts = 0
  let currentController: AbortController | null = null
  const store = {
    stream: () => {
      attempts++
      if (attempts === 1) {
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            currentController?.abort()
            controller.close()
          },
        })
      }
      return new Blob([bytes]).stream()
    },
  }

  const result = await readVerifiedObject(
    store,
    key,
    (stored) => {
      if (stored.sha256 !== expectedSha || stored.size !== bytes.length)
        throw new MirrorPlanError(`read-back mismatch for ${key}`)
    },
    {
      createDeadline: () => {
        currentController = new AbortController()
        return currentController.signal
      },
      sleep: NO_SLEEP,
    },
  )

  expect(attempts).toBe(2)
  expect(result.sha256).toBe(expectedSha)
  expect(result.size).toBe(bytes.length)
})

test("fails and names the file when all three read attempts hang (#18484)", async () => {
  const key = "releases/v5.1.213/omo-darwin-x64"
  let attempts = 0
  let currentController: AbortController | null = null
  const store = {
    stream: () => {
      attempts++
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          currentController?.abort()
          controller.close()
        },
      })
    },
  }

  await expect(
    readVerifiedObject(store, key, () => {}, {
      createDeadline: () => {
        currentController = new AbortController()
        return currentController.signal
      },
      sleep: NO_SLEEP,
    }),
  ).rejects.toThrow(`Timed out reading ${key}`)
  expect(attempts).toBe(3)
})

test("wrong bytes stop immediately without retrying (#18484)", async () => {
  const bytes = new TextEncoder().encode("corrupted payload")
  const key = "releases/v5.1.213/omo-linux-x64"
  let attempts = 0
  const store = {
    stream: () => {
      attempts++
      return new Blob([bytes]).stream()
    },
  }

  await expect(
    readVerifiedObject(
      store,
      key,
      (stored) => {
        if (stored.sha256 !== "0".repeat(64)) throw new MirrorPlanError(`read-back mismatch for ${key}`)
      },
      { sleep: NO_SLEEP },
    ),
  ).rejects.toThrow(MirrorPlanError)
  expect(attempts).toBe(1)
})

test("wrong size stops immediately without retrying (#18484)", async () => {
  const bytes = new TextEncoder().encode("short")
  const expectedSha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const key = "releases/v5.1.213/omo-linux-arm64"
  let attempts = 0
  const store = {
    stream: () => {
      attempts++
      return new Blob([bytes]).stream()
    },
  }

  await expect(
    readVerifiedObject(
      store,
      key,
      (stored) => {
        if (stored.sha256 !== expectedSha || stored.size !== bytes.length + 1)
          throw new MirrorPlanError(`read-back mismatch for ${key}`)
      },
      { sleep: NO_SLEEP },
    ),
  ).rejects.toThrow(MirrorPlanError)
  expect(attempts).toBe(1)
})
