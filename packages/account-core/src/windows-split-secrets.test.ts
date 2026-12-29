import { AsyncResource } from "node:async_hooks"
import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { createCredentialStore, type SecretApi, tidyWindowsSignIn } from "./keystore"
import type { Credentials } from "./protocol"
import { createSession } from "./session"
import { grant, noOwnDevice, privateKeys, temporaryHome } from "./test-support"
import { withCredentialLock } from "./credential-lock"
import { removeUnnamedParts, WINDOWS_ENTRY_BYTES } from "./windows-split-secrets"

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

// A store that answers every name with the same value has parts without end; counting them must not wait for one to be missing.
describe("a store that never runs out of parts", () => {
  const endless = () => {
    const windows = credentialManager()
    let reads = 0
    const secrets: SecretApi = {
      ...windows.secrets,
      get: async (entry) => {
        reads += 1
        if (reads > 10_000) throw new Error("the count did not stop by itself")
        // Gives the test's own deadline a turn.
        if (reads % 500 === 0) await new Promise((resolve) => setImmediate(resolve))
        return /\.[ab]\.\d+$/.test(entry.name) ? "again" : windows.secrets.get(entry)
      },
    }
    return { windows, secrets, reads: () => reads }
  }

  test("#given such a store #when the person signs out #then the sign-out fails and says so", async () => {
    const { windows, secrets, reads } = endless()
    await windows.store().write(signIn(1000))

    const failure = await windows
      .store(secrets)
      .clear()
      .then(
        () => "signed out",
        (error: Error) => error.message,
      )

    expect(failure).toContain("Cannot access Windows Credential Manager")
    expect(reads()).toBeLessThan(200)
  })

  test("#given such a store #when omo starts #then the clean-up ends with an error", async () => {
    const { secrets, reads } = endless()
    const home = await temporaryHome()

    const failure = await tidyWindowsSignIn(api, { platform: "win32", secrets, home }).then(
      () => "done",
      (error: Error) => error.message,
    )

    expect(failure).toBe("The credential store names more parts than a sign-in can have.")
    expect(reads()).toBeLessThan(200)
  })
})

test("#given a main entry that names more parts than a sign-in can have #when it is read #then the parts are not read at all", async () => {
  const windows = credentialManager()
  await windows.store().write(signIn(6000))
  const main = [...windows.entries.keys()].find((name) => !name.includes(".")) ?? ""
  windows.entries.set(main, (windows.entries.get(main) ?? "").replace(/"count":\d+/, '"count":1000000'))
  let parts = 0
  const secrets: SecretApi = {
    ...windows.secrets,
    get: async (entry) => {
      if (!entry.name.includes(".")) return windows.secrets.get(entry)
      parts += 1
      if (parts > 10_000) throw new Error("the read did not stop by itself")
      return "again"
    },
  }

  await expect(windows.store(secrets).read()).rejects.toThrow("can't be read")
  expect(parts).toBe(0)
})

test("#given a sign-in that is too long for the parts allowed #when it is stored #then that fails before anything is written", async () => {
  const windows = credentialManager()
  const refused = await windows
    .store()
    .write(signIn(300_000))
    .then(
      () => "stored",
      () => "refused",
    )

  expect(refused).toBe("refused")
  expect([...windows.entries.keys()]).toEqual([])
})

