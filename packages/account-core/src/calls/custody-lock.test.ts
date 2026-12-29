import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"

import { temporaryHome } from "../test-support"
import { audited, custodyLog, custodyLogPath } from "./custody-log"
import {
  FOREIGN_SCOPE_BREAK_AGE_MS,
  HOLDERLESS_BREAK_AGE_MS,
  type LockClock,
  type LockWait,
  withCustodyLock,
} from "./custody-lock"
import { ok } from "./outcome"
import { processScope, processStart } from "./process-scope"

// The custody log's lock (security design 8.2, decision D22-17; reviews 6066498814 Y2, 6067451001 L1, 6067671766 N1 and
// L3): a same-scope holder's lock is broken only when that holder is proven gone, never by age; a lock naming a holder in
// another scope is broken only past FOREIGN_SCOPE_BREAK_AGE_MS; one naming no holder past HOLDERLESS_BREAK_AGE_MS. Two
// waiters never hold it at once, a wait ends a patience after the holder last changed, and each record waits on its own.

type Holder = { readonly pid: number; readonly start: string | null; readonly scope?: string | null }

function lockAt(home: string, holder: Holder | string) {
  const log = custodyLogPath(home)
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(`${log}.lock`, typeof holder === "string" ? holder : JSON.stringify(holder), { mode: 0o600 })
  return { log, lock: `${log}.lock` }
}

function ageBy(path: string, ms: number) {
  const then = new Date(Date.now() - ms)
  utimesSync(path, then, then)
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"])
  await child.exited
  return child.pid
}

const self = async (): Promise<Holder> => ({
  pid: process.pid,
  start: await processStart(process.pid),
  scope: await processScope(),
})

const wait = (patienceMs: number, capMs = patienceMs * 4): LockWait => ({ patienceMs, capMs })
// A wait's patience counts the waiter's own retries, never the wall clock: on Windows every take and every holder check
// reads a start identity, so a loaded runner can stall past a real-time patience while the lock still moves (#16414).
const retries = (onRetry: (now: number) => void = () => undefined) => {
  let now = 0
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
      onRetry(now)
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
    advance: (ms: number) => {
      now += ms
    },
  } satisfies LockClock & { readonly advance: (ms: number) => void }
}
// One virtual clock for a crowd of waiters: time passes only when every waiter still waiting is asleep on it, so a
// holder's real I/O (its take, its work, its release) freezes everyone's patience. With one clock per waiter, each
// setImmediate spin cost 5 ms, and on a loaded runner a single pending unlink of the holder outlasted the 400 spins a
// 2000 ms patience buys: the waiters behind it gave up while it was still releasing (#16586).
const crowd = (waiters: number) => {
  let now = 0
  let waiting = waiters
  const asleep: { readonly until: number; readonly wake: () => void }[] = []
  const tick = () => {
    if (asleep.length === 0 || asleep.length < waiting) return
    now = Math.min(...asleep.map((sleeper) => sleeper.until))
    for (const sleeper of asleep.filter((each) => each.until <= now)) {
      asleep.splice(asleep.indexOf(sleeper), 1)
      sleeper.wake()
    }
  }
  const clock: LockClock = {
    now: () => now,
    sleep: (ms) =>
      new Promise<void>((wake) => {
        asleep.push({ until: now + ms, wake })
        tick()
      }),
  }
  const leave = () => {
    waiting--
    tick()
  }
  return { clock, leave }
}

// Twenty waiters over one dead holder's lock; each hold spans `holdTurns` event-loop turns of the holder's own work.
async function contend(holdTurns: number) {
  const { log, lock } = lockAt(await temporaryHome(), {
    pid: await deadPid(),
    start: null,
    scope: await processScope(),
  })
  const { clock, leave } = crowd(20)
  let inside = 0
  let most = 0
  const taken = await Promise.all(
    Array.from({ length: 20 }, () =>
      withCustodyLock(
        log,
        async () => {
          inside++
          most = Math.max(most, inside)
          const record = readFileSync(lock, "utf8")
          for (let turn = 0; turn < holdTurns; turn++) await new Promise<void>((resolve) => setImmediate(resolve))
          inside--
          return record
        },
        wait(2000, 10_000),
        clock,
      ).finally(leave),
    ),
  )
  const acquired = taken.filter((record) => record !== undefined)
  return { most, taken: acquired.length, distinct: new Set(acquired).size }
}

const held = (log: string, patienceMs: number) => withCustodyLock(log, async () => "held", wait(patienceMs), retries())

