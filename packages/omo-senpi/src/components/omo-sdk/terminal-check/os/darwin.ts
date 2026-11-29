import type { ControllingTerminal, ExecutableIdentity, ProcessNode, TerminalPorts } from "../ports"

// The terminal check's ports on macOS (#15591). Process facts come from libproc's proc_pidinfo and proc_pidfdinfo,
// executable identity from the code signature verified against the running process (Security.framework), never from
// a name or path. Anything that cannot be read is answered as unreadable, so the check refuses (default deny). The
// struct offsets follow <sys/proc_info.h>; the real-port test on a macOS host proves them.

export type DarwinSignature = {
  readonly team_id: string | null
  readonly bundle_id: string
  readonly verified: boolean
  /** The live process satisfies the code requirement `anchor apple` (an Apple platform binary, which has no team). */
  readonly apple_anchored: boolean
}

/** The reserved team of Apple platform code; only an `anchor apple` check on the live process ever yields it. */
const APPLE_PLATFORM_TEAM = "apple"

/** The native calls the ports need, one method each, so the decoders above them are testable byte for byte. */
export interface DarwinNative {
  readonly pid: number
  /** struct proc_bsdinfo: refused for processes of another user, so only the caller's own is read. */
  bsdInfo(pid: number): Uint8Array | null
  /** struct proc_bsdshortinfo: readable for every process, root's included. */
  shortInfo(pid: number): Uint8Array | null
  /** The process's start time from the kernel's process table, for any process. */
  startTime(pid: number): string | null
  sessionId(pid: number): number | null
  descriptorDevice(fd: number): number | null
  listPids(): readonly number[] | null
  vnodeDescriptors(pid: number): readonly number[] | null
  vnodePathInfo(pid: number, fd: number): Uint8Array | null
  signature(pid: number): DarwinSignature | null
}

const NODEV = 0xffffffff
const TTYS_MAJOR = 16
const PTC_MAJOR = 15
const BSDINFO_SIZE = 136
const SHORTINFO_SIZE = 64
const VNODE_PATH_INFO_SIZE = 1200
const RDEV_OFFSET = 24 + 116
const PATH_OFFSET = 24 + 152

const majorOf = (device: number) => (device >>> 24) & 0xff
const minorOf = (device: number) => device & 0xffffff

type BsdInfo = {
  readonly ppid: number
  readonly uid: number
  readonly ruid: number
  readonly pgid: number
  readonly tdev: number
  readonly tpgid: number
}

function decodeBsdInfo(buffer: Uint8Array | null): BsdInfo | null {
  if (buffer === null || buffer.byteLength < BSDINFO_SIZE) return null
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  return {
    ppid: view.getUint32(16, true),
    uid: view.getUint32(20, true),
    ruid: view.getUint32(28, true),
    pgid: view.getUint32(100, true),
    tdev: view.getUint32(108, true),
    tpgid: view.getUint32(112, true),
  }
}

function decodeShortInfo(buffer: Uint8Array | null) {
  if (buffer === null || buffer.byteLength < SHORTINFO_SIZE) return null
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  return { ppid: view.getUint32(4, true), uid: view.getUint32(36, true), ruid: view.getUint32(44, true) }
}

function decodeVnodePathInfo(buffer: Uint8Array | null): { readonly rdev: number; readonly path: string } | null {
  if (buffer === null || buffer.byteLength < VNODE_PATH_INFO_SIZE) return null
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const pathBytes = buffer.subarray(PATH_OFFSET, VNODE_PATH_INFO_SIZE)
  const end = pathBytes.indexOf(0)
  return {
    rdev: view.getUint32(RDEV_OFFSET, true),
    path: new TextDecoder().decode(end === -1 ? pathBytes : pathBytes.subarray(0, end)),
  }
}

export function darwinTerminalPorts(
  native: DarwinNative,
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): TerminalPorts {
  const identity = (pid: number): ExecutableIdentity | null => {
    const signature = native.signature(pid)
    if (signature === null) return null
    const { bundle_id, verified } = signature
    // The security owner's ruling on #15597: the apple team comes only from a verified `anchor apple` check, and a
    // signing team that calls itself "apple", or code with no team at all, has no identity.
    if (signature.apple_anchored)
      return verified ? { kind: "darwin_signature", team_id: APPLE_PLATFORM_TEAM, bundle_id, verified } : null
    if (signature.team_id === null || signature.team_id === APPLE_PLATFORM_TEAM) return null
    return { kind: "darwin_signature", team_id: signature.team_id, bundle_id, verified }
  }
  const node = (pid: number): ProcessNode | null => {
    const info = decodeShortInfo(native.shortInfo(pid))
    const started = native.startTime(pid)
    return info === null || started === null
      ? null
      : { pid, started_at: started, executable: identity(pid), root: info.uid === 0 && info.ruid === 0 }
  }
  const own = decodeBsdInfo(native.bsdInfo(native.pid))
  const ownTerminal = () => {
    const info = decodeBsdInfo(native.bsdInfo(native.pid))
    return info === null || info.tdev === NODEV || majorOf(info.tdev) !== TTYS_MAJOR ? null : info
  }
  return {
    identityPlatform: "darwin",
    env,
    uid,
    caller: { pid: native.pid, pgid: own?.pgid ?? -1 },
    controllingTerminal: async (): Promise<ControllingTerminal | null> => {
      const info = ownTerminal()
      if (info === null) return null
      const session = native.sessionId(native.pid)
      if (session === null) return null
      const unit = minorOf(info.tdev)
      return {
        tty: `/dev/ttys${String(unit).padStart(3, "0")}`,
        kind: "pty",
        foreground_pgid: info.tpgid,
        session_id: session,
        leader: node(session),
      }
    },
    stdioOnTerminal: async () => {
      const info = ownTerminal()
      return info !== null && native.descriptorDevice(0) === info.tdev && native.descriptorDevice(1) === info.tdev
    },
    walk: async () => {
      const nodes: ProcessNode[] = []
      for (let pid = native.pid; pid > 0;) {
        const info = decodeShortInfo(native.shortInfo(pid))
        const current = node(pid)
        if (info === null || current === null) return "unreadable"
        nodes.push(current)
        pid = info.ppid
      }
      return nodes
    },
    holders: async (terminal) => {
      const info = ownTerminal()
      const pids = native.listPids()
      if (info === null || pids === null) return "unreadable"
      const unit = minorOf(info.tdev)
      const holders: ProcessNode[] = []
      for (const pid of pids) {
        // A process whose descriptors this user cannot list is invisible to the check (security design 2.4, residual 1).
        const fds = native.vnodeDescriptors(pid)
        if (fds === null) continue
        const holds = fds.some((fd) => {
          const vnode = decodeVnodePathInfo(native.vnodePathInfo(pid, fd))
          return vnode !== null && majorOf(vnode.rdev) === PTC_MAJOR && minorOf(vnode.rdev) === unit
        })
        if (holds && terminal.kind === "pty")
          holders.push(node(pid) ?? { pid, started_at: "unreadable", executable: null, root: false })
      }
      return holders
    },
    // Desktop terminal apps on macOS are children of launchd (pid 1, root), which already ends the walk.
    userManagerPid: async () => null,
  }
}
