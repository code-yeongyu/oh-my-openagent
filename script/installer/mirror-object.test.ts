import { expect, spyOn, test } from "bun:test"
import {
  existsObjectWithRetry,
  READ_TIMEOUT_MS,
  readVerifiedObject,
  sha256Object,
  syncReleaseAsset,
  verifyReadBackAsset,
} from "./mirror-object"
import { MirrorPlanError } from "./mirror-plan"
import type { R2Store } from "./r2-store"

function bytesStream(payload: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload)
      controller.close()
    },
  })
}

function hangingStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueues or closes to simulate a stalled R2 read-back.
    },
  })
}

test("READ_TIMEOUT_MS defaults to 60 seconds and wires into default sha256Object deadline", async () => {
  expect(READ_TIMEOUT_MS).toBe(60_000)
  const timeoutSpy = spyOn(AbortSignal, "timeout")
  const payload = new TextEncoder().encode("timeout-contract")
  const store: Pick<R2Store, "stream"> = {
    stream: () => bytesStream(payload),
  }
  try {
    const result = await sha256Object(store, "releases/v1.0.0/contract.bin")
    expect(result.size).toBe(payload.byteLength)
    expect(timeoutSpy).toHaveBeenCalledWith(60_000)
  } finally {
    timeoutSpy.mockRestore()
  }
})

test("a completed object read reports the real bytes and sha256", async () => {
  const payload = new TextEncoder().encode("installer-mirror-object")
  const expected = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
  const store: Pick<R2Store, "stream"> = {
    stream: () => bytesStream(payload),
  }

  const result = await sha256Object(store, "releases/v1.0.0/asset.tar.gz")
  expect(result).toEqual({ sha256: expected, size: payload.byteLength })
})

test("readVerifiedObject cuts off a stalled unclosed stream at the deadline and retries", async () => {
  const payload = new TextEncoder().encode("retried-r2-readback")
  const expected = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
  let attempts = 0
  const store: Pick<R2Store, "stream"> = {
    stream: () => {
      attempts += 1
      return attempts === 1 ? hangingStream() : bytesStream(payload)
    },
  }

  const sleeps: number[] = []
  const result = await readVerifiedObject(
    store,
    "releases/v1.0.0/asset.tar.gz",
    (stored) => {
      if (stored.sha256 !== expected || stored.size !== payload.byteLength) {
        throw new MirrorPlanError("mismatch")
      }
    },
    {
      timeoutMs: 25,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    },
  )

  expect(attempts).toBe(2)
  expect(sleeps.length).toBe(1)
  expect(result).toEqual({ sha256: expected, size: payload.byteLength })
})

test("readVerifiedObject retries transient stream errors up to 3 attempts", async () => {
  const payload = new TextEncoder().encode("transient-recovery")
  const expected = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
  let attempts = 0
  const store: Pick<R2Store, "stream"> = {
    stream: () => {
      attempts += 1
      if (attempts < 3) {
        throw new Error("socket reset by peer")
      }
      return bytesStream(payload)
    },
  }

  const result = await readVerifiedObject(
    store,
    "releases/v1.0.0/asset.tar.gz",
    (stored) => {
      if (stored.sha256 !== expected || stored.size !== payload.byteLength) {
        throw new MirrorPlanError("mismatch")
      }
    },
    { timeoutMs: 25, sleep: async () => undefined },
  )

  expect(attempts).toBe(3)
  expect(result).toEqual({ sha256: expected, size: payload.byteLength })
})

test("readVerifiedObject does not retry MirrorPlanError when bytes or size disagree", async () => {
  const payload = new TextEncoder().encode("corrupt-bytes")
  let attempts = 0
  const store: Pick<R2Store, "stream"> = {
    stream: () => {
      attempts += 1
      return bytesStream(payload)
    },
  }

  await expect(
    readVerifiedObject(
      store,
      "releases/v1.0.0/asset.tar.gz",
      () => {
        throw new MirrorPlanError("read-back mismatch")
      },
      { timeoutMs: 25, sleep: async () => undefined },
    ),
  ).rejects.toThrow("read-back mismatch")
  expect(attempts).toBe(1)
})

test("readVerifiedObject stops after 3 stalled unclosed streams", async () => {
  let attempts = 0
  const store: Pick<R2Store, "stream"> = {
    stream: () => {
      attempts += 1
      return hangingStream()
    },
  }

  await expect(
    readVerifiedObject(store, "releases/v1.0.0/asset.tar.gz", () => undefined, {
      timeoutMs: 20,
      sleep: async () => undefined,
    }),
  ).rejects.toThrow()
  expect(attempts).toBe(3)
})

test("existsObjectWithRetry bounds a stalled exists probe and retries", async () => {
  let attempts = 0
  const store: Pick<R2Store, "exists"> = {
    exists: () => {
      attempts += 1
      if (attempts === 1) {
        return new Promise<boolean>(() => undefined)
      }
      return Promise.resolve(true)
    },
  }

  const found = await existsObjectWithRetry(store, "releases/v1.0.0/asset.tar.gz", {
    timeoutMs: 20,
    sleep: async () => undefined,
  })
  expect(found).toBe(true)
  expect(attempts).toBe(2)
})

test("release handoff helpers retry stalled exists/read-back and fail fast on size mismatch", async () => {
  const payload = new TextEncoder().encode("release-binary-bytes")
  const sha256 = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
  const asset = { name: "asset.tar.gz", sha256, size: payload.byteLength }

  let existsAttempts = 0
  let streamAttempts = 0
  const store: Pick<R2Store, "exists" | "stream"> = {
    exists: () => {
      existsAttempts += 1
      return existsAttempts === 1 ? new Promise<boolean>(() => undefined) : Promise.resolve(true)
    },
    stream: () => {
      streamAttempts += 1
      return streamAttempts === 1 ? hangingStream() : bytesStream(payload)
    },
  }

  let uploaded = false
  const outcome = await syncReleaseAsset(
    store,
    "releases/v1.0.0/asset.tar.gz",
    asset,
    async () => {
      uploaded = true
    },
    { timeoutMs: 20, sleep: async () => undefined },
  )
  expect(outcome).toBe("kept")
  expect(uploaded).toBe(false)
  expect(existsAttempts).toBe(2)
  expect(streamAttempts).toBe(2)

  // Caller-level read-back handoff retries a stalled stream and rejects size mismatch without retrying.
  let rbAttempts = 0
  const rbStore: Pick<R2Store, "stream"> = {
    stream: () => {
      rbAttempts += 1
      return rbAttempts === 1 ? hangingStream() : bytesStream(payload)
    },
  }
  const verified = await verifyReadBackAsset(rbStore, "releases/v1.0.0/asset.tar.gz", asset, {
    timeoutMs: 20,
    sleep: async () => undefined,
  })
  expect(verified).toEqual({ sha256, size: payload.byteLength })
  expect(rbAttempts).toBe(2)

  let mismatchAttempts = 0
  await expect(
    verifyReadBackAsset(
      {
        stream: () => {
          mismatchAttempts += 1
          return bytesStream(payload)
        },
      },
      "releases/v1.0.0/asset.tar.gz",
      { ...asset, size: payload.byteLength + 1 },
      { timeoutMs: 20, sleep: async () => undefined },
    ),
  ).rejects.toThrow("read-back mismatch")
  expect(mismatchAttempts).toBe(1)
})
