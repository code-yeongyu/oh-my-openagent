// given / when / then
import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Credentials } from "@oh-my-opencode/account-core"
import {
  AccountCorePort,
  createAccountFeature,
  NO_SECRET_STORE_REASON,
  type AccountPort,
  type AccountSecretApi,
  type AccountStatus,
} from "../src/features/account.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { MicroFeature, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const API = "https://api.example.test"
const ACCESS_SENTINEL = "access-token-sentinel-value"
const REFRESH_SENTINEL = "refresh-token-sentinel-value"
const THROW_SENTINEL = "throwing-store-sentinel-value"

function memorySecrets(): AccountSecretApi {
  const map = new Map<string, string>()
  const id = (key: { readonly service: string; readonly name: string }): string => `${key.service}\n${key.name}`
  return {
    get: async (key) => map.get(id(key)) ?? null,
    set: async (key) => {
      map.set(id(key), key.value)
    },
    delete: async (key) => map.delete(id(key)),
  }
}

function throwingSecrets(): AccountSecretApi {
  const fail = async (): Promise<never> => {
    throw new Error(`secret store exploded: ${THROW_SENTINEL}`)
  }
  return { get: fail, set: fail, delete: fail }
}

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "omo-account-wire-"))
}

interface ToolDef {
  execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown>
}

function toolFrom(registration: Registration, name: string): ToolDef {
  const raw: unknown = registration.tools?.[name]
  if (typeof raw !== "object" || raw === null) throw new Error(`missing tool ${name}`)
  const execute = (raw as Record<string, unknown>)["execute"]
  if (typeof execute !== "function") throw new Error(`tool ${name} has no execute`)
  return { execute: execute as ToolDef["execute"] }
}

async function initFeature<T extends MicroFeature>(feature: T): Promise<Registration> {
  const composed = createFeatureContext({ client: createFakeHost(), directory: "/tmp", worktree: "/tmp" })
  return feature.init(composed.forFeature(feature))
}

function expectNoSecretEcho(status: AccountStatus, secrets: readonly string[]): void {
  const serialized = JSON.stringify(status)
  for (const secret of secrets) expect(serialized).not.toContain(secret)
  expect(Object.keys(status).every((key) => ["signedIn", "provider", "expiresAt", "reason"].includes(key))).toBe(true)
}

describe("account-core wiring", () => {
  test("#given in-memory SecretApi with empty store #when AccountCorePort status #then signedIn false without reason", async () => {
    // given
    const port = new AccountCorePort({ secrets: memorySecrets(), api: API, platform: "darwin", home: tempHome() })
    // when
    const out = await port.status()
    // then
    expect(out).toEqual({ signedIn: false })
  })

  test("#given in-memory SecretApi with empty store #when account_status via feature deps #then signedIn false", async () => {
    // given
    const feature = createAccountFeature({
      secrets: memorySecrets(),
      api: API,
      platform: "darwin",
      home: tempHome(),
    })
    const registration = await initFeature(feature)
    // when
    const out = await toolFrom(registration, "account_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ signedIn: false })
  })

  test("#given a stored credential written through the real store #when AccountCorePort status #then signedIn with expiry only, secrets never returned", async () => {
    // given
    const { createCredentialStore } = await import("@oh-my-opencode/account-core")
    const secrets = memorySecrets()
    const home = tempHome()
    const signingPrivateKey = generateKeyPairSync("ed25519")
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64")
    const sealingPrivateKey = generateKeyPairSync("x25519")
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64")
    const fixture: Credentials = {
      signingPrivateKey,
      sealingPrivateKey,
      accessToken: ACCESS_SENTINEL,
      refreshToken: REFRESH_SENTINEL,
      accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      device: { id: "fixture-device", name: "fixture" },
      accountId: "fixture-account",
    }
    const store = createCredentialStore(API, { secrets, platform: "darwin", home })
    await store.write(fixture)
    const port = new AccountCorePort({ secrets, api: API, platform: "darwin", home })
    // when
    const out = await port.status()
    // then
    expect(out).toEqual({ signedIn: true, expiresAt: "2099-01-01T00:00:00.000Z" })
    expectNoSecretEcho(out, [ACCESS_SENTINEL, REFRESH_SENTINEL, signingPrivateKey, sealingPrivateKey])
  })

  test("#given throwing SecretApi #when AccountCorePort status #then signedIn false with short reason and no secret echo", async () => {
    // given
    const port = new AccountCorePort({ secrets: throwingSecrets(), api: API, platform: "darwin", home: tempHome() })
    // when
    const out = await port.status()
    // then
    expect(out.signedIn).toBe(false)
    expect(typeof out.reason).toBe("string")
    expect(out.reason).not.toBe("")
    expect((out.reason ?? "").length).toBeLessThanOrEqual(80)
    expectNoSecretEcho(out, [THROW_SENTINEL])
  })

  test("#given null secrets #when AccountCorePort status #then signedIn false with no-secret-store reason", async () => {
    // given
    const port = new AccountCorePort({ secrets: null, api: API, platform: "darwin", home: tempHome() })
    // when
    const out = await port.status()
    // then
    expect(out).toEqual({ signedIn: false, reason: "no secret store available" })
    expect(out).toEqual({ signedIn: false, reason: NO_SECRET_STORE_REASON })
  })

  test("#given explicitly injected port plus throwing secrets #when account_status #then injected port wins over AccountCorePort", async () => {
    // given
    const port: AccountPort = {
      async status() {
        return { signedIn: true, provider: "injected", expiresAt: "2099-01-01T00:00:00Z" }
      },
    }
    const feature = createAccountFeature({
      port,
      secrets: throwingSecrets(),
      api: API,
      platform: "darwin",
      home: tempHome(),
    })
    const registration = await initFeature(feature)
    // when
    const out = await toolFrom(registration, "account_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({ signedIn: true, provider: "injected", expiresAt: "2099-01-01T00:00:00Z" })
  })
})
