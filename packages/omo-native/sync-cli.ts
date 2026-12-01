import { createInterface } from "node:readline/promises"

import { type CeremonyClock, enableSync, joinAccount } from "../memory-core/src/sync/account/index.ts"
import { createPhraseGenesisBridge } from "../memory-core/src/sync/genesis/phrase-bridge.ts"
import { type PhraseGate, readServiceFloor } from "../memory-core/src/sync/genesis/phrase-gate.ts"
import {
  agentMarkerSet,
  controllingTerminalAvailable,
  lazyTerminalSurface,
  openControllingTerminal,
  type PhraseTerminal,
} from "./sync-phrase-tty"
import type { Command } from "commander"

import { type SyncContext, signedInSyncContext } from "./sync-context"
import { approve, spacedCode } from "./sync-approve-cli"
import {
  CREATION_UNAVAILABLE,
  phraseCreationGuidance,
  RUN_IT_YOURSELF,
  updateDeviceFirst,
} from "./sync-creation-guidance"
import { readEngineSyncStatus } from "../omo-senpi/src/components/omo-sdk/account/engine-sync-read"
import type { EngineSyncRead } from "../omo-senpi/src/components/omo-sdk/sync-types"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import { recover, recoverRefused } from "./sync-recover-cli"
import { syncStatusLines } from "./sync-status-cli"
import type { AccountMembers } from "../memory-core/src/sync/account/device-membership.ts"
import { listOwnership, setAsideOwnership, useOwnership } from "./sync-ownership-cli"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout.ts"
import { classifyTerminal, type Refused } from "../omo-senpi/src/components/omo-sdk/terminal-check/check"
import { TERMINAL_HOSTS } from "../omo-senpi/src/components/omo-sdk/terminal-check/hosts"
import { realTerminalPorts } from "../omo-senpi/src/components/omo-sdk/terminal-check/os/index"
import type { TerminalPorts } from "../omo-senpi/src/components/omo-sdk/terminal-check/ports"
import { heldForShippedVerb } from "./terminal-hold"
import {
  createSyncCore,
  deviceRetiring,
  deviceOwnership,
  type OwnershipPort,
  type SyncCorePorts,
  type TerminalAdmission,
} from "./sdk-sync-core"
import { deviceEnable, systemClock } from "./sdk-sync-enable"
import { deviceRecovery } from "./sdk-sync-recover"
import { deviceApprove } from "./sdk-sync-approve"
import { deviceKeptBack } from "./sdk-sync-kept-back"

export const EXIT_UNSUPPORTED_HERE = 2

export interface SyncCommandDependencies {
  readonly context: () => Promise<SyncContext>
  readonly clock: CeremonyClock
  readonly output: (line: string) => void
  readonly error: (line: string) => void
  readonly confirm: (question: string) => Promise<boolean>
  readonly interactive: boolean
  /** The environment the agent, CI and terminal refusal markers are read from. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Opens the controlling terminal; null when there is none. Words never go anywhere else. */
  readonly terminal?: () => PhraseTerminal | null
  readonly terminalAvailable?: () => boolean
  /** What the terminal check behind the person-only verbs reads (terminal-check/ports.ts); this process's by default. */
  readonly terminalPorts?: () => TerminalPorts
  /** The platform the rollout hold is read for (terminal-hold.ts); this process's by default. */
  readonly platform?: NodeJS.Platform
  /**
   * The service floor reader; tests inject one. Absent, the gate reads the service's own `accepts_phrase_keys`
   * fresh for every creation through the operation's signed-in chain, and any failure refuses (#13631).
   */
  readonly phraseFloor?: PhraseGate["serviceFloor"]
  /** Reads the running engine's sync state for `omo sync status`; this machine's operator socket by default. */
  readonly engineStatus?: () => Promise<EngineSyncRead>
  /** The memories waiting for an account choice; this device's memory root by default. */
  readonly ownership?: OwnershipPort
  /** The memory files kept back by their name for `omo sync status` (#15912); this device's memory root by default. */
  readonly keptBack?: SyncCorePorts["keptBack"]
  /** The account's members for `omo sync status` (#15647); the chain walk from this device's pin by default. */
  readonly members?: AccountMembers
}

const CANCELLED = "Turning on memory sync was cancelled. Nothing was saved."

// Review L9: an enrollment or rotation also holds this lock, so the line must not say "turning on sync".
const RECOVERY_CEREMONY_RUNNING =
  "Another OmO window or terminal on this device is in the middle of a recovery setup. Finish or cancel it there, then run `omo sync enable` again."

// A ceremony pinned a different memory root than this device held before its keys were discarded (#12280).
const ROOT_CHANGED_JOINED =
  "This account's memory history changed since this device last joined. If you did not reset memory sync, stop and check your devices."
const ROOT_CHANGED_CREATED = "This device started a new memory history for this account."
// The ceremony pinned, but the retired pins could not be read, so a changed history cannot be ruled out (#12382).
const rootCheckSkipped = (reason: string): string =>
  `This device could not check whether this account's memory history changed (${reason}). If you did not reset memory sync, check your devices.`