describe("the custody log's lock", () => {
  test("#given a lock a live holder in this scope has, aged past every break age #then it is never broken", async () => {
    const { log, lock } = lockAt(await temporaryHome(), await self())
    ageBy(lock, FOREIGN_SCOPE_BREAK_AGE_MS * 2)
    const before = readFileSync(lock, "utf8")
    expect({ answer: await held(log, 50), lock: readFileSync(lock, "utf8") }).toEqual({
      answer: undefined,
      lock: before,
    })
  })

  test("#given a lock whose holder's pid is gone in this scope #then it is broken at once", async () => {
    const { log } = lockAt(await temporaryHome(), { pid: await deadPid(), start: null, scope: await processScope() })
    expect(await held(log, 50)).toBe("held")
  })

  test("#given a lock whose pid now names a process that started at another time, in this scope #then it is broken", async () => {
    const own = await self()
    const { log } = lockAt(await temporaryHome(), { ...own, start: `${own.start}-earlier` })
    expect(await held(log, 50)).toBe("held")
  })

  test("#given a lock naming a holder in another scope, its pid absent here #then it survives the holderless age and breaks past its own", async () => {
    const foreign: Holder = { pid: await deadPid(), start: "another-boot:1", scope: "another-scope" }
    const { log, lock } = lockAt(await temporaryHome(), foreign)
    ageBy(lock, HOLDERLESS_BREAK_AGE_MS + 1000)
    expect(await held(log, 50)).toBeUndefined()
    ageBy(lock, FOREIGN_SCOPE_BREAK_AGE_MS + 1000)
    expect(await held(log, 50)).toBe("held")
  })

  // Custody review of 09d971691e, L1 (design lane ruling): a holder that wrote its scope as unreadable (null) is UNKNOWN,
  // never "no scope", so its absent pid proves nothing and the lock waits the foreign-scope age.
  test("#given a lock whose holder wrote an unreadable (null) scope, its pid absent here #then it survives the holderless age and breaks past the foreign-scope age", async () => {
    const { log, lock } = lockAt(await temporaryHome(), { pid: await deadPid(), start: null, scope: null })
    expect(await held(log, 50)).toBeUndefined()
    ageBy(lock, HOLDERLESS_BREAK_AGE_MS + 1000)
    expect(await held(log, 50)).toBeUndefined()
    ageBy(lock, FOREIGN_SCOPE_BREAK_AGE_MS + 1000)
    expect(await held(log, 50)).toBe("held")
  })

  test("#given a lock that names no holder #then it is broken past the holderless age and not before", async () => {
    const { log, lock } = lockAt(await temporaryHome(), "")
    expect(await held(log, 50)).toBeUndefined()
    ageBy(lock, HOLDERLESS_BREAK_AGE_MS + 1000)
    expect(await held(log, 50)).toBe("held")
  })

  test("#given a dead holder's lock and a dead holder's break lock #then both are cleared and the lock is taken", async () => {
    const scope = await processScope()
    const { log, lock } = lockAt(await temporaryHome(), { pid: await deadPid(), start: null, scope })
    writeFileSync(`${lock}.break`, JSON.stringify({ pid: await deadPid(), start: null, scope }))
    expect(await held(log, 1500)).toBe("held")
    expect([existsSync(lock), existsSync(`${lock}.break`)]).toEqual([false, false])
  })

  // Refusals stop at 100 so a waiter that never counts a retry answers "held" here instead of spinning forever.
  test("#given a dead holder's lock that cannot be removed #then the wait ends at its patience and the lock stays", async () => {
    const { log, lock } = lockAt(await temporaryHome(), {
      pid: await deadPid(),
      start: null,
      scope: await processScope(),
    })
    const unlink = fs.unlink
    let refused = 0
    const spy = spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (path !== lock || refused >= 100) return unlink(path)
      refused++
      throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" })
    })
    onTestFinished(() => spy.mockRestore())
    const answer = await held(log, 50)
    expect({ answer, locked: existsSync(lock), tried: refused > 0 }).toEqual({
      answer: undefined,
      locked: true,
      tried: true,
    })
  })

  test("#given twenty waiters over one dead holder's lock, ten rounds #then every acquisition is distinct and exclusive", async () => {
    for (let round = 0; round < 10; round++) {
      expect({ round, ...(await contend(1)) }).toEqual({
        round,
        most: 1,
        taken: 20,
        distinct: 20,
      })
    }
  })

  // The loaded-runner stall of #16586, made deterministic: each hold outlasts the 400 spins of a 2000 ms patience.
  test("#given twenty waiters whose holder's work spans more event-loop turns than a patience has retries #then every waiter still acquires", async () => {
    expect(await contend(20_000)).toEqual({ most: 1, taken: 20, distinct: 20 })
  })

  test("#given a holder that keeps changing for longer than the patience #then the waiter is not starved and gets the lock", async () => {
    const own = await self()
    const { log, lock } = lockAt(await temporaryHome(), own)
    let now = 0
    let turn = 0
    const clock = {
      now: () => now,
      sleep: async () => {
        now += 60
        if (now >= 600) {
          rmSync(lock, { force: true })
        } else {
          writeFileSync(lock, JSON.stringify({ ...own, turn: ++turn }))
        }
      },
    }
    expect(await withCustodyLock(log, async () => "held", wait(200, 2000), clock)).toBe("held")
    expect(now).toBeGreaterThanOrEqual(600)
  })

  // #16623: on a loaded Windows runner the whole process stalled for over a second while twenty callers waited, and each
  // waiter, waking past its patience on the wall clock, gave up without looking at the lock again: their `started`
  // records went unwritten. A stall is not the holder staying; only the waiter's own retries count toward its patience.
  test("#given a holder that stays while this process stalls past the patience #then the waiter looks again and gets the lock once it is released", async () => {
    const { log, lock } = lockAt(await temporaryHome(), await self())
    let now = 0
    let sleeps = 0
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        // The first sleep is the stall; the holder, stalled with it, releases one retry later.
        sleeps++
        now += sleeps === 1 ? 2500 : ms
        if (sleeps === 2) rmSync(lock, { force: true })
      },
    }
    expect(await withCustodyLock(log, async () => "held", wait(2000, 6000), clock)).toBe("held")
  })

  test("#given the lock held by a live process #when a sign-out runs #then it writes no record and says the audit was unavailable", async () => {
    const home = await temporaryHome()
    const { log } = lockAt(home, await self())
    const answer = await audited(
      custodyLog({ home, principal: { kind: "person", id: "501" }, wait: wait(50), clock: retries() }),
      "account.signOut",
      async () => ok({ signedOut: true, revoked: true }),
    )
    expect(answer).toEqual({ kind: "ok", value: { signedOut: true, revoked: true, auditUnavailable: true } })
    // On Windows the owner-only pass creates the log empty before the lock (#15784); no record is written either way.
    expect((await Bun.file(log).exists()) ? await Bun.file(log).text() : "").toBe("")
  })

  // Custody review of 09d971691e, L3 (b) and (c), L4 (a): each rule below had a mutant no test turned red.
  test("#given a holder that keeps changing for longer than the wait's cap #then the wait ends at the cap while the holder is still there", async () => {
    const own = await self()
    const { log, lock } = lockAt(await temporaryHome(), own)
    let now = 0
    let turn = 0
    const clock = {
      now: () => now,
      sleep: async () => {
        now += 40
        writeFileSync(lock, JSON.stringify({ ...own, turn: ++turn }))
      },
    }
    expect(await withCustodyLock(log, async () => "held", wait(300, 600), clock)).toBeUndefined()
    expect(now).toBeGreaterThanOrEqual(600)
    expect(existsSync(lock)).toBe(true)
  })

  test("#given a lock this process takes #then the lock file names its pid, start identity and scope", async () => {
    const home = await temporaryHome()
    const log = custodyLogPath(home)
    mkdirSync(dirname(log), { recursive: true })
    const written = await withCustodyLock(log, async () => JSON.parse(readFileSync(`${log}.lock`, "utf8")) as unknown)
    expect(written).toEqual({ ...(await self()), acquisition: expect.any(String) })
  })

  test("#given a dead holder's lock while a live breaker holds the break lock #then no other waiter breaks it", async () => {
    const { log, lock } = lockAt(await temporaryHome(), {
      pid: await deadPid(),
      start: null,
      scope: await processScope(),
    })
    writeFileSync(`${lock}.break`, JSON.stringify(await self()))
    expect(await held(log, 50)).toBeUndefined()
    expect(existsSync(lock)).toBe(true)
  })

  test("#given an operation that outlasts the wait and a brief holder at its end #then its terminal record waits and is kept", async () => {
    const home = await temporaryHome()
    let release: { readonly lock: string; readonly at: number } | undefined
    const clock = retries((now) => {
      if (release !== undefined && now >= release.at) rmSync(release.lock, { force: true })
    })
    const log = custodyLog({ home, principal: { kind: "person", id: "501" }, wait: wait(300), clock })
    const answer = await audited(log, "account.signIn", async () => {
      clock.advance(400)
      release = { lock: lockAt(home, await self()).lock, at: clock.now() + 50 }
      return ok({ signedIn: true })
    })
    const phases = readFileSync(custodyLogPath(home), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { readonly phase: string }).phase)
    expect({ answer, phases }).toEqual({
      answer: { kind: "ok", value: { signedIn: true } },
      phases: ["started", "terminal"],
    })
  })
})
