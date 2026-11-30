import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Credentials } from "@oh-my-opencode/omo-opencode/service-auth"
import { createOmoSdk } from ".."
import { PRINCIPAL_MATRIX } from "../contract/principal-matrix"
import type { EnrollPorts, EnrollTarget } from "../enroll"
import type { OmoSdk } from "../options"
import { testOmoSdk } from "../sdk-root.test-support"
import { GATE_EXCEPTIONS, GATED_LINES } from "./agent-gate"

// Security contract (the r3 LEAD's ruling on the principal table): under an agent-session marker in the process
// environment, a row that needs a person's intent is refused even to a script, before any member, port or request.

const MARKED = { PI_CODING_AGENT: "true" }
const SIGNED_IN: Credentials = {
  accessToken: "access-token-fixture",
  accessTokenExpiresAt: "2026-11-19T15:00:00.000Z",
  refreshToken: "refresh-token-fixture",
  device: { id: "d-1", name: "laptop" },
  signingPrivateKey: "signing-key-fixture",
  sealingPrivateKey: "sealing-key-fixture",
}
const homes: string[] = []
const servers: { stop: (force?: boolean) => void }[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const freshHome = () => {
  const home = mkdtempSync(join(tmpdir(), "omo-sdk-agent-gate-"))
  homes.push(home)
  return home
}

function countingOrigin() {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      seen.push(new URL(request.url).pathname)
      return Response.json({ user: { email: "a@example.test" }, account: { id: "acct" } })
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, seen }
}

function signedInRoot(origin: string, markerEnv: Readonly<Record<string, string>>, signIns: string[][] = []): OmoSdk {
  const home = freshHome()
  return testOmoSdk(
    {
      env: { HOME: home },
      cwd: home,
      home,
      agentDir: home,
      api: origin,
      ports: {
        desktopLaunch: () => false,
        credentialStore: { read: async () => SIGNED_IN },
        session: {
          accessToken: async () => "token",
          request: async (path, init) => (await fetch(`${origin}${path}`, init)).json(),
        },
        signInProcess: async ({ args }) => {
          signIns.push([...args])
          return { code: 1 }
        },
      },
    },
    { markerEnv },
  )
}

const AGENT_SESSION = "01a229e9-32f8-7629-b517-601149b3ab95"

/** A machine that plays the invite route's target side: keys, then a redeem that signs it in. */
function inviteBox() {
  const driven: string[] = []
  const ok = (lines: readonly string[], exitCode = 0) => ({ exitCode, stdout: lines.join("\n"), timedOut: false })
  const target: EnrollTarget = {
    name: "box.example.test",
    exec: async (command, options) => {
      driven.push(command)
      if (command.startsWith("uname -s")) return ok(["Linux", "x86_64", "omo:present", "Linger=yes"])
      if (command.includes("account sign-in --check"))
        return ok([JSON.stringify({ event: "ready", via: ["code", "invite"] })])
      if (command.includes("account show")) return ok([JSON.stringify({ signedIn: false })], 4)
      if (!command.includes("account sign-in --stdin")) return ok([])
      const asked = JSON.parse(options?.stdin ?? "{}") as Record<string, unknown>
      if (asked["step"] === "keys")
        return ok([
          JSON.stringify({
            event: "invite_keys",
            signingKey: "K".repeat(43),
            platform: "linux",
            name: asked["deviceName"],
          }),
        ])
      return ok([
        JSON.stringify({ event: "signed_in", device: { id: "dev-box", name: "agent-box" }, deviceService: "on" }),
      ])
    },
    spawn: async () => {
      driven.push("spawn")
      return {}
    },
  }
  return { target, driven }
}

/**
 * A root whose enroll reaches a fake account service, by default under the marker in agent session AGENT_SESSION. Every
 * account read and spend is recorded in `reached` (by name), each spend's body in `spent`.
 */