const ROOT_UNCHECKED_REASON = {
  permission_denied: "its records could not be read: permission denied",
  read_failed: "its records could not be read",
} as const

// `omo sync enable` renders sync.enable (#14957). It asks the person nothing on this device (the code is compared on
// the approving one); under an agent marker or with no admitted terminal it refuses before the join request (the
// security owner's ruling on #15559's stack).
const ENABLE_ELSEWHERE = "Or turn memory sync on in the OmO desktop app."

// B11 (security owner's ruling): under an agent session marker or with no controlling terminal the verb refuses before
// the signed-in context is read, so no join request is opened and nothing is written.
const enableRefused = (dependencies: SyncCommandDependencies): boolean => {
  const env = dependencies.env ?? process.env
  if (!agentMarkerSet(env) && (dependencies.terminalAvailable ?? controllingTerminalAvailable)()) return false
  dependencies.error(RUN_IT_YOURSELF)
  dependencies.error(ENABLE_ELSEWHERE)
  return true
}

async function enable(dependencies: SyncCommandDependencies): Promise<number> {
  if (enableRefused(dependencies)) return EXIT_UNSUPPORTED_HERE
  let joining = false
  const answer = await syncCore(dependencies).enable({
    confirm: async () => true,
    onCode: async (code) => {
      if (!joining) {
        joining = true
        dependencies.output(
          "Approve this device from a device that already syncs: run `omo sync approve` there, or use the desktop app. Waiting...",
        )
      }
      dependencies.output(`Check that both screens show ${spacedCode(code)}.`)
    },
  })
  if (answer.kind === "ok") {
    dependencies.output(
      joining ? "This device joined your memory. Memory sync is on." : "Memory sync is on for this device.",
    )
    const { history, check_reason } = answer.value
    if (history === "created") dependencies.error(ROOT_CHANGED_CREATED)
    if (history === "changed") dependencies.error(ROOT_CHANGED_JOINED)
    if (history === "unchecked")
      dependencies.error(rootCheckSkipped(ROOT_UNCHECKED_REASON[check_reason ?? "read_failed"]))
    return 0
  }
  const { code, message, details } = answer.error
  const reason = details?.["reason"]
  switch (code) {
    case "sender_not_allowed":
      dependencies.error(RUN_IT_YOURSELF)
      dependencies.error(ENABLE_ELSEWHERE)
      return EXIT_UNSUPPORTED_HERE
    case "cancelled":
      if (reason === "notice_not_confirmed") {
        dependencies.error("The notice was not confirmed, so nothing changed. Run the command again to read it.")
        return EXIT_UNSUPPORTED_HERE
      }
      dependencies.error(CANCELLED)
      return 1
    case "conflict":
      if (reason === "ceremony_in_progress") {
        dependencies.error(RECOVERY_CEREMONY_RUNNING)
        return 1
      }
      if (reason === "phrase_unavailable") {
        const devices = details?.["devices"]
        if (Array.isArray(devices) && devices.length > 0)
          for (const label of devices) dependencies.error(updateDeviceFirst(String(label)))
        else
          dependencies.error(phraseCreationGuidance[details?.["phrase_reason"] as keyof typeof phraseCreationGuidance])
        return EXIT_UNSUPPORTED_HERE
      }
      dependencies.error(CREATION_UNAVAILABLE)
      return EXIT_UNSUPPORTED_HERE
    case "approval_expired":
      dependencies.error("The request expired before another device approved it. Run `omo sync enable` again.")
      return 1
    case "approval_denied":
      dependencies.error(`${message} Run \`omo sync enable\` again.`)
      return 1
    default:
      dependencies.error(message)
      return 1
  }
}

// The CLI keeps a shipped verb's behaviour where security design 10 holds it (terminal-hold.ts, the one hold every
// person-only verb shares, as the LEAD ruled for `omo sync ownership use`): a held refusal, never under an agent marker,
// admits as today; an SDK root gets the 5.2 check alone. The hold and its notice end in the change that lists the first
// host (#15604, #15644). Until then every held terminal is named, in one line.
const STRICTER_CHECK_PENDING =
  "Note: this terminal is not yet checked as strictly as OmO will check it; it is allowed as before."
const heldTerminal =
  (
    ports: () => TerminalPorts | Promise<TerminalPorts>,
    env: Readonly<Record<string, string | undefined>>,
    notice: (line: string) => void,
    platform: NodeJS.Platform,
  ) =>
  async (): Promise<TerminalAdmission> => {
    const terminal = await classifyTerminal(await ports(), TERMINAL_HOSTS)
    if (terminal.admitted) return { admitted: true }
    if (heldForShippedVerb(terminal, env, platform) !== "today") return terminal
    notice(STRICTER_CHECK_PENDING)
    return { admitted: true }
  }

