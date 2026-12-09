// #12989: a credential lock whose record was torn by a crash (the exclusive create landed, the
// record write did not) must be reclaimed, not waited on for the full lock-wait bound on every call.
// #16418: both cases run on an injected clock that advances only by the lock's own retry sleeps, so "at once" and
// "the whole bound" are counted in retries, never in wall-clock time a loaded runner can stretch.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LockClock } from "@oh-my-opencode/team-core/team-state-store/locks"
import { credentialLockPaths, withCredentialLock } from "./credential-lock"
import { SignInError } from "./protocol"

const API = "https://api.omo.dev"
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const tornLock = (ageMs: number) => {
  const home = mkdtempSync(join(tmpdir(), "credlock-torn-"))
  homes.push(home)
  const { directory, lock } = credentialLockPaths(API, home)
  mkdirSync(directory, { recursive: true })
  writeFileSync(lock, "")
  const then = new Date(Date.now() - ageMs)
  utimesSync(lock, then, then)
  return { home, lock }
}

// `stretch` models a runner on which every retry sleep takes that many times longer: the bound is reached in fewer
// retries, and still only through them.
const retryClock = (stretch = 1) => {
  let now = 0
  let sleeps = 0
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms * stretch
      sleeps++
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
    sleeps: () => sleeps,
  } satisfies LockClock & { readonly sleeps: () => number }
}

describe("withCredentialLock", () => {
  test("#given an empty lock record left by a crash an hour ago #when the lock is taken #then it is reclaimed at once", async () => {
    const { home } = tornLock(3_600_000)
    const clock = retryClock()

    const value = await withCredentialLock(API, async () => "ran", home, "cli-session", clock)

    expect({ value, sleeps: clock.sleeps() }).toEqual({ value: "ran", sleeps: 0 })
  })

  test("#given an empty lock record written just now #when the lock is taken #then the wait runs its whole bound on the injected clock and reports the lock busy", async () => {
    const { home, lock } = tornLock(0)
    const clock = retryClock(20)

    const error = await withCredentialLock(API, async () => "ran", home, "cli-session", clock).catch(
      (caught: unknown) => caught,
    )

    expect({
      busy: error instanceof SignInError,
      waitedPastBound: clock.now() > 15_000,
      kept: existsSync(lock),
    }).toEqual({ busy: true, waitedPastBound: true, kept: true })
  }, 20_000)
})
