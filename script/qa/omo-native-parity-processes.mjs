import { dlopen, read } from "bun:ffi"
import { readParentPids } from "../../packages/senpi-task/src/platform/native-process.ts"

// This boundary belongs to the standalone smoke driver, never the shared test process.
// Establish it before the first spawn. Do not fall back to names, argv, environments or a raw PID.
export function parityProcesses() {
  switch (process.platform) {
    case "linux":
      return linuxSubreaper()
    case "win32":
      return windowsJob(
        dlopen("kernel32.dll", {
          CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
          AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
          QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
          OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
          IsProcessInJob: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
          TerminateProcess: { args: ["ptr", "u32"], returns: "i32" },
          CloseHandle: { args: ["ptr"], returns: "i32" },
        }).symbols,
      )
    case "darwin":
      return darwinTree(
        dlopen("/usr/lib/libSystem.B.dylib", {
          proc_listallpids: { args: ["ptr", "i32"], returns: "i32" },
          proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
          proc_signal_with_audittoken: { args: ["ptr", "i32"], returns: "i32" },
        }).symbols,
      )
    default:
      throw new Error(`Cannot establish parity process ownership on ${process.platform}`)
  }
}

// Orphans, including double-forked daemons, come back to this driver. Each pass stops
// only direct children; waitpid reaps them before the next generation can be drained.
function linuxSubreaper() {
  const { symbols: api } = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    waitpid: { args: ["i32", "ptr", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  })
  const PR_SET_CHILD_SUBREAPER = 36
  const WNOHANG = 1
  const ECHILD = 10
  if (api.prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n)) throw new Error("Cannot adopt parity descendants")
  return {
    members() {
      let status
      do {
        status = api.waitpid(-1, null, WNOHANG)
      } while (status > 0)
      if (status < 0) {
        if (read.i32(api.__errno_location(), 0) === ECHILD) return []
        throw new Error("Cannot verify parity child exit")
      }
      const parents = readParentPids()
      if (!parents) throw new Error("Cannot identify parity children")
      const children = []
      for (const [pid, parent] of parents) if (parent === process.pid) children.push({ id: pid })
      // A child may be exiting during enumeration. Only ECHILD proves the boundary empty.
      return children.length ? children : [{ id: null }]
    },
    stop({ id }) {
      if (!id) return false
      const fd = api.pidfd_open(id, 0)
      if (fd < 0) return false
      try {
        return api.waitpid(id, null, WNOHANG) === 0 && api.pidfd_send_signal(fd, 9, null, 0) === 0
      } finally {
        api.close(fd)
      }
    },
  }
}

// An unnamed job includes detached children without relying on Windows' stale parent PIDs.
// Check membership and terminate on the same handle, not a second lookup by numeric PID.
export function windowsJob(api) {
  const job = api.CreateJobObjectW(null, null)
  if (!job) throw new Error("Cannot create parity job")
  const self = api.OpenProcess(0x0101, 0, process.pid) // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  try {
    if (!self || !api.AssignProcessToJobObject(job, self)) {
      api.CloseHandle(job)
      throw new Error("Cannot join parity job")
    }
  } finally {
    if (self) api.CloseHandle(self)
  }
  return {
    members() {
      const JobObjectBasicProcessIdList = 3
      const buffer = new BigUint64Array(4097)
      if (!api.QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, buffer.byteLength, null)) {
        throw new Error("Cannot read parity job")
      }
      const [assigned, listed] = new Uint32Array(buffer.buffer, 0, 2)
      const pids = Array.from(buffer.subarray(1, listed + 1), Number)
      if (assigned !== listed || pids.length !== listed || !pids.includes(process.pid)) {
        throw new Error("Incomplete parity job inventory")
      }
      return pids.filter((id) => id !== process.pid).map((id) => ({ id }))
    },
    stop({ id }) {
      const handle = api.OpenProcess(0x1001, 0, id) // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE
      if (!handle) return false
      try {
        const member = new Int32Array(1)
        return Boolean(api.IsProcessInJob(handle, job, member) && member[0] && api.TerminateProcess(handle, 1))
      } finally {
        api.CloseHandle(handle)
      }
    },
    close: () => api.CloseHandle(job),
  }
}

// Darwin preserves the original parent unique ID on reparent, even as ppid changes to 1.
// Retain the unique IDs of observed intermediates. Signal only the pid + version from that
// same kernel record; proc_signal_with_audittoken rejects a recycled PID in the kernel.
export function darwinTree(api) {
  function identity(pid) {
    const PROC_PIDUNIQIDENTIFIERINFO = 17
    const buffer = new Uint8Array(56)
    if (api.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0n, buffer, buffer.length) !== buffer.length) return null
    const info = new DataView(buffer.buffer)
    const id = info.getBigUint64(16, true)
    if (!id) return null
    return {
      pid,
      id,
      parent: info.getBigUint64(24, true),
      version: info.getUint32(32, true),
    }
  }
  const own = identity(process.pid)
  if (!own?.id) throw new Error("Cannot identify parity driver")
  const owners = new Set([own.id])
  const known = new Set()
  function members() {
    const pids = new Int32Array(16384)
    const count = api.proc_listallpids(pids, pids.byteLength)
    const live = pids.subarray(0, count)
    if (count <= 0 || count >= pids.length || !live.includes(process.pid))
      throw new Error("Incomplete parity inventory")
    const rows = []
    const unresolved = []
    for (const pid of live) {
      if (pid <= 0 || pid === process.pid) continue
      const row = identity(pid)
      if (row) rows.push(row)
      else if (known.has(pid)) unresolved.push({ pid, id: null })
    }
    let before
    do {
      before = owners.size
      for (const row of rows) if (owners.has(row.parent)) owners.add(row.id)
    } while (owners.size > before)
    const owned = rows.filter((row) => owners.has(row.id))
    owned.push(...unresolved)
    known.clear()
    for (const row of owned) known.add(row.pid)
    return owned
  }
  let failure
  const timer = setInterval(() => {
    try {
      members()
    } catch (error) {
      failure = error
      clearInterval(timer)
    }
  }, 100)
  timer.unref()
  return {
    observe(pid) {
      known.add(pid)
      const child = identity(pid)
      if (child?.parent !== own.id) throw new Error("Cannot identify parity launcher")
      owners.add(child.id)
    },
    members() {
      if (failure) throw failure
      return members()
    },
    stop({ pid, version }) {
      if (!version) return false
      const token = new Uint32Array(8)
      token[5] = pid
      token[7] = version
      return api.proc_signal_with_audittoken(token, 9) === 0
    },
    close: () => clearInterval(timer),
  }
}
