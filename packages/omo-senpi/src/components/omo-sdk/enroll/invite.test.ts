import { describe, expect, test } from "bun:test"
import type { GrantSpendBody, InviteMintBody, MintAnswer, MintRefusalCode } from "@oh-my-opencode/account-core"
import { type EnrollCode, type EnrollPorts, type EnrollTarget, enrollDevice } from "."
import { createAccountAccess } from "../access"
import { revokeUnderGrant } from "./grant-revoke"
import { INSTALL_LINE } from "./remote"

// The invite route end to end over fakes: a target whose `omo account sign-in --stdin` is played by a fake account
// service, a mint port, and a virtual clock. The canary invite proves the secrecy contract of #14368.

const ORIGIN = "https://accounts.example.test"
const ISSUER = "https://auth.example.test"
const CANARY = `dit1.Y2FuYXJ5.${"C".repeat(43)}`
const SIGNING_KEY = "K".repeat(43)
const json = (value: unknown) => JSON.stringify(value)

type Redeem = { readonly kind: "enroll" } | { readonly kind: "refuse"; readonly event: Record<string, unknown> }
type Call = { readonly command: string; readonly options: Record<string, unknown> }

function world(options: {
  readonly via?: readonly string[] | null
  readonly redeem?: Redeem
  readonly mint?: MintAnswer
  readonly spend?: MintAnswer
  readonly prefix?: string
}) {
  const calls: Call[] = []
  const spawned: string[] = []
  const minted: InviteMintBody[] = []
  const spent: GrantSpendBody[] = []
  const prefixReads: string[] = []
  const service = { consumed: false, steps: [] as string[] }
  const ready = json(
    options.via === null ? { event: "ready" } : { event: "ready", via: options.via ?? ["code", "invite"] },
  )
  const answer = (stdout: readonly string[], exitCode = 0) => ({ exitCode, stdout: stdout.join("\n"), timedOut: false })
  const target: EnrollTarget = {
    name: "target.example.test",
    exec: async (command, execOptions = {}) => {
      calls.push({ command, options: { ...execOptions } })
      if (command.startsWith("uname -s")) return answer(["Linux", "x86_64", "omo:present", "Linger=yes"])
      if (command.includes("account sign-in --check")) return answer([ready])
      if (command === INSTALL_LINE) return answer([])
      if (command.includes("account show")) return answer([json({ signedIn: false })], 4)
      if (!command.includes("account sign-in --stdin")) throw new Error(`unscripted command ${command}`)
      const asked = JSON.parse(execOptions.stdin ?? "{}") as Record<string, unknown>
      if (asked["step"] === "keys") {
        service.steps.push("keys")
        const name = typeof asked["deviceName"] === "string" ? asked["deviceName"] : "box"
        return answer([json({ event: "invite_keys", signingKey: SIGNING_KEY, platform: "linux", name })])
      }
      service.steps.push("redeem")
      const redeem = options.redeem ?? { kind: "enroll" }
      if (redeem.kind === "refuse") return answer([json({ event: "refused", ...redeem.event })], 1)
      service.consumed = asked["invite"] === CANARY && asked["issuer"] === ISSUER
      return answer([json({ event: "signed_in", device: { id: "dev-new", name: "box" }, deviceService: "on" })])
    },
    spawn: async (command) => {
      spawned.push(command)
      return {}
    },
  }
  let now = 0
  const ports: EnrollPorts = {
    origin: ORIGIN,
    liveDeviceIds: async () => ["dev-a", "dev-new"],
    isDeviceRevoked: async () => false,
    machines: async () => [{ id: "dev-new", state: "online" }],
    mintInvite: async (body) => {
      minted.push(body)
      return options.mint ?? { kind: "minted", invite: CANARY, issuer: ISSUER }
    },
    spendGrant: async (body) => {
      spent.push(body)
      return options.spend ?? { kind: "minted", invite: CANARY, issuer: ISSUER }
    },
    grantNamePrefix: async (grant) => {
      prefixReads.push(grant)
      return options.prefix
    },
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    },
  }
  return { target, ports, calls, spawned, minted, spent, prefixReads, service }
}

const enroll = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) =>
  enrollDevice({ target: w.target, via: "invite", deviceName: "box", ...extra }, w.ports)