describe("the clean-up at omo's start", () => {
  // Another omo does not run in the lock holder's async context.
  const outside = AsyncResource.bind((run: () => Promise<void>) => run())
  const partsOf = (entries: ReadonlyMap<string, string>) =>
    [...entries.keys()].filter((name) => /\.[ab]\.\d+$/.test(name))

  test("#given parts without a main entry #when omo starts #then they are gone", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    await windows.store().write(signIn(6000))
    // What an omo that knows only the main entry does on sign-out.
    for (const name of windows.entries.keys())
      if (!partsOf(windows.entries).includes(name)) windows.entries.delete(name)
    expect(partsOf(windows.entries).length).toBeGreaterThan(1)

    await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home })

    expect([...windows.entries.keys()]).toEqual([])
  })

  test("#given a split sign-in and parts of an earlier one #when omo starts #then only the earlier parts go and the sign-in reads as before", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    const current = signIn(3000)
    await windows.store().write(current)
    const named = partsOf(windows.entries)
    for (const name of named) windows.entries.set(name.replace(".a.", ".b."), "earlier")

    await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home })

    expect(partsOf(windows.entries)).toEqual(named)
    expect(await windows.store().read()).toMatchObject({ accessToken: current.accessToken })
  })

  test("#given a sign-in that is just being stored, its parts written and its main entry not yet #when a second omo starts #then the sign-in is kept", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    const current = signIn(6000)
    const partsWritten = Promise.withResolvers<string>()
    const goOn = Promise.withResolvers<void>()
    const paused: SecretApi = {
      ...windows.secrets,
      set: async (entry) => {
        if (entry.value.startsWith('{"omoSplit"')) {
          partsWritten.resolve(entry.name)
          await goOn.promise
        }
        return windows.secrets.set(entry)
      },
    }
    const writing = createCredentialStore(api, { platform: "win32", secrets: paused, home }).write(current)
    const key = { service: "omo-cli", name: await partsWritten.promise }

    // The writer holds the lock, so whoever asks for it gets it only once the main entry is written.
    await removeUnnamedParts(windows.secrets, key, async (action) => {
      goOn.resolve()
      await writing
      await action()
    })
    goOn.resolve()
    await writing

    expect(await windows.store().read()).toMatchObject({ accessToken: current.accessToken })
  })

  test("#given another omo holds the sign-in lock #when omo starts with parts to remove #then it removes them only after the lock is free", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    await windows.store().write(signIn(6000))
    const parts = partsOf(windows.entries)
    for (const name of windows.entries.keys()) if (!parts.includes(name)) windows.entries.delete(name)
    let tidying = Promise.resolve()

    await withCredentialLock(
      api,
      async () => {
        const looked = Promise.withResolvers<void>()
        const secrets: SecretApi = {
          ...windows.secrets,
          get: async (entry) => {
            if (entry.name.endsWith(".b.0")) looked.resolve()
            return windows.secrets.get(entry)
          },
        }
        tidying = outside(() => tidyWindowsSignIn(api, { platform: "win32", secrets, home }))
        await looked.promise
        // Everything the clean-up does without waiting for the lock is done by the next turn of the event loop.
        await new Promise((resolve) => setImmediate(resolve))
        expect(partsOf(windows.entries)).toEqual(parts)
      },
      home,
    )
    await tidying

    expect([...windows.entries.keys()]).toEqual([])
  })

  // An app that ships its own omo gives it a home of its own (OMO_HOME): the same stored sign-in, another lock.
  test("#given an omo with another home is just storing a sign-in #when omo starts #then the sign-in is kept although the lock is free here", async () => {
    const windows = credentialManager()
    const [theirs, ours] = [await temporaryHome(), await temporaryHome()]
    const current = signIn(6000)
    const partsWritten = Promise.withResolvers<void>()
    const goOn = Promise.withResolvers<void>()
    const paused: SecretApi = {
      ...windows.secrets,
      set: async (entry) => {
        if (entry.value.startsWith('{"omoSplit"')) {
          partsWritten.resolve()
          await goOn.promise
        }
        return windows.secrets.set(entry)
      },
    }
    const writing = createCredentialStore(api, { platform: "win32", secrets: paused, home: theirs }).write(current)
    await partsWritten.promise

    await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home: ours })
    goOn.resolve()
    await writing

    expect(await windows.store().read()).toMatchObject({ accessToken: current.accessToken })
  })

  test("#given parts to remove #when an omo with another home stores a new sign-in in their place meanwhile #then the new parts are kept", async () => {
    const windows = credentialManager()
    const [theirs, ours] = [await temporaryHome(), await temporaryHome()]
    await windows.store().write(signIn(6000))
    for (const name of windows.entries.keys())
      if (!partsOf(windows.entries).includes(name)) windows.entries.delete(name)
    const current = signIn(6000, { refreshToken: "a-new-one".padEnd(64, "x") })
    let stored = false
    const meanwhile: SecretApi = {
      ...windows.secrets,
      delete: async (entry) => {
        if (!stored) {
          stored = true
          await createCredentialStore(api, { platform: "win32", secrets: windows.secrets, home: theirs }).write(current)
        }
        return windows.secrets.delete(entry)
      },
    }

    await tidyWindowsSignIn(api, { platform: "win32", secrets: meanwhile, home: ours })

    expect(await windows.store().read()).toMatchObject({ accessToken: current.accessToken })
  })

  // One slot in use, the other left by a write that was cut off: the other omo has to take the slot being emptied.
  test.each(["is still storing", "has stored"])(
    "#given the clean-up is emptying a slot #when an omo with another home %s a new sign-in there #then the new sign-in is kept",
    async (state) => {
      const windows = credentialManager()
      const [theirs, ours] = [await temporaryHome(), await temporaryHome()]
      await windows.store().write(signIn(6000))
      for (const name of partsOf(windows.entries)) windows.entries.set(name.replace(".a.", ".b."), "earlier")
      const current = signIn(6000, { refreshToken: "a-new-one".padEnd(64, "x") })
      const partsWritten = Promise.withResolvers<void>()
      const goOn = Promise.withResolvers<void>()
      if (state === "has stored") goOn.resolve()
      const paused: SecretApi = {
        ...windows.secrets,
        set: async (entry) => {
          if (entry.value.startsWith('{"omoSplit"')) {
            partsWritten.resolve()
            await goOn.promise
          }
          return windows.secrets.set(entry)
        },
      }
      let writing: Promise<void> | undefined
      const meanwhile: SecretApi = {
        ...windows.secrets,
        delete: async (entry) => {
          const deleted = await windows.secrets.delete(entry)
          if (writing === undefined) {
            writing = createCredentialStore(api, { platform: "win32", secrets: paused, home: theirs }).write(current)
            await (state === "has stored" ? writing : partsWritten.promise)
          }
          return deleted
        },
      }

      await tidyWindowsSignIn(api, { platform: "win32", secrets: meanwhile, home: ours })
      goOn.resolve()
      await writing

      expect(await windows.store().read()).toMatchObject({ accessToken: current.accessToken })
    },
  )

  test("#given parts of a sign-in at another account service #when omo starts #then they stay", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    await createCredentialStore("https://other.example.test", {
      platform: "win32",
      secrets: windows.secrets,
      home,
    }).write(signIn(6000))
    for (const name of windows.entries.keys())
      if (!partsOf(windows.entries).includes(name)) windows.entries.delete(name)
    const theirs = [...windows.entries]
    expect(theirs.length).toBeGreaterThan(1)

    await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home })

    expect([...windows.entries]).toEqual(theirs)
  })

  test("#given a write that was cut off long ago #when omo starts #then what it left is removed", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    windows.crashAfter(4)
    await windows
      .store()
      .write(signIn(6000))
      .catch(() => undefined)
    windows.recover()
    expect(windows.entries.size).toBeGreaterThan(1)
    const later = Date.now() + 60 * 60_000
    const clock = spyOn(Date, "now").mockImplementation(() => later)
    onTestFinished(() => clock.mockRestore())

    await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home })

    expect([...windows.entries.keys()]).toEqual([])
  })

  test("#given a long sign-in is stored #when the write is done, and again when the person signs out #then no note of the write is left", async () => {
    const windows = credentialManager()
    const notes = () => [...windows.entries.keys()].filter((name) => name.endsWith(".writing"))

    await windows.store().write(signIn(6000))
    expect(notes()).toEqual([])
    // A write that was cut off, then a sign-out.
    windows.crashAfter(2)
    await windows
      .store()
      .write(signIn(6000))
      .catch(() => undefined)
    windows.recover()
    expect(notes()).toHaveLength(1)
    await windows.store().clear()

    expect([...windows.entries.keys()]).toEqual([])
  })

  test("#given a write that was cut off before its first part #when omo starts #then its note goes after ten minutes, not before", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    windows.crashAfter(1)
    await windows
      .store()
      .write(signIn(6000))
      .catch(() => undefined)
    windows.recover()
    const started = Date.now()
    const clock = spyOn(Date, "now")
    onTestFinished(() => clock.mockRestore())
    const startAfter = async (minutes: number) => {
      clock.mockImplementation(() => started + minutes * 60_000)
      await tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home })
      return windows.entries.size
    }

    expect([await startAfter(9), await startAfter(11)]).toEqual([1, 0])
  })

  test("#given nothing to tidy up #when omo starts #then it changes nothing and does not wait for the sign-in lock", async () => {
    const windows = credentialManager()
    const home = await temporaryHome()
    await windows.store().write(signIn(6000))
    windows.crashAfter(1000)

    await withCredentialLock(
      api,
      async () => {
        await outside(() => tidyWindowsSignIn(api, { platform: "win32", secrets: windows.secrets, home }))
      },
      home,
    )

    expect(windows.changes()).toBe(0)
  })
})
