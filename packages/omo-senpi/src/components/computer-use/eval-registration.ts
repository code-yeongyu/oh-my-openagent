import type { StopLift } from "@oh-my-opencode/omo-computer-sdk"
import {
  COMPUTER_COMMAND_USAGE,
  COMPUTER_SKILL_NAME,
  type ComputerHostContext,
  type ComputerSettings,
} from "@oh-my-opencode/senpi-desktop-tool/registration"

import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { type ContributedSkill, contributeSkill, packagedSkillPath } from "../bundled-skills/contributed-skill"
import { isOmoNativeTelemetryEnabled } from "../telemetry/omo-native-session"
import {
  type ComputerEvalAdmission,
  type ComputerEvalAdmissionProvider,
  type ComputerEvalBindingHost,
  registerComputerEvalBinding,
} from "./eval-binding"
import type { ComputerEvalRuntime } from "./eval-engine"
import { PERMISSION_FLAG } from "./permission-rules"
import { type ComputerLifecycleSource, skillStatusLine } from "./registration-support"
import type { ComputerUseRuntimeModule } from "./runtime-loader"

/** What `/computer on` adds about the stop key. */
const LIFTED: Readonly<Record<StopLift, string>> = {
  none: "",
  lifted:
    "\nYou stopped computer use with the stop key, and that is over now. The agent asks again for what you had allowed.",
  stands:
    "\nStill stopped: the stop key was pressed while a call was running, or just now. Run /computer on again to take that back.",
}

export interface ComputerEvalRegistration {
  /** Runs one `/computer` subcommand and returns the text for the user. */
  command(args: string): Promise<string>
}

/**
 * The reference of the binding's helpers: beside the bundle in a package, else in the source tree. The `computer` tool
 * has a skill of its own under the same name.
 */
export function evalSkillPath(importerUrl: string = import.meta.url): string | undefined {
  return packagedSkillPath(["./computer-use/SKILL.md", "../../../skills/computer-use/SKILL.md"], importerUrl)
}

/** Whether Senpi replaced the transcript. A rejected compaction reports the same event and changed nothing. */
function isAcceptedCompaction(event: unknown): boolean {
  return typeof event === "object" && event !== null && "accepted" in event && event.accepted === true
}

/**
 * Whether a person wrote this in this session. What another session or a messenger delivers lifts no stop here, even
 * when a person is behind it.
 */
function isUserMessage(event: unknown): boolean {
  if (typeof event !== "object" || event === null || !("attribution" in event) || !("source" in event)) return false
  return event.attribution === "user" && event.source !== "session_control"
}

/** An admission the user refuses, or takes back while it is in use, also ends the work done under earlier ones. */
function endingWork(admit: ComputerEvalAdmissionProvider, endWork: () => void): ComputerEvalAdmissionProvider {
  return async (name, input, scope) => {
    try {
      const admission = (await admit(name, input, scope)) as ComputerEvalAdmission | undefined
      const signal = admission?.signal
      // One without a release is no admission. The binding refuses it, so it must stay as it is.
      if (signal === undefined || typeof admission?.release !== "function") return admission
      if (signal.aborted) endWork()
      signal.addEventListener("abort", endWork, { once: true })
      return {
        signal,
        release() {
          signal.removeEventListener("abort", endWork)
          return admission.release()
        },
      }
    } catch (error) {
      endWork()
      throw error
    }
  }
}

/**
 * One stop for the whole process: a stop ends every session's engine in it, a resume lifts it for all, and a
 * session opened while stopped is stopped. Only the user's resume clears it.
 */
let stopped = false
/** How often the user said stop. */
let stops = 0
/** Ends every live session's engine in this process; a session that closes leaves. */
const sessionEngines = new Set<() => Promise<void>>()

/**
 * Computer use as an eval binding: no tool is registered, and nothing is loaded or started before the first call.
 */
