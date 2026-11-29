import { execFile } from "node:child_process"
import { fstat, readFileSync } from "node:fs"
import { readdir, readFile, readlink, stat } from "node:fs/promises"
import { dirname } from "node:path"

import { getProcessStartIdentity } from "@oh-my-opencode/memory-core/process-identity"
import type { ControllingTerminal, ExecutableIdentity, ProcessNode, TerminalKind, TerminalPorts } from "../ports"

// The terminal check's ports on Linux, read from /proc. A value that cannot be read is answered as unreadable, never
// guessed, so the check refuses (default deny). What a same-user process hides from /proc is invisible here; that is
// the residual of security design 2.4, not a gap in this reader.

type Stat = {
  readonly ppid: number
  readonly pgrp: number
  readonly session: number
  readonly ttyNr: number
  readonly tpgid: number
}

async function readStat(pid: number | "self"): Promise<Stat | null> {
  return parseStat(await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null))
}

function parseStat(text: string | null): Stat | null {
  if (text === null) return null
  // The command name may hold spaces and parentheses; the fields after the last ")" are fixed.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  const [ppid, pgrp, session, ttyNr, tpgid] = [1, 2, 3, 4, 5].map((index) => Number(fields[index]))
  if ([ppid, pgrp, session, ttyNr, tpgid].some((value) => value === undefined || !Number.isInteger(value))) return null
  return { ppid: ppid ?? 0, pgrp: pgrp ?? 0, session: session ?? 0, ttyNr: ttyNr ?? 0, tpgid: tpgid ?? 0 }
}

/** The kernel's device number encoding (`new_encode_dev`), as `tty_nr` and `st_rdev` both use it. */
const majorOf = (device: number) => (device >> 8) & 0xfff
const minorOf = (device: number) => (device & 0xff) | ((device >> 12) & 0xfff00)

const SERIAL_MAJORS = new Set([188, 204, 229])

function terminalOf(ttyNr: number): { readonly tty: string; readonly kind: TerminalKind } {
  const major = majorOf(ttyNr)
  const minor = minorOf(ttyNr)
  if (major >= 136 && major <= 143) return { tty: `/dev/pts/${(major - 136) * 256 + minor}`, kind: "pty" }
  if (major === 4 && minor >= 1 && minor <= 63) return { tty: `/dev/tty${minor}`, kind: "virtual_console" }
  if ((major === 4 && minor >= 64) || SERIAL_MAJORS.has(major))
    return { tty: `serial:${major}:${minor}`, kind: "serial" }
  return { tty: `device:${major}:${minor}`, kind: "other" }
}

async function rootOwnedChain(path: string): Promise<boolean> {
  for (let current = path; ; current = dirname(current)) {
    const entry = await stat(current).catch(() => null)
    if (entry === null || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return false
    if (current === dirname(current)) return true
  }
}

async function executableOf(pid: number): Promise<ExecutableIdentity | null> {
  const path = await readlink(`/proc/${pid}/exe`).catch(() => null)
  if (path === null || path.endsWith(" (deleted)")) return null
  return { kind: "linux_file", path, root_owned: await rootOwnedChain(path) }
}

/** Real and effective uid both 0, from the `Uid:` line of /proc/<pid>/status; anything unreadable is not root. */
async function runsAsRoot(pid: number): Promise<boolean> {
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => null)
  const uids = status === null ? undefined : /^Uid:\s+(\d+)\s+(\d+)/m.exec(status)
  return uids?.[1] === "0" && uids[2] === "0"
}

async function processNode(pid: number): Promise<ProcessNode | null> {
  const [started_at, executable, root] = await Promise.all([
    getProcessStartIdentity(pid),
    executableOf(pid),
    runsAsRoot(pid),
  ])
  return started_at === null ? null : { pid, started_at, executable, root }
}

