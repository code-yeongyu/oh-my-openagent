import { afterEach, describe, expect, jest, test } from "bun:test"

import { KeychainApprovalPendingError } from "../../account-core/src/keystore"
import { readLinkCredentials } from "../device-service-handoff"

// An OS store whose read never answers, as an open keychain approval dialog behaves (#11262).
function unansweredSecrets() {
  const never = new Promise<string | null>(() => {})
  const asked = Promise.withResolvers<void>()
  return {
    asked: asked.promise,
    secrets: {
      get: () => {
        asked.resolve()
        return never
      },
      set: async () => {},
      delete: async () => false,
    },
  }
}

afterEach(() => {
  jest.useRealTimers()
})

describe("omo remote enable's credential read (#11999)", () => {
  test("#given an OS store that never answers #when the link reads the sign-in #then it gives up at the session deadline", async () => {
    // given
    jest.useFakeTimers()
    const store = unansweredSecrets()
    const read = readLinkCredentials("https://api.example.test", {
      secrets: store.secrets,
      platform: "win32",
      lockProbe: async () => "unlocked",
      notice: () => {},
    })
    const settled = read.then(
      () => "answered",
      (error: unknown) => error,
    )

    // when
    await store.asked
    jest.advanceTimersByTime(4_999)
    const beforeDeadline = await Promise.race([settled, Promise.resolve("pending")])
    jest.advanceTimersByTime(1)

    // then
    expect(beforeDeadline).toBe("pending")
    expect(await settled).toBeInstanceOf(KeychainApprovalPendingError)
  })
})
