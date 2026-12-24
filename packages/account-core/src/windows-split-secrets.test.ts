import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { createCredentialStore, type SecretApi } from "./keystore"
import type { Credentials } from "./protocol"
import { createSession } from "./session"
import { grant, noOwnDevice, privateKeys, temporaryHome } from "./test-support"
import { WINDOWS_ENTRY_BYTES } from "./windows-split-secrets"

const api = "https://windows.example.test"

/** Windows Credential Manager's rule for one entry. `failAt` makes the n-th change from now fail, as a crash would. */
function credentialManager() {
  const entries = new Map<string, string>()
  let changes = 0
  let failAt = Number.POSITIVE_INFINITY
  const change = () => {
    changes += 1
    if (changes >= failAt) throw Object.assign(new Error("stopped"), { code: "ERR_SECRETS_PLATFORM_ERROR" })
  }
  const secrets: SecretApi = {
    get: async ({ name }) => entries.get(name) ?? null,
    set: async ({ name, value }) => {
      if (Buffer.byteLength(value) > WINDOWS_ENTRY_BYTES)
        throw Object.assign(new Error(`${value} (code: 1783)`), { code: "ERR_SECRETS_PLATFORM_ERROR" })
      change()
      entries.set(name, value)
    },
    delete: async ({ name }) => {
      change()
      return entries.delete(name)
    },
  }
  return {
    entries,
    secrets,
    store: (over: SecretApi = secrets) => createCredentialStore(api, { platform: "win32", secrets: over }),
    crashAfter: (count: number) => {
      changes = 0
      failAt = count + 1
    },
    /** How many changes were made since the last `crashAfter`. */
    changes: () => changes,
    recover: () => {
      failAt = Number.POSITIVE_INFINITY
    },
  }
}

const signIn = (bytes: number, more: Partial<Credentials> = {}): Credentials => {
  const base = { ...grant, ...privateKeys, ...more }
  const generation = JSON.stringify({ credentialGeneration: crypto.randomUUID() }).length - 1
  return {
    ...base,
    accessToken: "a".repeat(bytes - Buffer.byteLength(JSON.stringify({ ...base, accessToken: "" })) - generation),
  }
}

test("#given a sign-in just below one Windows entry #when its token is refreshed #then the attempt record is stored and the refresh is sent", async () => {
  const windows = credentialManager()
  const store = windows.store()
  await store.write(signIn(2400, { accessTokenExpiresAt: "2000-01-01T00:00:00Z" }))
  expect(windows.entries.size).toBe(1)
  let pending: Credentials | null = null
  const answer = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init)
    const devices = noOwnDevice(request)
    if (devices) return devices
    pending = await windows.store().read()
    return Response.json({ accessToken: "new", accessTokenExpiresAt: "2099-01-01T00:00:00Z", refreshToken: "next" })
  }
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect }),
  )
  onTestFinished(() => fetcher.mockRestore())
  const session = createSession({ api, store, home: await temporaryHome(), beforeKeysDiscarded: async () => undefined })

  expect(await session.accessToken()).toBe("new")

  expect(pending).toMatchObject({ refreshState: "uncertain", refreshToken: grant.refreshToken })
  expect(Buffer.byteLength(JSON.stringify(pending))).toBeGreaterThan(WINDOWS_ENTRY_BYTES)
  expect(await store.read()).toMatchObject({ accessToken: "new", refreshToken: "next" })
  expect(windows.entries.size).toBe(1)
})

describe("a sign-in longer than one Windows entry", () => {
  test("is read back by another process, counts bytes and not letters, and leaves nothing after a sign-out", async () => {
    const windows = credentialManager()
    const long = signIn(6000, { device: { id: "device-1", name: "책상 위의 컴퓨터" } })
    await windows.store().write(long)
    expect(await windows.store().read()).toMatchObject(long)
    const letters = signIn(2500, { device: { id: "device-1", name: "컴".repeat(60) } })
    expect(JSON.stringify(letters).length).toBeLessThan(WINDOWS_ENTRY_BYTES)
    await windows.store().write({ ...letters, accessToken: `${letters.accessToken}${"a".repeat(100)}` })
    expect((await windows.store().read())?.device.name).toBe("컴".repeat(60))
    await windows.store().clear()
    expect(windows.entries.size).toBe(0)
  })

  test("an interrupted write leaves the old sign-in or the new one, and the next write cleans up", async () => {
    const sizes = [600, 5000, 9000]
    for (const from of sizes)
      for (const to of sizes) {
        const windows = credentialManager()
        await windows.store().write(signIn(from, { refreshToken: "old" }))
        windows.crashAfter(Number.POSITIVE_INFINITY)
        await windows.store().write(signIn(to, { refreshToken: "old" }))
        const total = windows.changes()
        expect(total).toBeGreaterThan(0)
        for (let done = 0; done < total; done += 1) {
          windows.recover()
          await windows.store().write(signIn(from, { refreshToken: "old" }))
          windows.crashAfter(done)
          const written = await windows
            .store()
            .write(signIn(to, { refreshToken: "new" }))
            .then(
              () => true,
              () => false,
            )
          windows.recover()
          const after = (await windows.store().read())?.refreshToken
          // A write that reported success must have stored the new value.
          expect(after === "new" || (after === "old" && !written)).toBe(true)
        }
        await windows.store().write(signIn(600))
        expect(windows.entries.size).toBe(1)
      }
  })

  test("a sign-out that cannot remove every part fails, and the next one finishes it", async () => {
    const windows = credentialManager()
    await windows.store().write(signIn(5000))
    windows.crashAfter(1)
    await expect(windows.store().clear()).rejects.toThrow("Windows Credential Manager")
    windows.recover()
    expect(await windows.store().read()).toBeNull()
    expect(windows.entries.size).toBeGreaterThan(0)
    await windows.store().clear()
    expect(windows.entries.size).toBe(0)
  })

  test("a read that overlaps a write returns a whole sign-in", async () => {
    const windows = credentialManager()
    await windows.store().write(signIn(5000, { refreshToken: "old" }))
    let overlapped = false
    const reader = windows.store({
      ...windows.secrets,
      get: async (key) => {
        const value = await windows.secrets.get(key)
        if (!overlapped) {
          overlapped = true
          await windows.store().write(signIn(5000, { refreshToken: "new" }))
        }
        return value
      },
    })
    expect((await reader.read())?.refreshToken).toBe("new")
  })

  test("a damaged part reads as an invalid sign-in, not as an unavailable store", async () => {
    const windows = credentialManager()
    await windows.store().write(signIn(5000))
    const part = [...windows.entries.keys()].find((name) => name.endsWith(".1"))
    windows.entries.delete(part ?? "")
    await expect(windows.store().read()).rejects.toThrow("can't be read")
  })
})

test("a refused write names the store's code and number and never the secret", async () => {
  const refused: SecretApi = {
    get: async () => null,
    set: async () => {
      throw Object.assign(new Error(`${grant.refreshToken} (code: 1783)`), { code: "ERR_SECRETS_PLATFORM_ERROR" })
    },
    delete: async () => false,
  }
  const store = createCredentialStore(api, { platform: "win32", secrets: refused })
  const failure = String(await store.write(signIn(600)).catch((error: unknown) => error))
  expect(failure).toContain("Cannot access Windows Credential Manager (ERR_SECRETS_PLATFORM_ERROR, 1783).")
  expect(failure).not.toContain(grant.refreshToken)
})
