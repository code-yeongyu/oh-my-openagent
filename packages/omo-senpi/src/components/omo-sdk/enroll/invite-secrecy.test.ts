import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { testOmoSdk } from "../sdk-root.test-support"
import type { EnrollPorts, EnrollTarget, TargetExecOptions, TargetExecResult } from "."

// The mint side of #15631's secrecy condition, at the root's real boundary: the invite the mint port answers (a canary)
// reaches the target's redeem stdin and nothing else. Whatever the redeem does (enrolls, refuses, throws), the canary is
// in no answer, no step, nothing the logger port receives, nothing written to stderr or the console, and no thrown error.

const ORIGIN = "https://accounts.example.test"
const CANARY = `dit1.Y2FuYXJ5.${"Q".repeat(43)}`
const json = (value: unknown) => JSON.stringify(value)
const ok = (lines: readonly string[], exitCode = 0): TargetExecResult => ({
  exitCode,
  stdout: lines.join("\n"),
  timedOut: false,
})

type Redeem = "enrolls" | "refuses" | "throws"

function box(redeem: Redeem) {
  const stdins: string[] = []
  const execs: string[] = []
  const target: EnrollTarget = {
    name: "box.example.test",
    exec: async (command: string, options?: TargetExecOptions) => {
      execs.push(JSON.stringify({ command, stdin: options?.stdin ?? null }))
      if (command.startsWith("uname -s")) return ok(["Linux", "x86_64", "omo:present", "Linger=yes"])
      if (command.includes("account sign-in --check")) return ok([json({ event: "ready", via: ["code", "invite"] })])
      if (command.includes("account show")) return ok([json({ signedIn: false })], 4)
      if (!command.includes("account sign-in --stdin")) return ok([])
      const asked = JSON.parse(options?.stdin ?? "{}") as Record<string, unknown>
      if (asked["step"] === "keys")
        return ok([json({ event: "invite_keys", signingKey: "K".repeat(43), platform: "linux", name: "box" })])
      stdins.push(options?.stdin ?? "")
      // A target that fails while it holds the invite: its error carries the invite, as a careless one might.
      if (redeem === "throws") throw new Error(`redeem failed for ${CANARY}`)
      if (redeem === "refuses")
        return ok([json({ event: "refused", code: "invite_refused", details: { invite: CANARY } })], 1)
      return ok([json({ event: "signed_in", device: { id: "dev-box", name: "box" }, deviceService: "on" })])
    },
    spawn: async () => ({}),
  }
  return { target, stdins, execs }
}

const ports: Partial<Omit<EnrollPorts, "origin">> = {
  liveDeviceIds: async () => ["dev-box"],
  isDeviceRevoked: async () => false,
  machines: async () => [{ id: "dev-box", state: "online" }],
  mintInvite: async () => ({ kind: "minted", invite: CANARY, issuer: "https://api.example.test/v1" }),
  clock: { now: () => 0, sleep: async () => undefined },
}

const written: string[] = []
const spies = [
  spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    written.push(String(chunk))
    return true
  }),
  ...(["error", "warn", "log", "info", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args: unknown[]) => {
      written.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg))).join(" "))
    }),
  ),
]
afterEach(() => {
  written.length = 0
})
process.on("exit", () => {
  for (const spy of spies) spy.mockRestore()
})

const textOf = (value: unknown): string =>
  value instanceof Error
    ? `${value.name} ${value.message} ${value.stack ?? ""}`
    : (JSON.stringify(value) ?? String(value))