const syncPorts = (dependencies: SyncCommandDependencies): SyncCorePorts => {
  const env = dependencies.env ?? process.env
  const memoryRoot = resolveMemoryRoot({ ...env }, process.cwd())
  const ownership = dependencies.ownership ?? deviceOwnership(memoryRoot)
  return {
    context: dependencies.context,
    engineStatus: dependencies.engineStatus ?? (() => readEngineSyncStatus(env, canonicalAgentDir({ ...env }))),
    keptBack: dependencies.keptBack ?? deviceKeptBack(memoryRoot, ownership.repoAt),
    ownership,
    cwd: process.cwd(),
    retiring: deviceRetiring(env, process.cwd()),
    terminal: heldTerminal(
      dependencies.terminalPorts ?? (() => realTerminalPorts(env)),
      env,
      dependencies.error,
      dependencies.platform ?? process.platform,
    ),
    recovery: deviceRecovery(dependencies.terminal ?? openControllingTerminal),
    ...(dependencies.members === undefined ? {} : { members: dependencies.members }),
    enabling: deviceEnable({
      clock: dependencies.clock,
      open: dependencies.terminal ?? openControllingTerminal,
      notice: dependencies.error,
      ...(dependencies.phraseFloor === undefined ? {} : { phraseFloor: dependencies.phraseFloor }),
    }),
    approving: deviceApprove(dependencies.clock),
  }
}

const syncCore = (dependencies: SyncCommandDependencies) => createSyncCore(syncPorts(dependencies))

/** Renders one sync call's answer: a failure is its message on stderr and exit 1. */
async function rendered<T>(
  dependencies: SyncCommandDependencies,
  answer: Promise<
    | { readonly kind: "ok"; readonly value: T }
    | { readonly kind: "error"; readonly error: { readonly message: string } }
  >,
  render: (value: T) => void,
): Promise<void> {
  const result = await answer
  if (result.kind === "error") {
    dependencies.error(result.error.message)
    process.exitCode = 1
    return
  }
  render(result.value)
  process.exitCode = 0
}

const defaultDependencies = (): SyncCommandDependencies => ({
  context: () => signedInSyncContext({ env: process.env, cwd: process.cwd() }),
  clock: systemClock,
  output: (line) => console.log(line),
  error: (line) => console.error(line),
  confirm: async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim())
    } finally {
      prompt.close()
    }
  },
  interactive: process.stdin.isTTY === true,
})

export function configureSyncCommands(
  program: Command,
  dependencies: SyncCommandDependencies = defaultDependencies(),
): void {
  const sync = program.command("sync").description("End-to-end encrypted memory sync")
  sync
    .command("enable")
    .description("Turn memory sync on for this device, joining your memory if needed")
    .action(async () => {
      process.exitCode = await enable(dependencies)
    })
  sync
    .command("disable")
    .description("Turn memory sync off for this device only; memory on this device stays")
    .action(() =>
      rendered(dependencies, syncCore(dependencies).disable({}), () => {
        dependencies.output(
          "Memory sync is off for this device. Memory on this device stays as it is, and your other devices keep syncing.",
        )
        dependencies.output("Run `omo sync enable` to turn it on again.")
      }),
    )
  sync
    .command("status")
    .description("Show this device's memory sync state, the account's devices and the running engine")
    .option("--json", "print one JSON object")
    .action((options: { readonly json?: boolean }) =>
      rendered(dependencies, syncCore(dependencies).status({}), (report) => {
        if (options.json === true) dependencies.output(JSON.stringify(report))
        else for (const line of syncStatusLines(report)) dependencies.output(line)
      }),
    )
  sync
    .command("approve [id]")
    .description("Approve a device that is waiting to join, after comparing the code on both screens")
    .action(async (id: string | undefined) => {
      const ports = syncPorts(dependencies)
      process.exitCode = await approve(dependencies, createSyncCore(ports), id, ports.terminal)
    })
  const ownership = sync
    .command("ownership")
    .description("Choose what happens to memory sync cannot place in an account")
    .action(async () => {
      process.exitCode = await listOwnership(dependencies, syncCore(dependencies))
    })
  ownership
    .command("use")
    .description("Upload that memory to the signed-in account (asks first)")
    .option("--repo <path>", "the memory repository, when more than one waits")
    .action(async (options: { readonly repo?: string }) => {
      if (!dependencies.interactive) {
        dependencies.error("Using this memory with your account needs an interactive terminal, so you can confirm it.")
        process.exitCode = EXIT_UNSUPPORTED_HERE
        return
      }
      process.exitCode = await useOwnership(dependencies, syncCore(dependencies), options.repo)
    })
  ownership
    .command("set-aside")
    .description("Set that memory aside on this device; nothing is uploaded")
    .option("--repo <path>", "the memory repository, when more than one waits")
    .action(async (options: { readonly repo?: string }) => {
      process.exitCode = await setAsideOwnership(dependencies, syncCore(dependencies), options.repo)
    })
  sync
    .command("recover")
    .description("Recover memory after losing every device")
    .action(async () => {
      if (recoverRefused(dependencies)) {
        process.exitCode = EXIT_UNSUPPORTED_HERE
        return
      }
      process.exitCode = await recover(dependencies, syncCore(dependencies))
    })
}

export async function runSyncCommand(args: readonly string[]): Promise<void> {
  const { Command: Program } = await import("commander")
  const program = new Program("omo")
  configureSyncCommands(program)
  await program.parseAsync([...args], { from: "user" })
}
