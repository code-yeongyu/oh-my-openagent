import { describe, expect, test } from "bun:test"

import type { ExecutableIdentity } from "../ports"
import { darwinTerminalPorts, type DarwinNative, type DarwinSignature } from "./darwin"

// The macOS ports over a fake native layer that answers the raw libproc structs, laid out as <sys/proc_info.h> declares
// them, so the decoders are exercised byte for byte. No real process table, terminal or keychain is read.

const TTYS_MAJOR = 16
const PTC_MAJOR = 15
const dev = (major: number, minor: number) => ((major & 0xff) << 24) | (minor & 0xffffff)
const NODEV = 0xffffffff

type FakeProcess = {
  readonly ppid: number
  readonly pgid?: number
  readonly uid?: number
  readonly ruid?: number
  readonly tdev?: number
  readonly tpgid?: number
  readonly start?: number
  readonly signature?: DarwinSignature | null
  /** Open descriptors: a master ptmx clone names its unit; any other vnode is a plain file. */
  readonly fds?:
    | readonly ({ readonly fd: number; readonly masterUnit: number } | { readonly fd: number; readonly file: string })[]
    | null
}

function bsdInfo(pid: number, process: FakeProcess): Uint8Array {
  const buffer = new Uint8Array(136)
  const view = new DataView(buffer.buffer)
  view.setUint32(12, pid, true)
  view.setUint32(16, process.ppid, true)
  view.setUint32(20, process.uid ?? 501, true)
  view.setUint32(28, process.ruid ?? process.uid ?? 501, true)
  view.setUint32(100, process.pgid ?? pid, true)
  view.setUint32(108, process.tdev ?? NODEV, true)
  view.setUint32(112, process.tpgid ?? 0, true)
  view.setBigUint64(120, BigInt(process.start ?? 1_700_000_000 + pid), true)
  view.setBigUint64(128, 0n, true)
  return buffer
}

function shortInfo(pid: number, process: FakeProcess): Uint8Array {
  const buffer = new Uint8Array(64)
  const view = new DataView(buffer.buffer)
  view.setUint32(0, pid, true)
  view.setUint32(4, process.ppid, true)
  view.setUint32(8, process.pgid ?? pid, true)
  view.setUint32(36, process.uid ?? 501, true)
  view.setUint32(44, process.ruid ?? process.uid ?? 501, true)
  return buffer
}

function vnodePathInfo(rdev: number, path: string): Uint8Array {
  const buffer = new Uint8Array(1200)
  const view = new DataView(buffer.buffer)
  view.setUint32(24 + 116, rdev, true)
  buffer.set(new TextEncoder().encode(path), 24 + 152)
  return buffer
}

const TERMINAL = { team_id: "TEAMFAKE01", bundle_id: "com.example.term", verified: true, apple_anchored: false }
const SHELL_SIG = { team_id: null, bundle_id: "com.apple.zsh", verified: true, apple_anchored: true }
const identityOf = (signature: DarwinSignature): ExecutableIdentity =>
  signature.apple_anchored
    ? { kind: "darwin_signature", team_id: "apple", bundle_id: signature.bundle_id, verified: true }
    : {
        kind: "darwin_signature",
        team_id: signature.team_id ?? "",
        bundle_id: signature.bundle_id,
        verified: signature.verified,
      }

