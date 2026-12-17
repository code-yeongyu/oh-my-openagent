import { expect, test } from "bun:test"
import { loginDevice } from "./device-flow"
import { createSession } from "./session"
import { clock, fakeApi, grant, memorySecrets, minted, temporaryHome } from "./test-support"

// Security contract: the starter (another signed-in device's access token) is sent on the device-code mint only.

const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
const STARTER = `${segment({ alg: "none" })}.${segment({ scope: "access" })}.${segment("fake-signature")}`

async function signInSeeing(starter: string | undefined) {
  const seen: { readonly path: string; readonly authorization: string | null }[] = []
  const api = fakeApi(async (request) => {
    seen.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization") })
    return request.url.endsWith("/code") ? Response.json(minted) : Response.json(grant)
  })
  const secrets = memorySecrets()
  await loginDevice(
    createSession({ beforeKeysDiscarded: async () => undefined, api, store: secrets.store(api), home: await temporaryHome() }),
    {
      name: "Test CLI",
      platform: "linux",
      ...clock(),
      show: () => undefined,
      chooseDevice: async () => null,
      ...(starter === undefined ? {} : { starter }),
    },
  )
  return seen
}

test("a starter is sent as the bearer of the device-code mint and of nothing else", async () => {
  const seen = await signInSeeing(STARTER)
  const mints = seen.filter(({ path }) => path.endsWith("/device/code"))
  expect(mints).toEqual([{ path: mints[0]?.path ?? "", authorization: `Bearer ${STARTER}` }])
  const others = seen.filter(({ path }) => !path.endsWith("/device/code"))
  expect(others.length).toBeGreaterThan(0)
  expect(others.every(({ authorization }) => authorization === null || !authorization.includes(STARTER))).toBe(true)
})

test("without a starter the device-code mint carries no bearer, as before", async () => {
  const seen = await signInSeeing(undefined)
  const mint = seen.find(({ path }) => path.endsWith("/device/code"))
  expect(mint?.authorization).toBeNull()
})
