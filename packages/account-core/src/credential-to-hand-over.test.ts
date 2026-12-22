import { describe, expect, test } from "bun:test"

import { credentialToHandOver } from "./credential-to-hand-over"
import type { Credentials } from "./protocol"
import { createSession } from "./session"
import { fakeApi, grant, memorySecrets, noOwnDevice, privateKeys, refusal, temporaryHome } from "./test-support"

const expired: Credentials = { ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00.000Z" }

async function handedOver(credentials: Credentials, refresh: () => Response) {
  const calls: string[] = []
  const api = fakeApi((request) => {
    const { pathname } = new URL(request.url)
    if (pathname === "/v1/session/refresh") {
      calls.push(pathname)
      return refresh()
    }
    return noOwnDevice(request) ?? new Response("{}", { status: 404 })
  })
  const store = memorySecrets().store(api)
  await store.write(credentials)
  const session = createSession({
    api,
    store,
    home: await temporaryHome(),
    beforeKeysDiscarded: async () => undefined,
    machine: { digest: async () => undefined, name: () => "test" },
  })
  return { calls, handed: await credentialToHandOver(session, credentials) }
}

const tokens = () =>
  Response.json({
    accessToken: "renewed",
    accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
    refreshToken: "refresh-2",
  })

describe("the credential handed to the device service (#16675)", () => {
  test("#given an expired sign-in that names no account #then its token is refreshed first", async () => {
    const { calls, handed } = await handedOver(expired, tokens)
    expect(calls).toEqual(["/v1/session/refresh"])
    expect(handed).toMatchObject({ accessToken: "renewed", signingPrivateKey: expired.signingPrivateKey })
  })

  test("#given the service ended the session #then nothing is handed over", async () => {
    const { handed } = await handedOver(expired, () => refusal("invalid_grant", undefined, 401))
    expect(handed).toBeNull()
  })

  test("#given a refresh the service limits for now #then the stored sign-in is kept", async () => {
    const { handed } = await handedOver(expired, () => refusal("rate_limited", undefined, 429))
    expect(handed).toEqual(expired)
  })

  test("#given an expired sign-in that names its account #then no token is needed and none is refreshed", async () => {
    const named = { ...expired, accountId: "account-1" }
    const { calls, handed } = await handedOver(named, tokens)
    expect([calls, handed]).toEqual([[], named])
  })
})