function world(
  processes: Record<number, FakeProcess>,
  options: { stdio?: readonly [number | null, number | null]; listPids?: boolean } = {},
) {
  const caller = processes[4242]
  const native: DarwinNative = {
    pid: 4242,
    // As on a real Mac, the full BSD info of another user's process (launchd, uid 0) is refused; the short one is not.
    bsdInfo: (pid) => {
      const process = processes[pid]
      return process === undefined || (process.uid ?? 501) !== 501 ? null : bsdInfo(pid, process)
    },
    shortInfo: (pid) => {
      const process = processes[pid]
      return process === undefined ? null : shortInfo(pid, process)
    },
    startTime: (pid) => {
      const process = processes[pid]
      return process === undefined ? null : `darwin-start:${process.start ?? 1_700_000_000 + pid}.0`
    },
    sessionId: (pid) => (processes[pid] === undefined ? null : 4100),
    descriptorDevice: (fd) => (options.stdio ?? [caller?.tdev ?? null, caller?.tdev ?? null])[fd] ?? null,
    listPids: () => (options.listPids === false ? null : Object.keys(processes).map(Number)),
    vnodeDescriptors: (pid) => {
      const fds = processes[pid]?.fds
      return fds === undefined ? [] : fds === null ? null : fds.map((entry) => entry.fd)
    },
    vnodePathInfo: (pid, fd) => {
      const entry = processes[pid]?.fds?.find((candidate) => candidate.fd === fd)
      if (entry === undefined) return null
      return "masterUnit" in entry
        ? vnodePathInfo(dev(PTC_MAJOR, entry.masterUnit), "/dev/ptmx")
        : vnodePathInfo(0, entry.file)
    },
    signature: (pid) => processes[pid]?.signature ?? null,
  }
  return darwinTerminalPorts(native, {}, 501)
}

const desktop = (overrides: Record<number, Partial<FakeProcess>> = {}): Record<number, FakeProcess> => {
  const base: Record<number, FakeProcess> = {
    1: { ppid: 0, uid: 0, ruid: 0, signature: null },
    3000: {
      ppid: 1,
      signature: TERMINAL,
      fds: [
        { fd: 7, masterUnit: 7 },
        { fd: 8, file: "/Users/u/.zsh_history" },
      ],
    },
    4100: { ppid: 3000, tdev: dev(TTYS_MAJOR, 7), tpgid: 4242, signature: SHELL_SIG },
    4242: { ppid: 4100, tdev: dev(TTYS_MAJOR, 7), tpgid: 4242, signature: SHELL_SIG },
  }
  for (const [pid, change] of Object.entries(overrides))
    base[Number(pid)] = { ...base[Number(pid)], ...change } as FakeProcess
  return base
}

