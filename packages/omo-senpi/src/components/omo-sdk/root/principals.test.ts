import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OmoPrincipal } from "../contract"
import { testOmoSdk } from "../sdk-root.test-support"
import { isPrincipal } from "../contract/validate"
import { rootPrincipal } from "../root-principal"
import { assembleThreadFacade } from "../thread-assembly"

// A Windows process has no uid: its account is the token's user SID (security design section 3, Windows derivation).
describe("a root for a Windows account", () => {
  const sid = "S-1-5-21-1004336348-1177238915-682003330-1001"
  test("#given a script principal named by its account SID #when either root is built #then it is that principal", async () => {
    expect(rootPrincipal({ principal: { kind: "script", sid } })).toEqual({ kind: "script", sid })
    const root = testOmoSdk({ env: {}, cwd: tmpdir(), principal: { kind: "script", sid } } as never)
    await root.dispose()
    expect(() => assembleThreadFacade({ env: {}, cwd: tmpdir(), uid: sid } as never)).not.toThrow()
  })
  test("#given a facade uid that is a SID #when the root takes the default principal #then the principal carries the SID, never a uid", () => {
    expect(rootPrincipal({ uid: sid })).toEqual({ kind: "script", sid })
  })
})

// The connector's create is still held for X1b. T2 serves the session read: its waiting form uses the existing
// session-only pending cell and never grants the dialog authority of attach.
describe("thread cells by principal", () => {
  test("a connector create remains pending", async () => {
    const root = testOmoSdk({ env: {}, cwd: tmpdir(), principal: { kind: "connector", binding: "binding-1" } })
    try {
      expect(await root.threads.create({ name: "lane" })).toMatchObject({
        kind: "error",
        error: { code: "not_implemented" },
      })
    } finally {
      await root.dispose()
    }
  })
  test("a session may wait for a read but cannot attach; other principals gain no waiting read", async () => {
    const principals: readonly OmoPrincipal[] = [
      { kind: "session", session_id: "s1" },
      { kind: "script", uid: 1 },
      { kind: "person", uid: 1 },
      { kind: "connector", binding: "b1" },
      { kind: "service" },
    ]
    for (const principal of principals) {
      const agentDir = mkdtempSync(join(tmpdir(), "pending-read-"))
      const { root } = assembleThreadFacade({ env: { HOME: agentDir }, cwd: agentDir, agentDir, principal })
      try {
        const answer = await root.threads.readAfterWait({ thread: "self", wait_ms: 0 }, { signal: AbortSignal.abort() })
        expect(answer).toMatchObject({
          kind: "error",
          error: { code: principal.kind === "session" ? "cancelled" : "sender_not_allowed" },
        })
        if (principal.kind === "session")
          expect(await root.threads.attach({ thread: "self" })).toMatchObject({
            kind: "error",
            error: { code: "sender_not_allowed" },
          })
      } finally {
        await root.dispose()
        rmSync(agentDir, { recursive: true, force: true })
      }
    }
  })

  test("#given a script root over an empty agent dir #when it lists threads #then the thread core answers", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "principals-script-"))
    const root = testOmoSdk({ env: { OMO_CODING_AGENT_DIR: agentDir }, cwd: tmpdir(), agentDir } as never)
    const listed = await root.threads.list({})
    expect(listed.kind === "error" ? listed.error.code : listed.kind).not.toBe("not_implemented")
    await root.dispose()
    rmSync(agentDir, { recursive: true, force: true })
  })
})

// Review of #14983 at 699c480398 (MEDIUM 1, security): a root is built for exactly one of the five principals of the
// security design's section 3. Any other value is refused when the root is built, on both entries, never served.
describe("a root built for a value that is not one of the five principals", () => {
  const invalid: readonly unknown[] = [
    { kind: "__proto__" },
    { kind: "constructor" },
    { kind: "person", uid: -5 },
    { kind: "service", extra: true },
  ]
  // The construction check runs without the schema validator (size ruling); it must accept exactly what the schema does.
  test("#given each principal and each near miss #when a root is built #then it accepts exactly what the Principal schema accepts", () => {
    const candidates: readonly unknown[] = [
      ...invalid,
      { kind: "person", uid: 0 },
      { kind: "script", uid: 501 },
      { kind: "connector", binding: "b-1" },
      { kind: "session", session_id: "s-1" },
      { kind: "service" },
      { kind: "script", uid: 1.5 },
      { kind: "connector", binding: "" },
      { kind: "session" },
      { kind: "person", uid: 1, session_id: "s" },
      { kind: "script", sid: "S-1-5-21-1-2-3-1001" },
      { kind: "person", sid: "S-1-5-18" },
      { kind: "script", sid: "alice" },
      { kind: "script", sid: "" },
      { kind: "script", sid: 1001 },
      { kind: "script", uid: 0, sid: "S-1-5-18" },
      { kind: "connector", sid: "S-1-5-18" },
      ["kind"],
      null,
    ]
    const accepts = (principal: unknown) => {
      try {
        assembleThreadFacade({ env: {}, cwd: tmpdir(), principal } as never)
        return true
      } catch {
        return false
      }
    }
    expect(candidates.filter((principal) => accepts(principal) !== isPrincipal(principal))).toEqual([])
  })
  for (const principal of invalid)
    test(`#given ${JSON.stringify(principal)} #when either root is built #then it throws a TypeError`, () => {
      expect(() => testOmoSdk({ env: {}, cwd: tmpdir(), principal } as never)).toThrow(TypeError)
      expect(() => assembleThreadFacade({ env: {}, cwd: tmpdir(), principal } as never)).toThrow(TypeError)
    })
})

// Review of #14983 at 699c480398 (LOW 1): the account service origin is the caller's to change only for a person or a
// script (security design 4.2). A session root that names one through `accounts` is refused, as it is through `api`. The
// environment the root is built with is the configured origin, which a session's call uses, so it is not refused.
describe("a session root that names an account service origin", () => {
  const session = { kind: "session", session_id: "session-1" } as const
  const whoami = async (options: Record<string, unknown>) => {
    const root = testOmoSdk({
      cwd: tmpdir(),
      principal: session,
      ports: {
        session: {
          accessToken: async () => null,
          request: async () => {
            throw new Error("no network in this test")
          },
        },
      },
      ...options,
    } as never)
    const answer = (await root.account.whoami({})) as { kind: string; error?: { code?: string; message?: string } }
    await root.dispose()
    return answer
  }
  const originRefused = (answer: { error?: { code?: string; message?: string } }) =>
    answer.error?.code === "sender_not_allowed" && (answer.error.message ?? "").includes("security design 4.2")
  for (const [label, options] of [
    ["the api option", { env: {}, api: "https://api.example.test" }],
    ["the accounts option", { env: {}, accounts: "https://accounts.example.test" }],
  ] as const)
    test(`#given ${label} #when it asks account.whoami #then the origin refusal answers`, async () => {
      expect(originRefused(await whoami(options))).toBe(true)
    })
  test("#given the configured origin in the environment the root is built with #when it asks account.whoami #then the origin refusal does not answer", async () => {
    expect(originRefused(await whoami({ env: { OMO_SERVICE_API_URL: "https://api.example.test" } }))).toBe(false)
  })
})
