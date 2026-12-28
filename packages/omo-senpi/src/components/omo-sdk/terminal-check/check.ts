import { agentMarkerSet, identityLabel, matches, type RefusedHostClass, type TerminalHosts } from "./hosts"
import type { ConfirmPorts, ProcessNode, TerminalPorts } from "./ports"

// The terminal check of the security design (docs/reference/omo-sdk-authority-and-custody.md, 5.2), one core shared by
// every call whose principal line admits a person only on an admitted terminal: account.credentials.handOver,
// sync.enable and sync.recover. Default deny: a terminal is admitted only when every step holds, and the first step that
// does not hold answers. Nothing here reads a credential store; a caller reads its store only after an admission (steps
// 1 to 3) and, for a credential, after `confirmCode` (step 4).

export type Reason =
  | "no_controlling_terminal"
  | "not_foreground"
  | "agent_marker"
  | "agent_harness_on_walk"
  | "walk_unreadable"
  | "holder_unlisted"
  | "holder_unreadable"
  | "serial_console"
  | "platform_unsupported"
  | "code_wrong"
  | "code_missing"
  | "code_late"

export type HolderClass = "product_pane" | RefusedHostClass | "unlisted"

export type Refused = {
  readonly admitted: false
  readonly code: "terminal_not_admitted"
  readonly step: 1 | 2 | 3 | 4
  readonly reason: Reason
  readonly holder_class?: HolderClass
}

/** Where the value would go, by identity (security design 8.2's terminal destination), never the value. */
export type TerminalDestination = {
  readonly tty: string
  readonly session_id: number
  readonly leader: { readonly pid: number; readonly started_at: string }
  readonly host:
    | { readonly identity: string; readonly pid: number; readonly started_at: string }
    | { readonly identity: "virtual_console" }
  /** The ancestor that ended step 2's walk and why, or null when the walk reached the top with neither. */
  readonly walk_ended_at: {
    readonly pid: number
    readonly started_at: string
    readonly by: "root" | "user_manager"
  } | null
  readonly uid: number
}

export type Admitted = { readonly admitted: true; readonly destination: TerminalDestination }
export type Confirmed = Admitted & { readonly confirmed: true }

/** A display was asked for on an admission the confirmation code did not confirm, or that was already shown once. */
export class NotConfirmedError extends Error {
  constructor() {
    super("The terminal was not confirmed for this display.")
    this.name = "NotConfirmedError"
  }
}

const CODE_DIGITS = 6
const CODE_WINDOW_MS = 60_000
const DISPLAY_WINDOW_MS = 60_000
const ALT_SCREEN_ON = "\u001b[?1049h\u001b[H\u001b[2J"
const ALT_SCREEN_WIPE_AND_LEAVE = "\u001b[2J\u001b[H\u001b[?1049l"

// Only this module issues admissions: a value of the right shape built elsewhere is never confirmed or shown.
const issued = new WeakSet<Admitted>()
const attempted = new WeakSet<Admitted>()
const confirmed = new WeakSet<Confirmed>()

const refuse = (step: Refused["step"], reason: Reason, holder_class?: HolderClass): Refused => ({
  admitted: false,
  code: "terminal_not_admitted",
  step,
  reason,
  ...(holder_class === undefined ? {} : { holder_class }),
})

function holderClass(
  holder: ProcessNode & { executable: NonNullable<ProcessNode["executable"]> },
  hosts: TerminalHosts,
) {
  if (hosts.productPanes.some((rule) => matches(rule, holder.executable, false))) return "product_pane" as const
  return hosts.refusedClasses.find((entry) => matches(entry.rule, holder.executable, false))?.class ?? "unlisted"
}