describe("the macOS terminal ports", () => {
  test("#given a shell in a terminal app's pty #then the controlling terminal is the ttys device with its foreground group, session and leader", async () => {
    const ports = world(desktop())
    expect(ports.identityPlatform).toBe("darwin")
    expect(ports.caller).toEqual({ pid: 4242, pgid: 4242 })
    expect(await ports.controllingTerminal()).toEqual({
      tty: "/dev/ttys007",
      kind: "pty",
      foreground_pgid: 4242,
      session_id: 4100,
      leader: {
        pid: 4100,
        started_at: "darwin-start:1700004100.0",
        executable: identityOf(SHELL_SIG),
        root: false,
      },
    })
  })

  test("#given no controlling terminal (NODEV) #then there is none", async () => {
    expect(await world(desktop({ 4242: { tdev: NODEV } })).controllingTerminal()).toBeNull()
  })

  test.each([
    ["both on the terminal", [dev(TTYS_MAJOR, 7), dev(TTYS_MAJOR, 7)], true],
    ["standard output captured", [dev(TTYS_MAJOR, 7), null], false],
    ["standard input another terminal", [dev(TTYS_MAJOR, 8), dev(TTYS_MAJOR, 7)], false],
  ] as const)("#given standard input and output %s #then stdioOnTerminal is %p", async (_name, stdio, expected) => {
    expect(await world(desktop(), { stdio }).stdioOnTerminal()).toBe(expected)
  })

  test("#given the chain up to launchd #then the walk names each process with its signature and marks launchd as root", async () => {
    const walk = await world(desktop()).walk()
    expect(walk).toEqual([
      expect.objectContaining({ pid: 4242, root: false }),
      expect.objectContaining({ pid: 4100 }),
      expect.objectContaining({ pid: 3000, executable: identityOf(TERMINAL) }),
      { pid: 1, started_at: "darwin-start:1700000001.0", executable: null, root: true },
    ])
  })

  test("#given an ancestor whose info cannot be read #then the walk is unreadable", async () => {
    const processes = desktop()
    delete (processes as Record<number, FakeProcess | undefined>)[3000]
    expect(await world(processes).walk()).toBe("unreadable")
  })

  test("#given a process with a real uid of root and an effective uid that is not #then it is not root", async () => {
    const walk = await world(desktop({ 3000: { uid: 501, ruid: 0 } })).walk()
    expect(walk === "unreadable" ? walk : walk.find((node) => node.pid === 3000)?.root).toBe(false)
  })

  test("#given an unsigned or invalidly signed executable #then its identity is null or unverified, never verified", async () => {
    const walk = await world(
      desktop({ 4100: { signature: null }, 3000: { signature: { ...TERMINAL, verified: false } } }),
    ).walk()
    if (walk === "unreadable") throw new Error("walk unreadable")
    expect(walk.find((node) => node.pid === 4100)?.executable).toBeNull()
    expect(walk.find((node) => node.pid === 3000)?.executable).toEqual({
      kind: "darwin_signature",
      team_id: "TEAMFAKE01",
      bundle_id: "com.example.term",
      verified: false,
    })
  })

  test("#given the terminal app holds the master of the caller's unit #then it is the one holder, and other files and units are ignored", async () => {
    const ports = world(
      desktop({ 1: { fds: [{ fd: 3, masterUnit: 9 }] }, 4100: { fds: [{ fd: 4, file: "/dev/ttys007" }] } }),
    )
    const terminal = await ports.controllingTerminal()
    if (terminal === null) throw new Error("no terminal")
    expect(await ports.holders(terminal)).toEqual([
      {
        pid: 3000,
        started_at: "darwin-start:1700003000.0",
        executable: identityOf(TERMINAL),
        root: false,
      },
    ])
  })

  test("#given a process whose descriptors cannot be listed #then it is invisible, as on Linux", async () => {
    const ports = world(desktop({ 3000: { fds: null } }))
    const terminal = await ports.controllingTerminal()
    if (terminal === null) throw new Error("no terminal")
    expect(await ports.holders(terminal)).toEqual([])
  })

  test("#given the process list cannot be read #then the holders are unreadable", async () => {
    const ports = world(desktop(), { listPids: false })
    const terminal = await ports.controllingTerminal()
    if (terminal === null) throw new Error("no terminal")
    expect(await ports.holders(terminal)).toBe("unreadable")
  })

  test("#given Apple-anchored code with no team id #then its identity is the reserved apple team with its bundle id", async () => {
    const walk = await world(desktop()).walk()
    if (walk === "unreadable") throw new Error("walk unreadable")
    expect(walk.find((node) => node.pid === 4100)?.executable).toEqual({
      kind: "darwin_signature",
      team_id: "apple",
      bundle_id: "com.apple.zsh",
      verified: true,
    })
  })

  test("#given a team-signed app whose team field reads 'apple' but which is not Apple-anchored #then it has no identity", async () => {
    const walk = await world(
      desktop({
        3000: {
          signature: { team_id: "apple", bundle_id: "com.apple.Terminal", verified: true, apple_anchored: false },
        },
      }),
    ).walk()
    if (walk === "unreadable") throw new Error("walk unreadable")
    expect(walk.find((node) => node.pid === 3000)?.executable).toBeNull()
  })

  test("#given Apple-anchored code whose validity check failed #then it is not given the apple team", async () => {
    const walk = await world(
      desktop({
        3000: { signature: { team_id: null, bundle_id: "com.apple.Terminal", verified: false, apple_anchored: true } },
      }),
    ).walk()
    if (walk === "unreadable") throw new Error("walk unreadable")
    expect(walk.find((node) => node.pid === 3000)?.executable).toBeNull()
  })

  test("#given macOS #then no user manager ends the walk: desktop terminals descend from launchd itself", async () => {
    expect(await world(desktop()).userManagerPid()).toBeNull()
  })
})
