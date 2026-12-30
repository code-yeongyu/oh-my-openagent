import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { CredentialStore, Credentials } from "@oh-my-opencode/account-core"

import { createCliAccountSource } from "./account-source"

// #18141: a 401 from the account service is a definite answer for that token. One refresh may
// answer it; a sign-in refused after that ends with one line and no further asks until the
// stored sign-in changes. A passing failure (503) keeps the caller's retry.

const dirs: string[] = []
const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function credentials(accessToken: string, refreshToken: string): Credentials {
  const signing = generateKeyPairSync("ed25519")
  const sealing = generateKeyPairSync("x25519")
  return {
    accessToken,
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshToken,
    device: { id: "dev_service_row", name: "laptop" },
    signingPrivateKey: signing.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    sealingPrivateKey: sealing.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  }
}

function memoryStore(initial: Credentials): CredentialStore {
  let value: Credentials | null = initial
  return {
    read: async () => value,
    readAuthoritative: async () => value,
    write: async (next) => {
      value = next
    },
    clear: async () => {
      value = null
    },
  }
}

interface Seen {
  readonly method: string
  readonly path: string
  readonly token: string | null
}

async function fixture(handler: (seen: Seen) => Response) {
  const home = await mkdtemp(join(tmpdir(), "omo-account-refused-"))
  dirs.push(home)
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const entry: Seen = {
        method: request.method,
        path: new URL(request.url).pathname,
        token: request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
      }
      seen.push(entry)
      return handler(entry)
    },
  })
  servers.push(server)
  const lines: string[] = []
  const store = memoryStore(credentials("access-1", "refresh-1"))
  const source = createCliAccountSource({
    api: `http://127.0.0.1:${server.port}`,
    store,
    home,
    logger: { warn: (line) => lines.push(line) },
  })
  return { seen, lines, store, source }
}

const refused = () => Response.json({ error: { code: "unauthorized" } }, { status: 401 })
const meOk = () => Response.json({ user: { id: "u" }, account: { id: "acct_1" } })
const devicesOk = () => Response.json({ devices: [{ id: "dev_service_row", current: true, revokedAt: null }] })
const rotated = () =>
  Response.json({
    accessToken: "access-2",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshToken: "refresh-2",
  })

describe("the CLI account source when the service refuses the sign-in (#18141)", () => {
  test("#given every request answers 401 #when resolving repeatedly #then one account read, one refresh, one line, and a new sign-in resolves without a restart", async () => {
    // given
    let signedInAgain = false
    const f = await fixture((seen) => {
      if (signedInAgain && seen.token === "access-new") return seen.path === "/v1/me" ? meOk() : devicesOk()
      return refused()
    })

    // when
    expect(await f.source()).toBeNull()
    expect(await f.source()).toBeNull()
    expect(await f.source()).toBeNull()

    // then
    expect(f.seen.filter((entry) => entry.path === "/v1/me")).toHaveLength(1)
    expect(f.seen.filter((entry) => entry.path === "/v1/session/refresh")).toHaveLength(1)
    expect(f.lines).toHaveLength(1)
    expect(f.lines[0]).toContain("refused this sign-in")

    // when: a new sign-in lands on the same machine
    signedInAgain = true
    await f.store.write({ ...credentials("access-new", "refresh-new"), credentialGeneration: "gen-new" })
    const account = await f.source()

    // then
    expect(account?.accountId).toBe("acct_1")
  })

  test("#given the refresh succeeds but the new token is refused too #when resolving repeatedly #then at most one account read per token and nothing more is asked", async () => {
    // given
    const f = await fixture((seen) => (seen.path === "/v1/session/refresh" ? rotated() : refused()))

    // when
    expect(await f.source()).toBeNull()
    const asked = f.seen.length
    expect(await f.source()).toBeNull()
    expect(await f.source()).toBeNull()

    // then
    expect(f.seen.filter((entry) => entry.path === "/v1/me").map((entry) => entry.token)).toEqual([
      "access-1",
      "access-2",
    ])
    expect(f.seen).toHaveLength(asked)
    expect(f.lines).toHaveLength(1)
  })

  test("#given the first token is refused and the refreshed one works #when resolving #then the account resolves on the new token", async () => {
    // given
    const f = await fixture((seen) => {
      if (seen.path === "/v1/session/refresh") return rotated()
      if (seen.token !== "access-2") return refused()
      return seen.path === "/v1/me" ? meOk() : devicesOk()
    })

    // when
    const account = await f.source()

    // then
    expect(account?.accountId).toBe("acct_1")
    expect(await account?.accessToken()).toBe("access-2")
    expect(f.lines).toHaveLength(0)
  })

  test("#given a 503 then a healthy service #when resolving #then the failure throws for the retry and the next resolve recovers by itself", async () => {
    // given
    let healthy = false
    const f = await fixture((seen) => {
      if (!healthy) return Response.json({ error: { code: "unavailable" } }, { status: 503 })
      return seen.path === "/v1/me" ? meOk() : devicesOk()
    })

    // when / then
    await expect(f.source()).rejects.toThrow("503")
    healthy = true
    expect((await f.source())?.accountId).toBe("acct_1")
    expect(f.seen.filter((entry) => entry.path === "/v1/session/refresh")).toHaveLength(0)
    expect(f.lines).toHaveLength(0)
  })
})