export function registerComputerEval(options: {
  readonly pi: SenpiExtensionAPI
  readonly host: ComputerEvalBindingHost
  readonly settings: ComputerSettings
  readonly loadRuntime: () => Promise<ComputerUseRuntimeModule>
  readonly admission: ComputerEvalAdmissionProvider | undefined
  readonly lifecycle: ComputerLifecycleSource
  readonly log: Pick<ComponentLogger, "warn">
  /** Where `disabled_skills` is read from. */
  readonly env: Record<string, string | undefined>
}): ComputerEvalRegistration {
  const { pi, settings } = options
  let context: ComputerHostContext | undefined
  let on = true
  let offs = 0
  let runtime: ComputerEvalRuntime | undefined
  const closeEngine = async (): Promise<void> => {
    await runtime?.close()
  }

  /** The session's end clears its context, and its last engine may still have something to say. */
  let ui: ComputerHostContext["ui"]
  function warnUser(message: string): void {
    if (ui?.notify) ui.notify(message, "warning")
    else process.stderr.write(`${message}\n`)
  }

  const load = async (): Promise<ComputerEvalRuntime> => {
    const module = await options.loadRuntime()
    runtime ??= module.createComputerEvalRuntime(settings, {
      model: () => context?.model,
      warnUser,
      log: options.log,
      permissions: pi,
      context: () => context,
      telemetry: () => isOmoNativeTelemetryEnabled({}, context, options.env),
    })
    return runtime
  }

  registerComputerEvalBinding(
    options.host,
    { load },
    () => context,
    () => on && !stopped && `${stops}.${offs}`,
    options.admission && endingWork(options.admission, () => void runtime?.endWork()),
  )

  let skill: ContributedSkill | undefined
  const skillPath = evalSkillPath()
  if (skillPath === undefined) {
    options.log.warn("The skill of the computer binding is missing from this package. The binding works without it.")
  } else {
    contributeSkill({ pi, name: COMPUTER_SKILL_NAME, path: () => skillPath, env: options.env }, (resolved) => {
      skill = resolved
    })
  }

  pi.on("session_start", (_event, eventContext) => {
    // Senpi's own flag, registered here as well because an extension reads no other. At load it would show twice in
    // --help; by now the command line is parsed, and both read the one value.
    pi.registerFlag(PERMISSION_FLAG, { type: "string" })
    on = true
    sessionEngines.add(closeEngine)
    context = eventContext as ComputerHostContext
    ui = context.ui
  })
  pi.on("session_compact", (event) => {
    if (isAcceptedCompaction(event)) runtime?.contextCompacted()
  })
  pi.on("input", (event) => {
    if (isUserMessage(event)) void runtime?.userMessage()
  })
  options.lifecycle.onRunEnd(async () => runtime?.endWork())
  options.lifecycle.onClose(async () => {
    sessionEngines.delete(closeEngine)
    context = undefined
    await closeEngine()
  })

  function status(): string {
    const pid = runtime?.enginePid()
    return [
      `Computer use: ${stopped ? "stopped (/computer resume)" : on ? "on" : "off"}`,
      `engine: ${pid === undefined ? "not started" : `running (pid ${pid})`} (${settings.enginePath ?? "omo's own"})`,
    ]
      .join("\n")
      .concat(skillStatusLine(skill))
  }

  /** Asks the engine, or starts one for the question alone, so it is only for the user who wants to know. */
  async function missing(): Promise<string> {
    const { problems } = await (await load()).diagnose(new AbortController().signal)
    if (problems.length === 0) return "missing: nothing found"
    const lines = problems.map(({ message, action, settingsUrl }) =>
      [`- ${message} ${action}`, settingsUrl].filter((part) => part !== undefined).join("\n  "),
    )
    return ["missing:", ...lines].join("\n")
  }

  return {
    async command(args) {
      switch (args.trim().toLowerCase() || "status") {
        case "on": {
          on = true
          const lift = (await runtime?.liftStop()) ?? "none"
          return `${status()}${LIFTED[lift]}`
        }
        case "off":
          on = false
          offs += 1
          await closeEngine()
          return status()
        case "stop":
          stopped = true
          stops += 1
          await Promise.all([...sessionEngines].map((close) => close()))
          return status()
        case "resume":
          stopped = false
          return status()
        case "status":
          return `${status()}\n${await missing()}`
        default:
          return COMPUTER_COMMAND_USAGE
      }
    },
  }
}