describe("enrollDevice via invite", () => {
  test("#given a signed-out target and no code callback #when enrolled #then keys, mint for that key, redeem, and every step ok", async () => {
    const w = world({})
    const outcome = await enroll(w)
    expect(outcome).toMatchObject({ kind: "enrolled", device: { id: "dev-new", name: "box", platform: "linux" } })
    expect(outcome.steps.map((step) => [step.step, step.outcome])).toEqual([
      ["request", "ok"],
      ["reach", "ok"],
      ["preflight", "ok"],
      ["install", "skipped"],
      ["account_state", "ok"],
      ["sign_in", "ok"],
      ["device_service", "ok"],
      ["read_back", "ok"],
    ])
    expect(w.service.steps).toEqual(["keys", "redeem"])
    expect(w.minted).toEqual([{ signingKey: SIGNING_KEY, platform: "linux", name: "box" }])
    expect(w.service.consumed).toBe(true)
    expect(w.spawned).toEqual([])
  })

  test("#given a canary invite #when enrolled and when refused #then it reaches only the redeem's stdin", async () => {
    const enrolled = world({})
    const refused = world({ redeem: { kind: "refuse", event: { code: "invite_refused" } } })
    const outcomes = [await enroll(enrolled), await enroll(refused)]
    for (const w of [enrolled, refused]) {
      const carrying = w.calls.filter((call) => json(call).includes(CANARY))
      expect(carrying.map((call) => JSON.parse(String(call.options["stdin"])))).toEqual([
        { via: "invite", invite: CANARY, issuer: ISSUER },
      ])
      expect(w.calls.some((call) => call.command.includes(CANARY))).toBe(false)
      expect(carrying.every((call) => Object.keys(call.options).toSorted().join() === "stdin,timeoutSeconds")).toBe(
        true,
      )
    }
    expect(outcomes.map((outcome) => json(outcome).includes(CANARY))).toEqual([false, false])
    expect(outcomes[1]).toMatchObject({ kind: "refused", step: "sign_in", code: "invite_refused" })
  })

  const mintCases: readonly (readonly [MintRefusalCode, EnrollCode, Record<string, unknown> | null])[] = [
    ["invites_unavailable", "invites_unavailable", null],
    ["invites_off", "invites_off", null],
    ["email_unverified", "email_unverified", null],
    ["rate_limited", "rate_limited", { retryAfterSeconds: 120 }],
    ["device_limit", "device_limit", { used: 3, limit: 3 }],
    ["key_known", "key_known", null],
    ["device_revoked", "signed_out", null],
    ["not_a_machine_device", "not_a_machine_device", null],
    ["access_not_open", "access_not_open", null],
    ["clock_skew", "clock_skew", null],
    ["signed_out", "signed_out", null],
    ["accounts_unreachable", "accounts_unreachable", null],
    ["invalid_response", "internal_error", null],
  ]
  test.each(mintCases)(
    "#given the mint answers %s #when enrolled #then %s at sign_in and nothing is redeemed",
    async (mintCode, code, details) => {
      const w = world({ mint: { kind: "refused", code: mintCode, ...(details === null ? {} : { details }) } })
      const outcome = await enroll(w)
      expect(outcome).toMatchObject({ kind: "refused", step: "sign_in", code })
      if (details !== null) expect(outcome).toMatchObject({ details })
      expect(w.service.steps).toEqual(["keys"])
    },
  )

  const redeemCases: readonly (readonly [string, EnrollCode, Record<string, unknown> | null])[] = [
    ["device_limit", "device_limit", { used: 3, limit: 3 }],
    ["machine_exists", "machine_exists", { deviceId: "dev-old" }],
    ["invite_refused", "invite_refused", null],
    ["clock_skew", "clock_skew", null],
    ["issuer_mismatch", "issuer_mismatch", null],
    ["invites_unavailable", "invites_unavailable", null],
    ["accounts_unreachable", "accounts_unreachable", null],
    ["already_signed_in", "signed_in_elsewhere", null],
    ["credential_store_locked", "credential_store_locked", null],
    ["invite_keys_missing", "internal_error", null],
  ]
  test.each(redeemCases)(
    "#given the redeem answers %s #when enrolled #then %s with its details and the invite unspent",
    async (targetCode, code, details) => {
      const w = world({
        redeem: { kind: "refuse", event: { code: targetCode, ...(details === null ? {} : { details }) } },
      })
      const outcome = await enroll(w)
      expect(outcome).toMatchObject({
        kind: "refused",
        step: "sign_in",
        code,
        ...(details === null ? {} : { details }),
      })
      expect(w.service.consumed).toBe(false)
    },
  )

  test("#given a target omo that answers ready without the invite route, before and after install #when enrolled #then target_omo_outdated", async () => {
    const w = world({ via: null })
    const outcome = await enroll(w)
    expect(outcome).toMatchObject({ kind: "refused", step: "install", code: "target_omo_outdated" })
    expect(w.calls.some((call) => call.command === INSTALL_LINE)).toBe(true)
    expect(w.minted).toEqual([])
  })

  test("#given an untyped caller passing an unknown route #when enrolled #then invalid_arguments before any target call", async () => {
    const w = world({})
    const outcome = await enroll(w, { via: "carrier-pigeon" })
    expect(outcome).toMatchObject({
      kind: "refused",
      step: "request",
      code: "invalid_arguments",
      details: { problem: "invalid_via" },
    })
    expect(w.calls).toEqual([])
  })
})

// The enrollment grant (agent-skills#309): with a person's grant the invite is spent from it, signed for the spending
// agent session, and the device records both so a revoke under the grant can name them. The grant id is an id the account
// lists, yet it still never reaches the target.
const GRANT = "grant-1"
const SESSION = "01a229e9-32f8-7629-b517-601149b3ab95"
const withGrant = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) =>
  enrollDevice({ target: w.target, via: "invite", grant: GRANT, session: SESSION, ...extra }, w.ports)