/** Steps 1 to 3: whether the calling process's terminal is an admitted one, from non-secret OS state only. */
export async function classifyTerminal(ports: TerminalPorts, hosts: TerminalHosts): Promise<Admitted | Refused> {
  if (ports.identityPlatform === null) return refuse(3, "platform_unsupported")

  const terminal = await ports.controllingTerminal()
  if (terminal === null || !(await ports.stdioOnTerminal())) return refuse(1, "no_controlling_terminal")
  if (terminal.foreground_pgid !== ports.caller.pgid) return refuse(1, "not_foreground")

  if (agentMarkerSet(ports.env)) return refuse(2, "agent_marker")
  const chain = await ports.walk()
  if (chain === "unreadable") return refuse(2, "walk_unreadable")
  // The security owner's rulings on #15551. (c): the walk ends at the first ancestor whose real and effective uid are
  // both 0; root is outside what this check defends (2.4 is about a process of the same user). And the one narrow case:
  // it also ends at the user's own systemd manager, which makes itself unreadable, identified only by the MainPID the
  // system manager reports for user@<uid>.service and by having pid 1 as its parent. Every other ancestor below the end,
  // of any uid, must be readable.
  const managerPid = chain.some((node) => node.executable === null && !node.root) ? await ports.userManagerPid() : null
  const boundary = chain.findIndex(
    (node, index) => index > 0 && (node.root || (node.pid === managerPid && chain[index + 1]?.pid === 1)),
  )
  const walk = boundary === -1 ? chain : chain.slice(0, boundary)
  const ended = boundary === -1 ? undefined : chain[boundary]
  const walk_ended_at =
    ended === undefined
      ? null
      : { pid: ended.pid, started_at: ended.started_at, by: ended.root ? ("root" as const) : ("user_manager" as const) }
  const harness = walk.some(({ executable }) =>
    executable === null ? false : hosts.agentHarnesses.some((rule) => matches(rule, executable, false)),
  )
  if (harness) return refuse(2, "agent_harness_on_walk")
  if (walk.some((node) => node.executable === null)) return refuse(2, "walk_unreadable")

  if (terminal.kind === "serial") return refuse(3, "serial_console")
  if (terminal.kind === "other" || terminal.leader === null) return refuse(3, "holder_unreadable")
  const leader = { pid: terminal.leader.pid, started_at: terminal.leader.started_at }
  const admit = (host: TerminalDestination["host"]): Admitted => {
    const admission: Admitted = {
      admitted: true,
      destination: { tty: terminal.tty, session_id: terminal.session_id, leader, host, walk_ended_at, uid: ports.uid },
    }
    issued.add(admission)
    return admission
  }

  const holders = await ports.holders(terminal)
  if (holders === "unreadable") return refuse(3, "holder_unreadable")
  if (terminal.kind === "virtual_console" && ports.identityPlatform === "linux" && holders.length === 0)
    return admit({ identity: "virtual_console" })
  // A pty whose holder is not visible cannot be shown to be held by a listed host (default deny).
  if (holders.length === 0) return refuse(3, "holder_unreadable")

  const readable: (ProcessNode & { executable: NonNullable<ProcessNode["executable"]> })[] = []
  for (const holder of holders) {
    if (holder.executable === null) return refuse(3, "holder_unreadable")
    readable.push({ ...holder, executable: holder.executable })
  }
  const unlisted = readable.filter((holder) => !hosts.admitted.some((rule) => matches(rule, holder.executable, true)))
  if (unlisted.length > 0) {
    const classes = unlisted.map((holder) => holderClass(holder, hosts))
    // One of our own panes is refused as such on every platform: it is never held for the shipped CLI.
    if (classes.includes("product_pane")) return refuse(3, "holder_unlisted", "product_pane")
    // The SDK owner's contract on #15597: while this platform has no listed host at all, no terminal there can be
    // admitted, which is "not available on this platform yet", not "your terminal is not on the list".
    const ruleKind = ports.identityPlatform === "linux" ? "linux_file" : "darwin_signature"
    if (!hosts.admitted.some((rule) => rule.kind === ruleKind)) return refuse(3, "platform_unsupported")
    return refuse(3, "holder_unlisted", classes[0])
  }
  const [host] = readable
  if (host === undefined) return refuse(3, "holder_unreadable")
  return admit({ identity: identityLabel(host.executable), pid: host.pid, started_at: host.started_at })
}

function sameCode(typed: string, expected: string): boolean {
  let difference = typed.length ^ expected.length
  for (let index = 0; index < expected.length; index += 1)
    difference |= (typed.charCodeAt(index) || 0) ^ expected.charCodeAt(index)
  return difference === 0
}

async function lineWithin(ports: ConfirmPorts, windowMs: number): Promise<string | null | "late"> {
  const stop = new AbortController()
  const late = ports.clock.after(windowMs, stop.signal).then(() => "late" as const)
  const line = ports.io.readSecretLine(stop.signal)
  try {
    return await Promise.race([line, late])
  } finally {
    stop.abort()
  }
}

/**
 * Step 4: a code from the OS random source, shown after pending input is flushed, typed back with echo off, one attempt
 * within sixty seconds. Runs before the caller reads its credential store. A wrong, missing or late code prints nothing.
 */
export async function confirmCode(admission: Admitted, ports: ConfirmPorts): Promise<Confirmed | Refused> {
  if (!issued.has(admission) || attempted.has(admission)) return refuse(4, "code_wrong")
  attempted.add(admission)

  await ports.io.flushInput()
  const code = ports.random.digits(CODE_DIGITS)
  if (!new RegExp(`^\\d{${CODE_DIGITS}}$`).test(code)) return refuse(4, "code_missing")
  ports.io.write(`To continue, type this code: ${code}\r\n`)

  const typed = await lineWithin(ports, CODE_WINDOW_MS)
  if (typed === "late") return refuse(4, "code_late")
  if (typed === null || typed.trim() === "") return refuse(4, "code_missing")
  if (!sameCode(typed.trim(), code)) return refuse(4, "code_wrong")

  const answer: Confirmed = { ...admission, confirmed: true }
  confirmed.add(answer)
  return answer
}

/**
 * Step 5: the one display. The value is written only on the terminal's alternate screen, which is wiped and left on
 * acknowledgement, on timeout and on a closed terminal, so it does not stay in scrollback.
 */
export async function showOnce(
  confirmation: Confirmed,
  ports: ConfirmPorts,
  render: (write: (text: string) => void) => void,
): Promise<"acknowledged" | "timed_out" | "closed"> {
  if (!confirmed.has(confirmation)) throw new NotConfirmedError()
  confirmed.delete(confirmation)

  ports.io.write(ALT_SCREEN_ON)
  try {
    render((text) => ports.io.write(text))
    ports.io.write("\r\n\r\nPress Enter when you are done; the screen is then cleared.\r\n")
    const acknowledged = await lineWithin(ports, DISPLAY_WINDOW_MS)
    return acknowledged === "late" ? "timed_out" : acknowledged === null ? "closed" : "acknowledged"
  } finally {
    ports.io.write(ALT_SCREEN_WIPE_AND_LEAVE)
  }
}
