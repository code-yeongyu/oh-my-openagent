// #15436: many sessions of one multi-session host take the same origin lock. Independent callers in one process must
// wait their turn in-process instead of racing each other on the file lock, where a waiter could lose every poll and
// run out the lock-wait bound while the lock changed hands under it.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LockLease } from "@oh-my-opencode/team-core/team-state-store/locks"
import { withCredentialLock } from "./credential-lock"
import { SignInError } from "./protocol"

const API = "https://api.omo.dev"
// Each hold stays under the 15 s wait bound, but eight in a row add up to far more: every same-process caller polling
// behind them used to run out its own bound while the lock kept changing hands.
const MOVING_HOLD_MS = 10_000
const STUCK_HOLD_MS = 16_000
const homes: string[] = []
afterEach(() => {
  setSystemTime()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "credlock-queue-"))
  homes.push(home)
  return home
}

function advance(ms: number): void {
  setSystemTime(new Date(Date.now() + ms))
}

describe("withCredentialLock with same-process contenders", () => {
  test("#given eight independent callers of one origin whose holds together far outlast the wait bound #when they contend #then all run in call order and none times out", async () => {
    const home = tempHome()
    const count = 8
    const entered = Array.from({ length: count }, () => Promise.withResolvers<void>())
    const released = Array.from({ length: count }, () => Promise.withResolvers<void>())
    const order: number[] = []

    const calls = entered.map((signal, index) =>
      withCredentialLock(
        API,
        async () => {
          order.push(index)
          advance(MOVING_HOLD_MS)
          signal.resolve()
          await released[index]?.promise
          return index
        },
        home,
      ),
    )

    const outcomes = calls.map((call) => call.then(String, (error: unknown) => String(error)))
    for (const [index, signal] of entered.entries()) {
      await Promise.race([signal.promise, outcomes[index]])
      released[index]?.resolve()
    }

    expect(await Promise.all(outcomes)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"])
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  }, 30_000)

  test("#given a holder that throws while others wait #when it fails #then the error reaches only its caller and the next callers still run in order", async () => {
    const home = tempHome()
    const failing = Promise.withResolvers<void>()
    const order: number[] = []
    const failure = new Error("holder failed")

    const first = withCredentialLock(
      API,
      async () => {
        order.push(0)
        await failing.promise
        throw failure
      },
      home,
    )
    const rest = [1, 2].map((index) =>
      withCredentialLock(
        API,
        async () => {
          order.push(index)
          return index
        },
        home,
      ),
    )
    failing.resolve()

    expect(
      await first.then(
        () => null,
        (error: unknown) => error,
      ),
    ).toBe(failure)
    expect(await Promise.all(rest)).toEqual([1, 2])
    expect(order).toEqual([0, 1, 2])
    expect(await withCredentialLock(API, async () => "after", home)).toBe("after")
  }, 30_000)

  test("#given a holder with another caller queued behind it #when the holder takes the lock again from inside #then the nested call shares its lease at once and the queued caller runs after", async () => {
    const home = tempHome()
    const order: string[] = []
    let outerLease: LockLease | undefined
    let nestedLease: LockLease | undefined
    const outerEntered = Promise.withResolvers<void>()
    const outerMayNest = Promise.withResolvers<void>()

    const outer = withCredentialLock(
      API,
      async (lease) => {
        outerLease = lease
        outerEntered.resolve()
        await outerMayNest.promise
        await withCredentialLock(
          API,
          async (inner) => {
            nestedLease = inner
            order.push("nested")
          },
          home,
        )
        order.push("outer")
      },
      home,
    )
    await outerEntered.promise
    const queued = withCredentialLock(
      API,
      async () => {
        order.push("queued")
      },
      home,
    )
    outerMayNest.resolve()

    await Promise.all([outer, queued])
    expect(nestedLease).toBe(outerLease)
    expect(order).toEqual(["nested", "outer", "queued"])
  }, 30_000)

  test("#given a same-process holder that keeps the lock past the wait bound #when another caller is queued behind it #then that caller fails with the sign-in lock error instead of waiting forever", async () => {
    const home = tempHome()
    const stuck = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const holder = withCredentialLock(
      API,
      async () => {
        entered.resolve()
        await stuck.promise
      },
      home,
    )
    await entered.promise
    const waiter = withCredentialLock(API, async () => "entered", home).then(
      (value) => value,
      (error: unknown) => error,
    )
    advance(STUCK_HOLD_MS)

    const outcome = await waiter
    stuck.resolve()
    await holder

    expect(outcome).toBeInstanceOf(SignInError)
    expect(await withCredentialLock(API, async () => "after", home)).toBe("after")
  }, 30_000)
})
