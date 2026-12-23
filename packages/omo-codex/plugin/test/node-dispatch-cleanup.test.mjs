import assert from "node:assert/strict"
import test from "node:test"

import { CLEANUP_RETRY_DELAYS_MS, removeOrName } from "./node-dispatch-fixture.mjs"

// #16745: the Windows dispatcher suites remove each case's directory after the hook ran. A freshly copied node.exe
// can stay locked for a moment with no process holding it. These cases simulate that lock on any platform.

function lockError(code) {
  return Object.assign(new Error(`${code}: resource busy or locked, unlink 'node.exe'`), { code })
}

/** A remover that fails with `codes` in order, then succeeds; records its calls and the waits between them. */
function simulatedLock(codes) {
  const pending = [...codes]
  const calls = { removes: 0, waits: [], reports: [] }
  return {
    calls,
    deps: {
      remove: async () => {
        calls.removes += 1
        const code = pending.shift()
        if (code !== undefined) throw lockError(code)
      },
      wait: async (ms) => {
        calls.waits.push(ms)
      },
      holders: () => "(none found)",
      report: (message) => calls.reports.push(message),
    },
  }
}

const passed = { ok: true, value: {} }

for (const code of ["EBUSY", "EPERM"]) {
  test(`#given a ${code} lock that clears after two attempts #when the case directory is removed #then cleanup retries and succeeds`, async () => {
    const lock = simulatedLock([code, code])
    await removeOrName("case-dir", passed, lock.deps)
    assert.equal(lock.calls.removes, 3)
    assert.deepEqual(lock.calls.waits, CLEANUP_RETRY_DELAYS_MS.slice(0, 2))
  })
}

test("#given a lock that never clears #when the case directory is removed #then cleanup gives up after its bounded retries and names the holders", async () => {
  const lock = simulatedLock(Array(CLEANUP_RETRY_DELAYS_MS.length + 5).fill("EBUSY"))
  await assert.rejects(removeOrName("case-dir", passed, lock.deps), (error) => {
    assert.match(
      error.message,
      /could not remove case-dir \(EBUSY\); the case passed\nprocesses running from it:\n\(none found\)/,
    )
    assert.equal(error.cause.code, "EBUSY")
    return true
  })
  assert.equal(lock.calls.removes, CLEANUP_RETRY_DELAYS_MS.length + 1)
  assert.deepEqual(lock.calls.waits, CLEANUP_RETRY_DELAYS_MS)
})

test("#given a cleanup failure that is not a lock #when the case directory is removed #then it fails at once without retrying", async () => {
  const lock = simulatedLock(["EACCES"])
  await assert.rejects(removeOrName("case-dir", passed, lock.deps), (error) => error.cause.code === "EACCES")
  assert.equal(lock.calls.removes, 1)
  assert.deepEqual(lock.calls.waits, [])
})

test("#given a failed case and a lock that never clears #when the case directory is removed #then the case's own error is left to the caller and the cleanup failure is reported beside it", async () => {
  const hookFailure = new Error("status 1 after 40 ms")
  const lock = simulatedLock(Array(CLEANUP_RETRY_DELAYS_MS.length + 1).fill("EBUSY"))
  await removeOrName("case-dir", { ok: false, error: hookFailure }, lock.deps)
  assert.equal(lock.calls.reports.length, 1)
  assert.match(lock.calls.reports[0], /could not remove case-dir \(EBUSY\); the case failed: status 1 after 40 ms/)
})