// The LEAD's condition B on agent-skills#309: the real spend port signs the grant's spend with this device's key. That
// signed body (its signature and jti above all) goes in the spend request and nowhere else: not the answer, a thrown
// error, the logger port, stderr or the console, even when the transport fails holding it. The grant id is an
// account-listed id, yet it never reaches the target either.
describe("the signed grant spend at the root's boundary", () => {
  const GRANT = "grant-secrecy-1"
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const token = `${segment({ alg: "EdDSA" })}.${segment({ iss: "https://api.example.test/v1", acc: "acc-1", dev: "dev-1" })}.sig`
  const signingPrivateKey = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64")

  test.each(["answers", "throws holding the body"] as const)(
    "#given a spend transport that %s #when a grant is spent #then the signed body is only in the spend request and the grant never reaches the target",
    async (transport) => {
      const { target, execs } = box("enrolls")
      const spent: Record<string, unknown>[] = []
      const reported: unknown[] = []
      const sdk = testOmoSdk({
        env: { OMO_SERVICE_API_URL: ORIGIN },
        ports: {
          desktopLaunch: () => false,
          // A whole stored credential, as the account calls read one (A1b); the spend uses only its device and key.
          credentialStore: {
            read: async () => ({
              accessToken: token,
              accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshToken: "fake-refresh-token",
              device: { id: "dev-1", name: "laptop" },
              signingPrivateKey,
              sealingPrivateKey: "fake-sealing-key",
            }),
          },
          session: {
            accessToken: async () => token,
            request: async (path, init) => {
              if (path !== "/v1/device-invites/grant") throw new Error(`unexpected ${path}`)
              spent.push(JSON.parse(String(init.body)) as Record<string, unknown>)
              if (transport !== "answers") throw new Error(`transport failed sending ${String(init.body)}`)
              return { invite: CANARY, expiresAt: "2099-01-01T00:05:00Z" }
            },
          },
          enroll: {
            liveDeviceIds: ports.liveDeviceIds,
            isDeviceRevoked: ports.isDeviceRevoked,
            machines: ports.machines,
            grantNamePrefix: async () => undefined,
            clock: { now: () => 0, sleep: async () => undefined },
          },
          onUnexpected: (error) => reported.push(error),
        },
      })
      let answer: unknown
      let thrown: unknown
      try {
        answer = await sdk.devices.enroll({
          target,
          via: "invite",
          grant: GRANT,
          session: "01a229e9-32f8-7629-b517-601149b3ab95",
          deviceName: "agent-box",
        })
      } catch (error) {
        thrown = error
      }
      const [body] = spent
      if (body === undefined) throw new Error("the spend never reached the service")
      const secrets = [String(body["signature"]), String(body["jti"])]
      const surfaces = JSON.stringify({
        answer: textOf(answer),
        thrown: textOf(thrown),
        reported: reported.map(textOf),
        written,
      })
      expect(secrets.filter((secret) => surfaces.includes(secret))).toEqual([])
      expect(execs.filter((call) => call.includes(GRANT))).toEqual([])
      expect(answer).toMatchObject(transport === "answers" ? { kind: "ok" } : { kind: "error" })
    },
  )
})

describe("the minted invite at the root's boundary", () => {
  test.each(["enrolls", "refuses", "throws"] as const)(
    "#given a redeem that %s #when enrolled via invite #then the canary is only on the redeem's stdin",
    async (redeem) => {
      const { target, stdins } = box(redeem)
      const reported: unknown[] = []
      const sdk = testOmoSdk({
        env: { OMO_SERVICE_API_URL: ORIGIN },
        ports: { desktopLaunch: () => false, enroll: ports, onUnexpected: (error) => reported.push(error) },
      })
      let answer: unknown
      let thrown: unknown
      try {
        answer = await sdk.devices.enroll({ target, via: "invite" })
      } catch (error) {
        thrown = error
      }
      expect(stdins.map((stdin) => JSON.parse(stdin))).toEqual([
        { via: "invite", invite: CANARY, issuer: "https://api.example.test/v1" },
      ])
      const surfaces = { answer: textOf(answer), thrown: textOf(thrown), reported: reported.map(textOf), written }
      expect(JSON.stringify(surfaces).includes(CANARY)).toBe(false)
      expect(answer).toMatchObject(redeem === "enrolls" ? { kind: "ok" } : { kind: "error" })
    },
  )
})
