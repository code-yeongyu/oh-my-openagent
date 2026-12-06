import type {
  Clock,
  ConfirmPorts,
  ControllingTerminal,
  ExecutableIdentity,
  ProcessNode,
  Random,
  TerminalIo,
  TerminalPorts,
} from "./ports"

// Fake ports for the terminal check: no real terminal, process table or clock. Every value here is synthetic.

export const rootFile = (path: string): ExecutableIdentity => ({ kind: "linux_file", path, root_owned: true })
export const homeFile = (path: string): ExecutableIdentity => ({ kind: "linux_file", path, root_owned: false })
export const signed = (team_id: string, bundle_id: string, verified = true): ExecutableIdentity => ({
  kind: "darwin_signature",
  team_id,
  bundle_id,
  verified,
})

export const node = (pid: number, executable: ExecutableIdentity | null, root = false): ProcessNode => ({
  pid,
  started_at: `start-${pid}`,
  executable,
  root,
})

export const CALLER = { pid: 4242, pgid: 4242 } as const
const SHELL = node(4100, rootFile("/usr/bin/bash"))
export const EMULATOR = rootFile("/usr/bin/fake-listed-emulator")

export type World = {
  readonly identityPlatform: TerminalPorts["identityPlatform"]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly terminal: ControllingTerminal | null
  readonly stdioOnTerminal: boolean
  readonly callerPgid: number
  readonly walk: readonly ProcessNode[] | "unreadable"
  readonly holders: readonly ProcessNode[] | "unreadable"
  readonly userManagerPid?: number | null
}

export const listedEmulatorWorld = (): World => ({
  identityPlatform: "linux",
  env: { TERM: "xterm-256color" },
  terminal: { tty: "/dev/pts/7", kind: "pty", foreground_pgid: CALLER.pgid, session_id: SHELL.pid, leader: SHELL },
  stdioOnTerminal: true,
  callerPgid: CALLER.pgid,
  walk: [node(CALLER.pid, rootFile("/usr/bin/omo-fake")), SHELL, node(1, null, true)],
  holders: [node(3000, EMULATOR)],
})

export const virtualConsoleWorld = (): World => ({
  ...listedEmulatorWorld(),
  terminal: {
    tty: "/dev/tty3",
    kind: "virtual_console",
    foreground_pgid: CALLER.pgid,
    session_id: SHELL.pid,
    leader: SHELL,
  },
  holders: [],
})

export type PortCall = "controllingTerminal" | "stdioOnTerminal" | "walk" | "holders"

export function terminalPorts(world: World, calls: PortCall[] = []): TerminalPorts {
  return {
    identityPlatform: world.identityPlatform,
    env: world.env,
    uid: 1000,
    caller: { pid: CALLER.pid, pgid: world.callerPgid },
    controllingTerminal: async () => {
      calls.push("controllingTerminal")
      return world.terminal
    },
    stdioOnTerminal: async () => {
      calls.push("stdioOnTerminal")
      return world.stdioOnTerminal
    },
    walk: async () => {
      calls.push("walk")
      return world.walk
    },
    holders: async () => {
      calls.push("holders")
      return world.holders
    },
    userManagerPid: async () => world.userManagerPid ?? null,
  }
}

/**
 * A terminal, a clock and a random source driven by the test. `typedAhead` is input already pending when the check
 * begins: a flush discards it. `answers` are the lines typed after the flush, one per read; `null` closes the terminal,
 * and no entry left leaves the read pending until the clock runs out.
 */
export function confirmWorld(
  options: { typedAhead?: readonly string[]; answers?: readonly (string | null)[]; code?: string } = {},
) {
  const events: string[] = []
  let pending = [...(options.typedAhead ?? [])]
  const answers = [...(options.answers ?? [])]
  const timers: { at: number; resolve: () => void }[] = []
  let now = 0
  let markBlocked = () => {}
  const blocked = new Promise<void>((resolve) => {
    markBlocked = resolve
  })

  const io: TerminalIo = {
    flushInput: async () => {
      events.push(`flush:${pending.length}`)
      pending = []
    },
    write: (text) => void events.push(`write:${text}`),
    readSecretLine: (signal) => {
      events.push("read")
      const queued = pending.shift() ?? (answers.length > 0 ? answers.shift() : undefined)
      if (queued !== undefined) return Promise.resolve(queued)
      markBlocked()
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }))
    },
  }
  const clock: Clock = {
    after: (ms, signal) =>
      new Promise((resolve) => {
        const timer = { at: now + ms, resolve }
        timers.push(timer)
        signal.addEventListener("abort", () => timers.splice(timers.indexOf(timer), 1), { once: true })
      }),
  }
  const random: Random = {
    digits: (count) => {
      events.push(`random:${count}`)
      return (options.code ?? "493817").padEnd(count, "0").slice(0, count)
    },
  }
  const ports: ConfirmPorts = { io, clock, random }
  return {
    ports,
    events,
    written: () =>
      events
        .filter((event) => event.startsWith("write:"))
        .map((event) => event.slice(6))
        .join(""),
    /** Resolves once a read is waiting with nothing typed, so a test advances the clock only after the timer exists. */
    blocked,
    advance: (ms: number) => {
      now += ms
      for (const timer of timers.filter((entry) => entry.at <= now)) timer.resolve()
    },
  }
}