describe("enrollDevice spending an enrollment grant", () => {
  test("#given a grant, its session and a provider #when enrolled #then only the spend mints, the device records the grant and the target never sees its id", async () => {
    const w = world({})
    const outcome = await withGrant(w, { deviceName: "agent-box", provider: "instabox" })
    expect(outcome).toMatchObject({
      kind: "enrolled",
      device: { id: "dev-new", grant: { id: GRANT, session: SESSION } },
    })
    expect(w.spent).toEqual([
      {
        signingKey: SIGNING_KEY,
        platform: "linux",
        name: "agent-box",
        grant: GRANT,
        session: SESSION,
        provider: "instabox",
      },
    ])
    expect(w.minted).toEqual([])
    expect(w.prefixReads).toEqual([])
    expect(outcome.steps.find((step) => step.step === "sign_in")).toEqual({
      step: "sign_in",
      outcome: "ok",
      note: "grant",
    })
    expect(w.service.consumed).toBe(true)
    expect(w.calls.some((call) => json(call).includes(GRANT))).toBe(false)
  })

  test("#given no deviceName #when enrolled under a grant the account lists with a prefix #then the target's name under that prefix names the device; an unlisted grant names none", async () => {
    const prefixed = world({ prefix: "agent-" })
    await withGrant(prefixed)
    expect(prefixed.prefixReads).toEqual([GRANT])
    expect(prefixed.spent.map((body) => body.name)).toEqual(["agent-target.example.test"])
    const unlisted = world({})
    await withGrant(unlisted)
    expect(unlisted.spent.map((body) => body.name)).toEqual(["box"])
  })

  const grantCases: readonly (readonly [MintRefusalCode, EnrollCode, Record<string, unknown> | null])[] = [
    ["grant_unknown", "grant_unknown", null],
    ["grant_revoked", "grant_revoked", null],
    ["grant_expired", "grant_expired", null],
    ["grant_exhausted", "grant_exhausted", { used: 2, limit: 2 }],
    ["grant_name_prefix", "grant_name_prefix", { namePrefix: "agent-" }],
    ["grant_provider", "grant_provider", null],
    ["device_limit", "device_limit", { used: 3, limit: 3 }],
  ]
  test.each(grantCases)(
    "#given the spend answers %s #when enrolled #then %s at sign_in and nothing is redeemed",
    async (spendCode, code, details) => {
      const w = world({ spend: { kind: "refused", code: spendCode, ...(details === null ? {} : { details }) } })
      const outcome = await withGrant(w, { deviceName: "agent-box" })
      expect(outcome).toMatchObject({
        kind: "refused",
        step: "sign_in",
        code,
        ...(details === null ? {} : { details }),
      })
      expect(w.service.steps).toEqual(["keys"])
    },
  )

  test.each([
    ["a grant without a session", { via: "invite", grant: GRANT }, "missing_session"],
    ["a session without a grant", { via: "invite", session: SESSION }, "missing_grant"],
    [
      "a grant on the code route",
      { via: "code", grant: GRANT, session: SESSION, onUserCode: () => undefined },
      "grant_needs_invite",
    ],
  ] as const)(
    "#given %s #when enrolled #then invalid_arguments before any target call",
    async (_case, extra, problem) => {
      const w = world({})
      const outcome = await enrollDevice({ target: w.target, ...extra } as never, w.ports)
      expect(outcome).toMatchObject({
        kind: "refused",
        step: "request",
        code: "invalid_arguments",
        details: { problem },
      })
      expect(w.calls).toEqual([])
    },
  )

  test("#given a device enrolled under a grant #when revokeUnderGrant revokes it #then the scoped route carries the session the spend signed", async () => {
    const w = world({})
    const outcome = await withGrant(w, { deviceName: "agent-box" })
    if (outcome.kind !== "enrolled" || outcome.device.grant === undefined)
      throw new Error("not enrolled under the grant")
    const requests: { path: string; body: unknown }[] = []
    const access = createAccountAccess({
      env: {},
      cwd: "/",
      ports: {
        desktopLaunch: () => false,
        credentialStore: {
          // A whole stored credential, as the account calls read one (A1b); this call uses only its device.
          read: async () => ({
            accessToken: "token",
            accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
            refreshToken: "fake-refresh-token",
            device: { id: "dev-a", name: "laptop" },
            signingPrivateKey: "unused",
            sealingPrivateKey: "unused",
          }),
        },
        session: {
          accessToken: async () => "token",
          request: async (path, init) => {
            requests.push({ path, body: JSON.parse(String(init.body)) })
            return undefined
          },
        },
      },
    })
    const answer = await revokeUnderGrant(access)({ id: outcome.device.id, grant: outcome.device.grant })
    expect(answer).toEqual({ kind: "ok", value: { kind: "revoked" } })
    expect(requests).toEqual([
      { path: `/v1/account/enrollment-grants/${GRANT}/devices/dev-new/revoke`, body: { session: w.spent[0]?.session } },
    ])
    expect(w.spent[0]?.session).toBe(SESSION)
  })
})
