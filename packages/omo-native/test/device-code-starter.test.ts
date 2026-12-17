import { afterEach, expect, test } from "bun:test"
import { clock, fakeApi, grant, memorySecrets, minted, temporaryHome } from "../../account-core/src/test-support"
import { ACCOUNT_EXIT, runAccountVerb } from "../account-cli"
import { DEVICE_CODE_STARTER_ENV } from "../device-code-starter"

// Security contract: `omo account sign-in` takes the starter from its environment, deletes it there before the sign-in
// runs (no child inherits it) and sends it only as the device-code mint's bearer.

const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
const STARTER = `${segment({ alg: "none" })}.${segment({ scope: "access" })}.${segment("fake-signature")}`

afterEach(() => {
  delete process.env[DEVICE_CODE_STARTER_ENV]
})

async function signInWithEnv(value: string) {
  const bearers = new Map<string, string | null>()
  const api = fakeApi(async (request) => {
    const path = new URL(request.url).pathname
    bearers.set(path, request.headers.get("authorization"))
    if (path === "/v1/health") return Response.json({ ok: true })
    return path === "/v1/device/code" ? Response.json(minted) : Response.json(grant)
  })
  const secrets = memorySecrets()
  const out: string[] = []
  process.env[DEVICE_CODE_STARTER_ENV] = value
  const code = await runAccountVerb(
    {
      api,
      store: secrets.store(api),
      home: await temporaryHome(),
      pinDir: () => "/nonexistent",
      readStdin: async () => "",
      output: (line) => out.push(line),
      error: () => undefined,
      setUpDeviceService: async () => "not_on",
      sleep: clock().sleep,
    },
    ["sign-in"],
  )
  return { code, bearers, envAfter: process.env[DEVICE_CODE_STARTER_ENV], out }
}

test("the starter in the environment is removed and sent only as the device-code mint's bearer", async () => {
  const run = await signInWithEnv(STARTER)
  expect(run.code).toBe(ACCOUNT_EXIT.ok)
  expect(run.envAfter).toBeUndefined()
  expect(run.bearers.get("/v1/device/code")).toBe(`Bearer ${STARTER}`)
  for (const [path, bearer] of run.bearers)
    if (path !== "/v1/device/code") expect(bearer === null || !bearer.includes(STARTER)).toBe(true)
  expect(run.out.join("\n")).not.toContain(STARTER)
})

test("a value that is not a token is removed and the code is minted without a bearer", async () => {
  const run = await signInWithEnv("not a token\nX-Injected: 1")
  expect(run.code).toBe(ACCOUNT_EXIT.ok)
  expect(run.envAfter).toBeUndefined()
  expect(run.bearers.get("/v1/device/code")).toBeNull()
})