function enrollRoot(
  spent: unknown[],
  markerEnv: Readonly<Record<string, string>> = { ...MARKED, PI_SESSION_ID: AGENT_SESSION },
  reached: string[] = [],
): OmoSdk {
  const home = freshHome()
  const enroll: Partial<Omit<EnrollPorts, "origin">> = {
    liveDeviceIds: async () => {
      reached.push("liveDeviceIds")
      return ["dev-box"]
    },
    isDeviceRevoked: async () => {
      reached.push("isDeviceRevoked")
      return false
    },
    machines: async () => {
      reached.push("machines")
      return [{ id: "dev-box", state: "online" }]
    },
    mintInvite: async () => {
      throw new Error("a grant's enroll never mints a plain invite")
    },
    spendGrant: async (body) => {
      reached.push("spendGrant")
      spent.push(body)
      return { kind: "minted", invite: `dit1.YWNjLTE.${"g".repeat(43)}`, issuer: "https://api.example.test/v1" }
    },
    grantNamePrefix: async () => {
      reached.push("grantNamePrefix")
      return "agent-"
    },
    clock: { now: () => 0, sleep: async () => undefined },
  }
  return testOmoSdk(
    { env: { HOME: home }, cwd: home, home, ports: { desktopLaunch: () => false, enroll } },
    { markerEnv },
  )
}

const problemOf = (answer: { readonly kind: string; readonly error?: { readonly details?: unknown } }): unknown => {
  const details = answer.kind === "error" ? answer.error?.details : undefined
  return typeof details === "object" && details !== null ? Reflect.get(details, "problem") : undefined
}

const reasonOf = (answer: { readonly kind: string; readonly error?: { readonly details?: unknown } }): unknown => {
  const details = answer.kind === "error" ? answer.error?.details : undefined
  return typeof details === "object" && details !== null ? Reflect.get(details, "reason") : undefined
}