async function ownTtyNr(): Promise<number | null> {
  const own = await readStat("self")
  return own === null || own.ttyNr === 0 ? null : own.ttyNr
}

async function descriptorDevice(fd: number): Promise<number | null> {
  return await new Promise((resolve) =>
    fstat(fd, (error, entry) => resolve(error === null && entry.isCharacterDevice() ? entry.rdev : null)),
  )
}

/** The pty numbers whose master side `pid` holds, read from each ptmx descriptor's `tty-index`. */
async function mastersHeldBy(pid: string): Promise<number[] | null> {
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => null)
  if (fds === null) return null
  const held: number[] = []
  for (const fd of fds) {
    const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => null)
    if (target !== "/dev/ptmx" && target !== "/dev/pts/ptmx") continue
    const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8").catch(() => null)
    const index = info === null ? undefined : /^tty-index:\s*(\d+)$/m.exec(info)?.[1]
    if (index !== undefined) held.push(Number(index))
  }
  return held
}

const SYSTEMCTL = "/usr/bin/systemctl"

/**
 * Asks the system manager (pid 1, over the system bus) for the MainPID of `user@<uid>.service`. The binary must be
 * root-owned and the child gets an empty environment, so a same-user process can redirect neither the binary nor the bus.
 */
async function userManagerPidOf(uid: number): Promise<number | null> {
  if (uid < 0 || !(await rootOwnedChain(SYSTEMCTL))) return null
  const output = await new Promise<string | null>((resolve) =>
    execFile(
      SYSTEMCTL,
      ["show", "--property=MainPID", "--value", `user@${uid}.service`],
      { encoding: "utf8", env: {}, timeout: 5_000, windowsHide: true },
      (error, stdout) => resolve(error === null ? stdout.trim() : null),
    ),
  )
  const pid = output !== null && /^\d+$/.test(output) ? Number(output) : 0
  return pid > 1 ? pid : null
}

export function linuxTerminalPorts(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number = process.getuid?.() ?? -1,
): TerminalPorts {
  const own = parseStat(readFileSync("/proc/self/stat", "utf8"))
  return {
    identityPlatform: "linux",
    env,
    uid,
    caller: { pid: process.pid, pgid: own?.pgrp ?? -1 },
    controllingTerminal: async (): Promise<ControllingTerminal | null> => {
      const own = await readStat("self")
      if (own === null || own.ttyNr === 0) return null
      const leader = await processNode(own.session)
      return { ...terminalOf(own.ttyNr), foreground_pgid: own.tpgid, session_id: own.session, leader }
    },
    stdioOnTerminal: async () => {
      const [ttyNr, input, output] = await Promise.all([ownTtyNr(), descriptorDevice(0), descriptorDevice(1)])
      return ttyNr !== null && input === ttyNr && output === ttyNr
    },
    walk: async () => {
      const nodes: ProcessNode[] = []
      for (let pid = process.pid; pid > 0;) {
        const [entry, node] = await Promise.all([readStat(pid), processNode(pid)])
        if (entry === null || node === null) return "unreadable"
        nodes.push(node)
        pid = entry.ppid
      }
      return nodes
    },
    holders: async (terminal) => {
      if (terminal.kind !== "pty") return []
      const ptyNumber = Number(terminal.tty.slice("/dev/pts/".length))
      const pids = await readdir("/proc").catch(() => null)
      if (pids === null) return "unreadable"
      const holders: ProcessNode[] = []
      for (const pid of pids.filter((name) => /^\d+$/.test(name))) {
        // A descriptor table this user cannot read is invisible to the check (security design 2.4, residual 1).
        if (!(await mastersHeldBy(pid))?.includes(ptyNumber)) continue
        holders.push(
          (await processNode(Number(pid))) ?? {
            pid: Number(pid),
            started_at: "unreadable",
            executable: null,
            root: false,
          },
        )
      }
      return holders
    },
    userManagerPid: () => userManagerPidOf(uid),
  }
}
