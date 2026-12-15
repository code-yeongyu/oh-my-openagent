import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import type { OwnerOnlyEntry } from "@oh-my-opencode/device-service-core/owner-only"
import { OWNER_ONLY_MARKER, OWNER_ONLY_MARKER_MAX_AGE_MS } from "./custody-owner-only"
import { dirname, join } from "node:path"

import { KeychainLockedError } from "../keystore"
import { temporaryHome } from "../test-support"
import { type CustodyRecord, audited, custodyLog, custodyLogPath } from "./custody-log"
import { ok, refusedWith } from "./outcome"
import { currentUserSid } from "../../../device-service-core/src/local-api/dacl"
import { verifyExactDacl } from "../../../device-service-core/src/release/windows-dacl"

// The owner-only guarantee on this platform (#15784): an exact protected DACL for this user on Windows, where mode bits
// restrict nothing, and mode 0600 elsewhere.
const ownerOnly = async (path: string): Promise<boolean> =>
  process.platform === "win32"
    ? verifyExactDacl(path, await currentUserSid(), "file")
    : (statSync(path).mode & 0o777) === 0o600

// Security design 8.2 with the security owner's rulings on review 6065026586 (slice A1b): a fixed field set per phase,
// never a caller's argument; each operation closes its own record; an operation whose starter is gone is closed as
// interrupted by the recovery step, under the operation's own principal; a refusal at the boundary is one record.

const principal = { kind: "person", id: "501" } as const
const STARTED = [
  "at",
  "capability",
  "destination",
  "id",
  "operation_id",
  "phase",
  "pid",
  "principal",
  "starter_scope",
  "starter_start",
]
const TERMINAL = ["at", "capability", "destination", "id", "operation_id", "outcome", "phase", "principal"]
const records = (home: string): CustodyRecord[] =>
  readFileSync(custodyLogPath(home), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CustodyRecord)
const keysOf = (record: CustodyRecord | undefined) => Object.keys(record ?? {}).toSorted()
const withCode = (keys: readonly string[]) => [...keys, "code"].toSorted()

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"])
  await child.exited
  return child.pid
}

const umask = process.umask()
afterEach(() => {
  process.umask(umask)
})