describe("the agent-session gate", () => {
  test("#given every 4.2-4.4 line that admits a script and refuses a session #then the gate covers it, unless the LEAD exempted it", () => {
    const covered = new Set(GATED_LINES.map(({ line }) => line))
    const missing = PRINCIPAL_MATRIX.filter(
      (line) =>
        ["4.2", "4.3", "4.4"].includes(line.section) &&
        line.cells.script.outcome === "allow" &&
        line.cells.session.outcome === "refuse" &&
        !covered.has(line) &&
        !GATE_EXCEPTIONS.includes(line.slug),
    )
    expect(missing.map((line) => line.slug)).toEqual([])
    expect(GATE_EXCEPTIONS).toEqual(["enroll-grant"])
  })

  test("#given an origin the caller chose #when account calls run under the marker #then each is refused and no request reaches that origin", async () => {
    const picked = countingOrigin()
    const root = signedInRoot(picked.url, MARKED)
    for (const answer of [
      await root.account.whoami(),
      await root.account.devices(),
      await root.devices.rename({ id: "d-1", name: "x" }),
    ])
      expect(reasonOf(answer)).toBe("agent_session")
    expect(picked.seen).toEqual([])
    await root.dispose()
  })

  test("#given an origin the caller chose #when whoami runs without the marker #then it reaches that origin as before", async () => {
    const picked = countingOrigin()
    const root = signedInRoot(picked.url, {})
    expect((await root.account.whoami()).kind).toBe("ok")
    expect(picked.seen).toEqual(["/v1/me"])
    await root.dispose()
  })

  test("#given an env naming another service origin than the process's #when whoami runs under the marker #then it is refused", async () => {
    const home = freshHome()
    const root = testOmoSdk(
      { env: { HOME: home, OMO_SERVICE_API_URL: "http://127.0.0.1:9" }, cwd: home, home },
      { markerEnv: MARKED },
    )
    expect(reasonOf(await root.account.whoami())).toBe("agent_session")
    await root.dispose()
  })

  test("#given a sign-in that replaces this machine's device #when it runs under the marker #then it is refused and no sign-in starts; a plain one still starts", async () => {
    const picked = countingOrigin()
    const signIns: string[][] = []
    const home = freshHome()
    const ports = {
      desktopLaunch: () => false,
      signInProcess: async ({ args }: { readonly args: readonly string[] }) => {
        signIns.push([...args])
        return { code: 1 }
      },
    }
    const root = testOmoSdk(
      { env: { HOME: home, OMO_BIN: "/usr/bin/true" }, cwd: home, home, ports },
      { markerEnv: MARKED },
    )
    const onUserCode = () => undefined
    expect(reasonOf(await root.account.signIn({ onUserCode, replace: true }))).toBe("agent_session")
    expect(signIns).toEqual([])
    expect(reasonOf(await root.account.signIn({ onUserCode }))).not.toBe("agent_session")
    expect(signIns).toHaveLength(1)
    expect(picked.seen).toEqual([])
    await root.dispose()
  })

  test("#given a thread create in a mode wider than ask #when it runs under the marker #then it is refused before any host; ask and no marker go on", async () => {
    const home = freshHome()
    const options = { env: { HOME: home, OMO_CODING_AGENT_DIR: home }, cwd: home, home, agentDir: home }
    const marked = testOmoSdk(options, { markerEnv: MARKED })
    expect(reasonOf(await marked.threads.create({ name: "wide", permission_preset: "full-access" } as never))).toBe(
      "agent_session",
    )
    expect(reasonOf(await marked.threads.create({ name: "narrow", permission_preset: "ask" } as never))).not.toBe(
      "agent_session",
    )
    const plain = testOmoSdk(options, { markerEnv: {} })
    expect(reasonOf(await plain.threads.create({ name: "wide", permission_preset: "full-access" } as never))).not.toBe(
      "agent_session",
    )
    await marked.dispose()
    await plain.dispose()
  })

  test("#given an extension registration #when it runs under the marker #then it is refused, while calling a registered extension's op is not gated", async () => {
    const home = freshHome()
    const options = { env: { HOME: home, OMO_CODING_AGENT_DIR: home }, cwd: home, home, agentDir: home }
    const marked = testOmoSdk(options, { markerEnv: MARKED })
    const registration = { name: "ext", migrations: [], moduleUrl: "file:///nonexistent.js", sessionCallable: [] }
    expect(reasonOf(await marked.threads.extensions.register(registration as never))).toBe("agent_session")
    expect(reasonOf(await marked.threads.extensions.call({ name: "ext", op: "op", args: {} }))).not.toBe(
      "agent_session",
    )
    const plain = testOmoSdk(options, { markerEnv: {} })
    expect(reasonOf(await plain.threads.extensions.register(registration as never))).not.toBe("agent_session")
    await marked.dispose()
    await plain.dispose()
  })

  test.each([
    ["by code", { onUserCode: (): void => undefined }],
    ["by invite without a grant", { via: "invite" }],
    ["by code with a grant", { onUserCode: (): void => undefined, grant: "grant-1", session: AGENT_SESSION }],
  ] as const)(
    "#given devices.enroll %s #when it runs under the marker #then it is refused and the target machine is never driven",
    async (_route, input) => {
      const { target, driven } = inviteBox()
      const spent: unknown[] = []
      const root = enrollRoot(spent)
      expect(reasonOf(await root.devices.enroll({ target, ...input }))).toBe("agent_session")
      expect(driven).toEqual([])
      expect(spent).toEqual([])
      await root.dispose()
    },
  )

  // The r3 LEAD's ruling: a person-minted, bounded enrollment grant is the authorization, so an enroll that spends one is
  // admitted in an agent session; the service holds the spend to the grant's bounds.
  test("#given devices.enroll via invite with a grant #when it runs under the marker #then it reaches the service, signed for the process's agent session", async () => {
    const { target, driven } = inviteBox()
    const spent: { readonly grant: string; readonly session: string }[] = []
    const root = enrollRoot(spent)
    const answer = await root.devices.enroll({ target, via: "invite", grant: "grant-1", deviceName: "agent-box" })
    expect(answer).toMatchObject({
      kind: "ok",
      value: { device: { id: "dev-box", grant: { id: "grant-1", session: AGENT_SESSION } } },
    })
    expect(spent.map(({ grant, session }) => ({ grant, session }))).toEqual([
      { grant: "grant-1", session: AGENT_SESSION },
    ])
    expect(driven.length).toBeGreaterThan(0)
    await root.dispose()
  })

  // The LEAD's condition A: under the marker the grant is spent for the process's own agent session (PI_SESSION_ID);
  // a caller cannot sign a spend, and so a later scoped revoke, for another session.
  test.each([
    ["names another session", { ...MARKED, PI_SESSION_ID: AGENT_SESSION }, "another-session-id", "session_not_caller"],
    ["runs in an agent session with no PI_SESSION_ID", MARKED, undefined, "missing_session"],
  ] as const)(
    "#given a grant under the marker #when the caller %s #then invalid_arguments, the target is never driven and nothing is requested",
    async (_case, markerEnv, session, problem) => {
      const { target, driven } = inviteBox()
      const spent: unknown[] = []
      const reached: string[] = []
      const root = enrollRoot(spent, markerEnv, reached)
      const answer = await root.devices.enroll({
        target,
        via: "invite",
        grant: "grant-1",
        deviceName: "agent-box",
        ...(session === undefined ? {} : { session }),
      })
      expect(answer).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
      expect(problemOf(answer)).toBe(problem)
      expect(driven).toEqual([])
      expect(reached).toEqual([])
      await root.dispose()
    },
  )

  test("#given a grant under the marker #when the caller's session equals PI_SESSION_ID #then the spend is signed for it", async () => {
    const { target } = inviteBox()
    const spent: { readonly session: string }[] = []
    const root = enrollRoot(spent)
    const answer = await root.devices.enroll({
      target,
      via: "invite",
      grant: "grant-1",
      session: AGENT_SESSION,
      deviceName: "agent-box",
    })
    expect(answer).toMatchObject({ kind: "ok", value: { device: { grant: { session: AGENT_SESSION } } } })
    expect(spent.map(({ session }) => session)).toEqual([AGENT_SESSION])
    await root.dispose()
  })

  test("#given a grant and no marker #when a person's or a script's root names a session #then the spend is signed for it as given", async () => {
    const { target } = inviteBox()
    const spent: { readonly session: string }[] = []
    const root = enrollRoot(spent, { PI_SESSION_ID: AGENT_SESSION })
    const answer = await root.devices.enroll({
      target,
      via: "invite",
      grant: "grant-1",
      session: "script-chosen-session",
      deviceName: "agent-box",
    })
    expect(answer).toMatchObject({ kind: "ok" })
    expect(spent.map(({ session }) => session)).toEqual(["script-chosen-session"])
    await root.dispose()
  })

  test("#given devices.revoke #when it runs under the marker #then it is refused before the credential store or the account is read", async () => {
    const picked = countingOrigin()
    const home = freshHome()
    let reads = 0
    const root = testOmoSdk(
      {
        env: { HOME: home },
        cwd: home,
        home,
        api: picked.url,
        ports: {
          desktopLaunch: () => false,
          credentialStore: {
            read: async () => {
              reads += 1
              return SIGNED_IN
            },
          },
        },
      },
      { markerEnv: MARKED },
    )
    expect(reasonOf(await root.devices.revoke({ device: "d-2", confirm_name: "desktop" }))).toBe("agent_session")
    expect({ reads, requests: picked.seen }).toEqual({ reads: 0, requests: [] })
    await root.dispose()
  })

  test("#given the public entry in a process with the marker #when the caller passes an env without it #then the process's marker still gates the call", async () => {
    const before = process.env["AI_AGENT"]
    process.env["AI_AGENT"] = "1"
    try {
      const home = freshHome()
      const root = createOmoSdk({ env: { HOME: home }, cwd: home, home, api: "http://127.0.0.1:9" })
      expect(reasonOf(await root.account.whoami())).toBe("agent_session")
      await root.dispose()
    } finally {
      if (before === undefined) delete process.env["AI_AGENT"]
      else process.env["AI_AGENT"] = before
    }
  })
})
