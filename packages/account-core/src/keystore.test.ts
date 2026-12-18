import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { lstat, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import {
  createCredentialStore,
  CredentialStoreError,
  credentialId,
  InvalidCredentialState,
  KeychainDeleteRefusedError,
  KeychainLockedError,
  type SecretApi,
} from "./keystore"
import type { SecretServiceLockState } from "./secret-service-lock"
import { grant, memorySecrets, privateKeys, temporaryHome } from "./test-support"

describe("OS credential storage", () => {
  test.each(["read", "readAuthoritative"] as const)(
    "%s reports corrupt credentials with the account-forget recovery error",
    async (read) => {
      const store = createCredentialStore("https://api.omo.dev", {
        platform: "darwin",
        secrets: {
          get: async () => "{",
          set: async () => {
            throw new Error("unexpected write")
          },
          delete: async () => {
            throw new Error("unexpected delete")
          },
        },
      })
      const error = await store[read]().catch((error) => error)
      expect(error).toBeInstanceOf(InvalidCredentialState)
      expect(error.message).toBe(
        "The OmO sign-in saved on this computer can't be read. Run omo account forget to remove it, then sign in again from the OmO desktop app on this computer, or with omo login in a terminal.",
      )
    },
  )

  test.each(["darwin", "linux", "win32"] as const)(
    "delegates %s storage exclusively to the in-process secret API",
    async (platform) => {
      const memory = memorySecrets()
      const store = createCredentialStore("https://api.omo.dev", {
        secrets: memory.api,
        platform,
        lockProbe: async () => "unlocked",
      })
      const record = { ...grant, ...privateKeys }
      await store.write(record)
      expect(await store.read()).toMatchObject(record)
      expect(memory.values.size).toBe(1)
      expect(JSON.parse(memory.writes[0] ?? "")).toMatchObject(record)
      await store.clear()
      expect(await store.read()).toBeNull()
    },
  )

  test("isolates origins and canonicalizes trailing slash", async () => {
    const memory = memorySecrets()
    await memory.store("https://api.omo.dev/").write({ ...grant, ...privateKeys })
    expect(await memory.store("https://api.omo.dev").read()).not.toBeNull()
    expect(await memory.store("https://other.example").read()).toBeNull()
  })

  test("unavailable store fails without exposing native error contents", async () => {
    const store = createCredentialStore("https://api.omo.dev", {
      secrets: {
        get: async () => {
          throw new Error(grant.refreshToken)
        },
        set: async () => {
          throw new Error(grant.refreshToken)
        },
        delete: async () => {
          throw new Error(grant.refreshToken)
        },
      },
      platform: "linux",
      lockProbe: async () => "unlocked",
    })
    for (const action of [() => store.read(), () => store.write({ ...grant, ...privateKeys }), () => store.clear()]) {
      try {
        await action()
        throw new Error("unexpected success")
      } catch (error) {
        expect(String(error)).toContain("Secret Service")
        expect(String(error)).not.toContain(grant.refreshToken)
      }
    }
  })

  // Bun.secrets rejects a refused macOS delete with its own code and the OSStatus at the end of the message.
  const refusedDelete = (code: string, status: number): SecretApi => ({
    get: async () => null,
    set: async () => {},
    delete: async () => {
      throw Object.assign(new Error(`The operation was refused. (code: ${status})`), { code })
    },
  })

  test.each([
    ["ERR_SECRETS_AUTH_FAILED", -25293],
    ["ERR_SECRETS_USER_CANCELED", -128],
    ["ERR_SECRETS_ACCESS_DENIED", -61],
  ] as const)(
    "#given an unlocked macOS Keychain that refuses the delete with %s #when the sign-in is cleared #then it fails as a delete refusal carrying OSStatus %d, never the unlock advice",
    async (code, status) => {
      const store = createCredentialStore("https://api.omo.dev", {
        platform: "darwin",
        secrets: refusedDelete(code, status),
      })
      const failure = await store.clear().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(KeychainDeleteRefusedError)
      expect(failure).not.toBeInstanceOf(KeychainLockedError)
      expect((failure as KeychainDeleteRefusedError).osStatus).toBe(status)
      expect(String(failure)).not.toContain("Unlock")
    },
  )

  test("#given a locked macOS Keychain refusing the delete with -25308 #when the sign-in is cleared #then it stays the locked outcome", async () => {
    const store = createCredentialStore("https://api.omo.dev", {
      platform: "darwin",
      secrets: refusedDelete("ERR_SECRETS_INTERACTION_NOT_ALLOWED", -25308),
    })
    const failure = await store.clear().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(KeychainLockedError)
    expect(failure).not.toBeInstanceOf(KeychainDeleteRefusedError)
  })

  test.each(["darwin", "win32"] as const)(
    "unsupported runtimes on %s fail closed with no file fallback",
    (platform) => {
      expect(() => createCredentialStore("https://api.omo.dev", { secrets: null, platform })).toThrow("Bun")
    },
  )

  test.skipIf(process.env.OMO_TEST_REAL_KEYSTORE !== "1")("opt-in real OS keystore smoke", async () => {
    const store = createCredentialStore(`https://${randomUUID()}.example`)
    try {
      await store.write({ ...grant, ...privateKeys })
      expect((await store.read())?.refreshToken).toBe(grant.refreshToken)
    } finally {
      await store.clear()
    }
  })
})

describe("Linux with no Secret Service keeps the shared sign-in in a private state file (#7185b)", () => {
  const api = "https://api.omo.dev"
  const record = { ...grant, ...privateKeys }
  const stateFile = (home: string) => join(home, ".omo", "account-state", `omo-cli-${credentialId(api)}.json`)
  // `platform: "linux"` picks the store family, but the state file itself is real: it proves it is private with the
  // host's POSIX owner uid and mode bits, which a Windows host does not have (its own suite in state-file-store.test.ts
  // is gated the same way). Cases that never touch the file still run on every host.
  const stateFileTest = test.skipIf(process.platform === "win32")
  const missing = async (path: string) => (await lstat(path).catch(() => null)) === null
  const watched = (secrets: SecretApi = memorySecrets().api) => {
    const calls: string[] = []
    const api: SecretApi = {
      get: (key) => {
        calls.push("get")
        return secrets.get(key)
      },
      set: (key) => {
        calls.push("set")
        return secrets.set(key)
      },
      delete: (key) => {
        calls.push("delete")
        return secrets.delete(key)
      },
    }
    return { api, calls }
  }
  const linuxStore = (home: string, secrets: SecretApi | null, lock: SecretServiceLockState, notices: string[] = []) =>
    createCredentialStore(api, {
      secrets,
      platform: "linux",
      lockProbe: async () => lock,
      home,
      notice: (message) => {
        notices.push(message)
      },
    })

  stateFileTest(
    "#given no Secret Service on the bus #then the sign-in round-trips through a 0600 file and libsecret is never called",
    async () => {
      const home = await temporaryHome()
      const secrets = watched()
      const notices: string[] = []
      const store = linuxStore(home, secrets.api, "absent", notices)
      await store.write(record)
      expect(await store.read()).toMatchObject(record)
      expect(await store.readAuthoritative()).toMatchObject(record)
      expect(store.storage?.()).toBe("file")
      expect((await stat(stateFile(home))).mode & 0o777).toBe(0o600)
      expect(secrets.calls).toEqual([])
      expect(notices).toHaveLength(1)
      expect(notices.join("\n")).not.toContain(grant.refreshToken)
      await store.clear()
      expect(await missing(stateFile(home))).toBe(true)
      expect(await store.read()).toBeNull()
    },
  )

  stateFileTest("#given no Bun.secrets on Linux #then the state file is the store", async () => {
    const home = await temporaryHome()
    const store = linuxStore(home, null, "unknown")
    await store.write(record)
    expect(await store.read()).toMatchObject(record)
    expect(store.storage?.()).toBe("file")
  })

  test("#given an unlocked keyring #then libsecret holds the sign-in and no state file is written", async () => {
    const home = await temporaryHome()
    const memory = memorySecrets()
    const store = linuxStore(home, memory.api, "unlocked")
    await store.write(record)
    expect(await store.read()).toMatchObject(record)
    expect(store.storage?.()).toBe("keyring")
    expect(memory.values.size).toBe(1)
    expect(await missing(join(home, ".omo", "account-state"))).toBe(true)
  })

  test("#given a locked keyring #then it stays keychain-locked and nothing falls back to the file", async () => {
    const home = await temporaryHome()
    const secrets = watched()
    const store = linuxStore(home, secrets.api, "locked")
    await expect(store.write(record)).rejects.toBeInstanceOf(KeychainLockedError)
    await expect(store.read()).rejects.toBeInstanceOf(KeychainLockedError)
    expect(secrets.calls).toEqual([])
    expect(await missing(join(home, ".omo", "account-state"))).toBe(true)
  })

  test("#given a Secret Service whose store fails #then the failure stands and no state file is written", async () => {
    const home = await temporaryHome()
    const failing: SecretApi = {
      get: async () => {
        throw new Error("synthetic libsecret failure")
      },
      set: async () => {
        throw new Error("synthetic libsecret failure")
      },
      delete: async () => {
        throw new Error("synthetic libsecret failure")
      },
    }
    const store = linuxStore(home, failing, "unlocked")
    await expect(store.write(record)).rejects.toBeInstanceOf(CredentialStoreError)
    await expect(store.read()).rejects.toBeInstanceOf(CredentialStoreError)
    expect(await missing(join(home, ".omo", "account-state"))).toBe(true)
  })

  stateFileTest(
    "#given a state file and now an unlocked keyring #then the sign-in moves to libsecret, is read back, then the file goes",
    async () => {
      const home = await temporaryHome()
      await linuxStore(home, null, "absent").write(record)
      const written = await readFile(stateFile(home), "utf8")
      const memory = memorySecrets()
      const store = linuxStore(home, memory.api, "unlocked")
      expect(await store.read()).toMatchObject(record)
      expect(store.storage?.()).toBe("keyring")
      expect([...memory.values.values()]).toEqual([written])
      expect(await missing(stateFile(home))).toBe(true)
    },
  )

  stateFileTest("#given a state file and a keyring write that fails #then the file is kept", async () => {
    const home = await temporaryHome()
    await linuxStore(home, null, "absent").write(record)
    const written = await readFile(stateFile(home), "utf8")
    const refusing: SecretApi = {
      get: async () => null,
      set: async () => {
        throw new Error("synthetic libsecret write failure")
      },
      delete: async () => true,
    }
    await expect(linuxStore(home, refusing, "unlocked").read()).rejects.toBeInstanceOf(CredentialStoreError)
    expect(await readFile(stateFile(home), "utf8")).toBe(written)
  })

  stateFileTest("#given a state file and a keyring read-back that differs #then the file is kept", async () => {
    const home = await temporaryHome()
    await linuxStore(home, null, "absent").write(record)
    const written = await readFile(stateFile(home), "utf8")
    let stored = false
    const lossy: SecretApi = {
      get: async () => (stored ? "{}" : null),
      set: async () => {
        stored = true
      },
      delete: async () => true,
    }
    await expect(linuxStore(home, lossy, "unlocked").read()).rejects.toBeInstanceOf(CredentialStoreError)
    expect(await readFile(stateFile(home), "utf8")).toBe(written)
  })

  stateFileTest(
    "#given a probe that cannot answer #then an existing state file stays in use, and with none libsecret is used",
    async () => {
      const home = await temporaryHome()
      await linuxStore(home, null, "absent").write(record)
      const secrets = watched()
      const kept = linuxStore(home, secrets.api, "unknown")
      expect(await kept.read()).toMatchObject(record)
      expect(kept.storage?.()).toBe("file")
      expect(secrets.calls).toEqual([])
      await kept.clear()
      const fresh = linuxStore(home, secrets.api, "unknown")
      await fresh.write(record)
      expect(fresh.storage?.()).toBe("keyring")
      expect(secrets.calls).toContain("set")
      expect(await missing(stateFile(home))).toBe(true)
    },
  )

  stateFileTest("#when forgotten with both a state file and a keyring item #then both are removed", async () => {
    const home = await temporaryHome()
    await linuxStore(home, null, "absent").write(record)
    const memory = memorySecrets()
    await memory.api.set({ service: "omo-cli", name: credentialId(api), value: JSON.stringify(record) })
    await linuxStore(home, memory.api, "unlocked").clear()
    expect(await missing(stateFile(home))).toBe(true)
    expect(memory.values.size).toBe(0)
  })

  // #13640 review M1: a process that could not reach the keyring (cron, su, ssh with no session bus) may have written
  // another sign-in to the file; moving it must never replace the sign-in the keyring already holds.
  const otherRecord = {
    ...record,
    device: { id: "device-2", name: "Other CLI" },
    signingPrivateKey: "synthetic-signing-private-2",
    sealingPrivateKey: "synthetic-sealing-private-2",
    refreshToken: "synthetic-refresh-token-2",
  }
  const keyringValue = (memory: ReturnType<typeof memorySecrets>) =>
    JSON.parse([...memory.values.values()][0] ?? "null")

  stateFileTest(
    "#given the keyring holds sign-in A and the file holds B #when the keyring answers #then A stays, the file is kept, one line says so",
    async () => {
      const home = await temporaryHome()
      await linuxStore(home, null, "absent").write(otherRecord)
      const written = await readFile(stateFile(home), "utf8")
      const memory = memorySecrets()
      await linuxStore(await temporaryHome(), memory.api, "unlocked").write(record)
      const notices: string[] = []
      const store = linuxStore(home, memory.api, "unlocked", notices)
      expect(await store.read()).toMatchObject(record)
      expect(await store.read()).toMatchObject(record)
      expect(store.storage?.()).toBe("keyring")
      expect(keyringValue(memory)).toMatchObject({ device: record.device })
      expect(await readFile(stateFile(home), "utf8")).toBe(written)
      expect(notices).toHaveLength(1)
      expect(notices.join("\n")).not.toContain(otherRecord.refreshToken)
    },
  )

  stateFileTest(
    "#given the same sign-in in both #then only a file at least as fresh as the keyring moves over it",
    async () => {
      for (const [keyringExpiry, moves] of [
        ["2098-01-01T00:00:00.000Z", true],
        ["2099-01-01T00:00:00.000Z", true],
        ["2100-01-01T00:00:00.000Z", false],
      ] as const) {
        const home = await temporaryHome()
        await linuxStore(home, null, "absent").write(record)
        const written = await readFile(stateFile(home), "utf8")
        const memory = memorySecrets()
        const inKeyring = JSON.stringify({
          ...JSON.parse(written),
          accessTokenExpiresAt: keyringExpiry,
          accessToken: "older",
        })
        await memory.api.set({ service: "omo-cli", name: credentialId(api), value: inKeyring })
        await linuxStore(home, memory.api, "unlocked").read()
        expect({
          keyringExpiry,
          keyring: [...memory.values.values()][0],
          fileKept: !(await missing(stateFile(home))),
        }).toEqual({
          keyringExpiry,
          keyring: moves ? written : inKeyring,
          fileKept: !moves,
        })
      }
    },
  )

  stateFileTest(
    "#given the keyring holds A and the file holds B #when signed out #then only the sign-in in use goes",
    async () => {
      const home = await temporaryHome()
      await linuxStore(home, null, "absent").write(otherRecord)
      const memory = memorySecrets()
      await linuxStore(await temporaryHome(), memory.api, "unlocked").write(record)
      await linuxStore(home, memory.api, "unlocked").clear()
      expect(memory.values.size).toBe(0)
      expect(await missing(stateFile(home))).toBe(false)

      const unanswered = await temporaryHome()
      await linuxStore(unanswered, null, "absent").write(otherRecord)
      const kept = memorySecrets()
      await linuxStore(await temporaryHome(), kept.api, "unlocked").write(record)
      await linuxStore(unanswered, kept.api, "unknown").clear()
      expect(await missing(stateFile(unanswered))).toBe(true)
      expect(keyringValue(kept)).toMatchObject({ device: record.device })
    },
  )
})
