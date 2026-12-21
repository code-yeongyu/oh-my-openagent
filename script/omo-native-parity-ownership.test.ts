import { expect, test } from "bun:test"
import { darwinTree, windowsJob } from "./qa/omo-native-parity-processes.mjs"

// Exercise the same boundary as the platform ports without looking at or signalling a host process.
const path = "/fixture/parity"
const launcher = process.pid + 1
const worker = launcher + 1
const observer = worker + 1

test("#given a detached macOS worker and a same-path observer #when the launcher exits #then only its original lineage can be stopped", () => {
  const inventory = new Map([
    [process.pid, { id: 1, parent: 0, version: 10, path }],
    [launcher, { id: 2, parent: 1, version: 20, path }],
    [worker, { id: 3, parent: 2, version: 30, path }],
    [observer, { id: 4, parent: 0, version: 40, path }],
  ])
  const signalled: number[] = []
  const scope = darwinTree({
    proc_listallpids(buffer: Int32Array) {
      buffer.set([...inventory.keys()])
      return inventory.size
    },
    proc_pidinfo(pid: number, flavor: number, _flags: bigint, buffer: Uint8Array) {
      const row = inventory.get(pid)
      if (!row || flavor !== 17) return 0
      const info = new DataView(buffer.buffer)
      info.setBigUint64(16, BigInt(row.id), true)
      info.setBigUint64(24, BigInt(row.parent), true)
      info.setUint32(32, row.version, true)
      return 56
    },
    proc_signal_with_audittoken(token: Uint32Array, signal: number) {
      if (signal !== 9 || inventory.get(token[5])?.version !== token[7]) return 3
      signalled.push(token[5])
      return 0
    },
  })
  try {
    scope.observe(launcher)
    inventory.delete(launcher)
    const members = scope.members()
    expect(members.map((row) => row.pid)).toEqual([worker])
    inventory.set(worker, { id: 0, parent: 2, version: 0, path })
    const unresolved = scope.members()
    expect(unresolved.map((row) => row.pid)).toEqual([worker])
    expect(scope.stop(unresolved[0])).toBe(false)
    inventory.set(worker, { id: 3, parent: 2, version: 30, path })
    expect(scope.stop(members[0])).toBe(true)
    inventory.set(worker, { id: 5, parent: 0, version: 50, path })
    expect(scope.stop(members[0])).toBe(false)
    expect(scope.members()).toEqual([])
    expect(signalled).toEqual([worker])
  } finally {
    scope.close()
  }
})

test("#given a Windows job and a recycled PID #when a worker detaches #then the checked handle is the only termination target", () => {
  const original = { pid: worker, path, job: true }
  const outside = { pid: observer, path, job: false }
  const replacement = { pid: launcher, path, job: false }
  const inventory = new Map([
    [process.pid, { pid: process.pid, path, job: false }],
    [worker, original],
    [observer, outside],
    [launcher, { pid: launcher, path, job: true }],
  ])
  const stopped: object[] = []
  const job = {}
  const scope = windowsJob({
    CreateJobObjectW: () => job,
    AssignProcessToJobObject: (_job: object, handle: typeof original) => (handle.job = true),
    OpenProcess: (_access: number, _inherit: number, pid: number) => inventory.get(pid),
    QueryInformationJobObject(_job: object, kind: number, buffer: BigUint64Array) {
      const pids = [...inventory.values()].filter((row) => row.job).map((row) => BigInt(row.pid))
      new Uint32Array(buffer.buffer).set([pids.length, pids.length])
      buffer.set(pids, 1)
      return kind === 3
    },
    IsProcessInJob(handle: typeof original, current: object, member: Int32Array) {
      member[0] = Number(handle.job && job === current)
      // A second lookup by PID would now return a foreign replacement.
      if (handle === original) inventory.set(worker, { pid: worker, path, job: false })
      return 1
    },
    TerminateProcess: (handle: object) => stopped.push(handle),
    CloseHandle: () => 1,
  })
  try {
    const members = scope.members()
    expect(members.map((row) => row.id)).toEqual([worker, launcher])
    inventory.set(launcher, replacement)
    expect(members.map(scope.stop)).toEqual([true, false])
    expect(stopped).toEqual([original])
    expect(scope.members()).toEqual([])
  } finally {
    scope.close()
  }
})