describe("the custody log", () => {
  test("#given a forget that succeeds #then a started record precedes the store change, a terminal ok joins it, each with its fixed fields", async () => {
    process.umask(0o022)
    const home = await temporaryHome()
    let seenAtRun: CustodyRecord[] = []
    const answer = await audited(custodyLog({ home, principal }), "account.forget", async () => {
      seenAtRun = records(home)
      return ok({ forgotten: true })
    })
    expect(answer).toEqual({ kind: "ok", value: { forgotten: true } })
    expect(seenAtRun.map((record) => record.phase)).toEqual(["started"])
    const [started, terminal] = records(home)
    expect(started).toMatchObject({ phase: "started", capability: "account.forget", principal, pid: process.pid })
    expect(terminal).toMatchObject({ phase: "terminal", outcome: "ok", operation_id: started?.operation_id })
    expect([keysOf(started), keysOf(terminal)]).toEqual([STARTED, TERMINAL])
    expect(await ownerOnly(custodyLogPath(home))).toBe(true)
  })

  test("#given a refusal, a cancellation and two failures #then each terminal record carries a code from a closed set and a failure is rethrown", async () => {
    const home = await temporaryHome()
    const log = custodyLog({ home, principal })
    await audited(log, "account.forget", async () => refusedWith({ code: "other_device" }))
    await audited(log, "account.signIn", async () => refusedWith({ code: "cancelled" }))
    await expect(
      audited(log, "account.signOut", async () => {
        throw new TypeError("custody-canary-error-name")
      }),
    ).rejects.toThrow()
    await expect(
      audited(log, "account.store.enable", async () => {
        throw new KeychainLockedError("locked")
      }),
    ).rejects.toThrow()
    const terminals = records(home).filter((record) => record.phase === "terminal")
    expect(terminals.map(({ capability, outcome, code }) => ({ capability, outcome, code }))).toEqual([
      { capability: "account.forget", outcome: "refused", code: "other_device" },
      { capability: "account.signIn", outcome: "cancelled", code: "cancelled" },
      { capability: "account.signOut", outcome: "failed", code: "internal_error" },
      { capability: "account.store.enable", outcome: "failed", code: "credential_store_locked" },
    ])
    for (const record of terminals) expect(keysOf(record)).toEqual(withCode(TERMINAL))
  })

  test("#given a value the call classes as partial #then the terminal record says partial with its code", async () => {
    const home = await temporaryHome()
    await audited(
      custodyLog({ home, principal }),
      "account.signOut",
      async () => ok({ signedOut: true, revoked: false }),
      (value) => (value.revoked ? { outcome: "ok" } : { outcome: "partial", code: "revoke_unconfirmed" }),
    )
    expect(records(home).at(-1)).toMatchObject({ outcome: "partial", code: "revoke_unconfirmed" })
  })

  test("#given a log that cannot be written #when a sign-out runs #then it runs as before and says the audit was unavailable", async () => {
    const home = await temporaryHome()
    mkdirSync(dirname(dirname(custodyLogPath(home))), { recursive: true })
    writeFileSync(dirname(custodyLogPath(home)), "a file where the log directory should be")
    let ran = false
    const answer = await audited(custodyLog({ home, principal }), "account.signOut", async () => {
      ran = true
      return ok({ signedOut: true, revoked: true })
    })
    expect(ran).toBe(true)
    expect(answer).toEqual({ kind: "ok", value: { signedOut: true, revoked: true, auditUnavailable: true } })
  })

  test("#given an operation still running in another log on the same home #when a second call runs #then the first is left open and closes itself", async () => {
    const home = await temporaryHome()
    const first = await custodyLog({ home, principal }).begin("account.forget")
    const other = { kind: "script", id: "777" } as const
    await audited(custodyLog({ home, principal: other }), "account.signOut", async () =>
      ok({ signedOut: true, revoked: true }),
    )
    await first.end("ok")
    const mine = records(home).filter((record) => record.capability === "account.forget")
    expect(mine.map(({ phase, outcome, principal: who }) => ({ phase, outcome, who }))).toEqual([
      { phase: "started", outcome: undefined, who: principal },
      { phase: "terminal", outcome: "ok", who: principal },
    ])
  })

  test("#given an operation whose starter has ended #when the log opens #then recovery closes it as interrupted under its own principal", async () => {
    const home = await temporaryHome()
    const starter = { kind: "session", id: "01-session" } as const
    const pid = await deadPid()
    mkdirSync(dirname(custodyLogPath(home)), { recursive: true })
    const at = new Date().toISOString()
    const started = { id: "r1", at, operation_id: "op-1", principal: starter, capability: "account.forget" }
    writeFileSync(
      custodyLogPath(home),
      `${JSON.stringify({ ...started, destination: "store", phase: "started", pid })}\n`,
      { mode: 0o600 },
    )
    await custodyLog({ home, principal }).refused("account.signOut", "sender_not_allowed")
    const closing = records(home).find((record) => record.operation_id === "op-1" && record.phase === "terminal")
    expect(closing).toMatchObject({
      principal: starter,
      capability: "account.forget",
      outcome: "interrupted",
      code: "starter_ended",
    })
    expect(keysOf(closing)).toEqual(withCode(TERMINAL))
  })

  test("#given a refusal at the boundary #then one terminal refused record, the fixed fields and the code only", async () => {
    const home = await temporaryHome()
    expect(await custodyLog({ home, principal }).refused("account.forget", "sender_not_allowed")).toBe(true)
    const [record, ...rest] = records(home)
    expect(rest).toEqual([])
    expect(record).toMatchObject({ phase: "terminal", outcome: "refused", code: "sender_not_allowed", principal })
    expect(keysOf(record)).toEqual(withCode(TERMINAL))
  })

  test("#given records older than 90 days #when the next call begins #then they are pruned", async () => {
    const home = await temporaryHome()
    let now = Date.parse("2026-01-01T00:00:00Z")
    const log = custodyLog({ home, principal, now: () => now })
    await audited(log, "account.signOut", async () => ok({ signedOut: true, revoked: true }))
    now += 91 * 24 * 60 * 60 * 1000
    await audited(log, "account.signOut", async () => ok({ signedOut: true, revoked: true }))
    expect(records(home).map((record) => record.at)).toEqual([new Date(now).toISOString(), new Date(now).toISOString()])
  })

  test("#given a call whose value carries text #then no record holds it", async () => {
    const home = await temporaryHome()
    await audited(custodyLog({ home, principal }), "account.forget", async () =>
      ok({ forgotten: true, secret: "custody-canary-value" }),
    )
    expect(readFileSync(custodyLogPath(home), "utf8")).not.toContain("custody-canary-value")
  })
})

