import { describe, expect, test } from "bun:test"
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import type { AccountAccess } from "../access"
import { defaultEnrollPorts, sightingsOf } from "./default-ports"
import { sshTarget } from "./ssh-target"

const status = (state: string) =>
  ({ state, since_ms: 0, device: null, origin_configured: true, enabled: true }) as never

describe("sightingsOf", () => {
  test.each([
    ["plan_required", "plan_required"],
    ["signed_out", "signed_out"],
    ["disabled", "disabled"],
  ])(
    "#given the caller's device service reports %s #when read #then that state stops read_back, whatever its rows",
    (state, stopped) => {
      expect(sightingsOf(status(state), [{ id: "a", online: false }])).toEqual({ stopped })
    },
  )

  test("#given a service that is still connecting #when read #then its rows, so the wait goes on", () => {
    expect(sightingsOf(status("connecting"), [{ id: "a", online: false }])).toEqual([{ id: "a", state: "offline" }])
  })

  test("#given the caller's device service is not running #when read #then unavailable, so read_back refuses at once", () => {
    expect(sightingsOf("not_running", "not_running")).toBe("unavailable")
  })

  test("#given the caller's device service did not answer in time #when read #then no sighting yet, so the wait goes on", () => {
    expect(sightingsOf("no_answer", "no_answer")).toEqual([])
  })

  test("#given the service's rows #when read #then each row's online state", () => {
    expect(
      sightingsOf(status("connected"), [
        { id: "a", online: true },
        { id: "b", online: false },
      ]),
    ).toEqual([
      { id: "a", state: "online" },
      { id: "b", state: "offline" },
    ])
  })
})

// The LEAD's condition B (agent-skills#309): a grant's spend is signed with THIS device's registered key, lent by
// AccountAccess's withSigningKey and nowhere else, over the spend transcript for the acc and dev its own access token names.
describe("defaultEnrollPorts spendGrant", () => {
  const keyPair = () => generateKeyPairSync("ed25519")
  const der = (pair: ReturnType<typeof keyPair>) =>
    pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const token = `${segment({ alg: "EdDSA" })}.${segment({ iss: "https://auth.example.test", acc: "acc-1", dev: "dev-1" })}.sig`
  const body = {
    signingKey: "K".repeat(43),
    platform: "linux",
    name: "agent-box",
    grant: "grant-1",
    session: "01a229e9-32f8-7629-b517-601149b3ab95",
  } as const

  test("#given this device's registered key lent by withSigningKey #when a grant is spent #then the body is signed with that key alone, for this device's acc and dev", async () => {
    const registered = keyPair()
    const other = keyPair()
    let lent = 0
    const sent: Record<string, unknown>[] = []
    const access: AccountAccess = {
      origin: "https://api.example.test",
      blockedReason: () => undefined,
      signal: new AbortController().signal,
      close: () => undefined,
      // A1b's account accessors: spending a grant reads none of them, so each throws if it is ever reached.
      store: () => {
        throw new Error("the grant spend read the credential store")
      },
      session: () => {
        throw new Error("the grant spend opened the CLI session")
      },
      account: () => {
        throw new Error("the grant spend opened the account session")
      },
      adopt: () => {
        throw new Error("the grant spend opened account.adopt's session")
      },
      cliAccount: false,
      signedIn: async (read) => ({
        kind: "ok",
        value: await read({
          device: { id: "dev-1", name: "laptop" },
          session: {
            accessToken: async () => token,
            request: async (_path, init) => {
              sent.push(JSON.parse(String(init.body)) as Record<string, unknown>)
              return { invite: `dit1.YWNjLTE.${"i".repeat(43)}`, expiresAt: "2099-01-01T00:05:00Z" }
            },
          },
          withSigningKey: (use) => {
            lent += 1
            return use(der(registered))
          },
          refusalOf: () => undefined,
        }),
      }),
    }
    const ports = defaultEnrollPorts({ access, env: {}, home: tmpdir() })
    expect(await ports.spendGrant(body)).toMatchObject({ kind: "minted" })
    expect(lent).toBe(1)
    const [request] = sent
    if (request === undefined) throw new Error("no spend reached the service")
    const { iat, jti, signature, ...rest } = request
    expect(rest).toEqual(body)
    const digest = createHash("sha256")
      .update([body.signingKey, body.platform, body.name, body.grant, body.session, ""].join("\n"))
      .digest("hex")
    const transcript = [
      "omo-enrollment-grant-spend/v1",
      "https://auth.example.test",
      "acc-1",
      "dev-1",
      String(iat),
      String(jti),
      digest,
    ]
    const verifiesWith = (pair: ReturnType<typeof keyPair>) =>
      verify(
        null,
        Buffer.from(transcript.join("\n")),
        createPublicKey(pair.privateKey),
        Buffer.from(String(signature), "base64url"),
      )
    expect(verifiesWith(registered)).toBe(true)
    expect(verifiesWith(other)).toBe(false)
  })
})

describe("sshTarget", () => {
  const knownDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("omo-enroll-known-"))

  test("#given a host or user starting with - #when the target is made #then it throws before any ssh runs", () => {
    expect(() => sshTarget({ host: "-oProxyCommand=x" })).toThrow("invalid_host")
    expect(() => sshTarget({ host: "target.example.test", user: "-x" })).toThrow("invalid_user")
  })

  test("#given a host key and a port nothing listens on #when exec runs #then unreachable and no known-hosts dir is left", async () => {
    const before = knownDirs()
    const target = sshTarget({ host: "127.0.0.1", port: 1, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIfixture" })
    await expect(target.exec("true")).rejects.toMatchObject({ kind: "unreachable" })
    expect(knownDirs().filter((name) => !before.includes(name))).toEqual([])
  })
})