// #15784: the verified owner-only pass (one PowerShell process on Windows) runs once per account home, not per process.
// Each custodyLog here is a separate process's view: what carries over between them is the marker on disk.
describe("the custody log's owner-only pass", () => {
  const ACCOUNT = "HOST\\person"
  const counted = () => {
    const passes: string[][] = []
    let fail = false
    const pass = async (entries: readonly OwnerOnlyEntry[]) => {
      passes.push(entries.map((entry) => entry.kind))
      if (fail) throw new Error("canary-pass-failed")
      return { sid: "S-1-5-21-1-2-3-1001", account: ACCOUNT }
    }
    return { passes, pass, failing: () => (fail = true) }
  }
  const markerOf = (home: string) => join(custodyLogPath(home), "..", OWNER_ONLY_MARKER)
  const write = (
    home: string,
    options: {
      pass: ReturnType<typeof counted>["pass"]
      account?: string
      now?: () => number
      warn?: (line: string) => void
    },
  ) =>
    custodyLog({
      home,
      principal,
      ...(options.now === undefined ? {} : { now: options.now }),
      ownerOnly: {
        pass: options.pass,
        account: () => options.account ?? ACCOUNT,
        ...(options.warn ? { warn: options.warn } : {}),
      },
    }).refused("account.signOut", "sender_not_allowed")

  test("#given a new account home #when two processes write records #then the pass runs once over the directory and the new log, and the second process starts none", async () => {
    const home = await temporaryHome()
    const { passes, pass } = counted()
    await write(home, { pass })
    await write(home, { pass })
    expect(passes).toEqual([["dir", "file"]])
    expect(existsSync(markerOf(home))).toBe(true)
  })

  test("#given a log an older build left #when the first record is written #then the pass secures the directory and that log, once", async () => {
    const home = await temporaryHome()
    mkdirSync(join(custodyLogPath(home), ".."), { recursive: true })
    writeFileSync(custodyLogPath(home), "", { mode: 0o644 })
    const { passes, pass } = counted()
    await write(home, { pass })
    await write(home, { pass })
    expect(passes).toEqual([["dir", "file"]])
  })

  test("#given a marker for another account, for a directory recreated since, or older than 7 days #when a record is written #then the pass runs again", async () => {
    const home = await temporaryHome()
    const { passes, pass } = counted()
    await write(home, { pass })
    await write(home, { pass, account: "HOST\\someone-else" })
    const marker = markerOf(home)
    writeFileSync(marker, readFileSync(marker, "utf8").replace(/"dir":"[^"]*"/, '"dir":"0:0:0"'))
    await write(home, { pass })
    await write(home, { pass, now: () => Date.now() + OWNER_ONLY_MARKER_MAX_AGE_MS + 60_000 })
    expect(passes.length).toBe(4)
  })

  test("#given a marker or a directory that is a link to a valid one #when a record is written #then it counts as no marker and the pass runs again", async () => {
    const home = await temporaryHome()
    const { passes, pass } = counted()
    await write(home, { pass })
    const marker = markerOf(home)
    const elsewhere = join(home, "elsewhere-marker")
    writeFileSync(elsewhere, readFileSync(marker, "utf8"))
    rmSync(marker)
    symlinkSync(elsewhere, marker)
    await write(home, { pass })
    expect(passes.length).toBe(2)

    const dir = join(custodyLogPath(home), "..")
    const real = `${dir}-real`
    renameSync(dir, real)
    symlinkSync(real, dir, process.platform === "win32" ? "junction" : "dir")
    await write(home, { pass })
    expect(passes.length).toBe(3)
  })

  test("#given a pass that fails #when two processes write records #then both are written, no marker is left, the pass ran once and one warning names the directory", async () => {
    const home = await temporaryHome()
    const { passes, pass, failing } = counted()
    failing()
    const warnings: string[] = []
    await write(home, { pass, warn: (line) => warnings.push(line) })
    await write(home, { pass, warn: (line) => warnings.push(line) })
    expect(records(home).length).toBe(2)
    expect(existsSync(markerOf(home))).toBe(false)
    // The failure is recorded once: the second process skips the pass instead of paying it again (#15784).
    expect(passes.length).toBe(1)
    expect(warnings).toEqual([expect.stringContaining(join(custodyLogPath(home), ".."))])
    expect(warnings.join("")).not.toContain("canary-pass-failed")
  })

  test("#given a current marker #when an append fails #then the marker is dropped and the directory verified again before the retry", async () => {
    const home = await temporaryHome()
    const { passes, pass } = counted()
    await write(home, { pass })
    rmSync(custodyLogPath(home))
    mkdirSync(custodyLogPath(home))
    expect(await write(home, { pass })).toBe(false)
    expect(passes.length).toBe(2)
  })
})
