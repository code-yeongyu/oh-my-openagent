import type { ConsentFault, DeafReason, HostFault, PermissionFact } from "@oh-my-opencode/omo-computer-sdk"

import type { EngineAnswer } from "./engine-diagnosis"
import type { ComputerRules } from "./permission-rules"

/** What is wrong, and what the user does about it. The agent can do none of it. */
interface Advice {
  readonly message: string
  readonly action: string
}

export interface Problem extends Advice {
  readonly code: string
  /** Opens the pane of the system's settings that `action` names. */
  readonly settingsUrl?: string
}

/** Everything known to be missing. An empty list says that nothing was found, not that every app will work. */
export interface ComputerDiagnosis {
  readonly problems: readonly Problem[]
}

/** What this side knows without an engine. */
interface HostFacts {
  readonly rules: ComputerRules
  /** Whether the session has a screen to ask its user on. */
  readonly canAsk: boolean
  /** Where the user's own permission rules are. */
  readonly settingsFile: string
}

const NEW_ENGINE = "Run /computer off and then /computer on."
const UPDATE = "Run `omo update`. If computer.engine_path in omo.json names an engine of your own, check that path."
const NEW_FILE = `${NEW_ENGINE} omo then writes a new file. If it comes back, another program changes files in $XDG_RUNTIME_DIR, or in $TMPDIR on a Mac.`

const CONSENT: Readonly<Record<ConsentFault, Advice>> = {
  not_handed_over: {
    message: "omo could not pass your permissions to its engine, so the engine only looks and takes no input.",
    action:
      "Check that $XDG_RUNTIME_DIR, or $TMPDIR on a Mac, is a directory of yours with free space. On Windows input is not supported yet.",
  },
  no_runtime_directory: {
    message: "Your user has no private directory for running programs, so the engine only looks and takes no input.",
    action: "Start omo from a normal login, or set XDG_RUNTIME_DIR to a directory that only you can open.",
  },
  missing: { message: "The file with your permissions is gone, so the engine takes no input.", action: NEW_FILE },
  unreadable: { message: "The file with your permissions cannot be read.", action: NEW_FILE },
  linked: { message: "A link stands in place of the file with your permissions.", action: NEW_FILE },
  not_a_file: { message: "Something else stands in place of the file with your permissions.", action: NEW_FILE },
  foreign_owner: { message: "The file with your permissions belongs to another user.", action: NEW_FILE },
  open_to_others: { message: "Other users can open the file with your permissions.", action: NEW_FILE },
  too_large: { message: "The file with your permissions is far too large.", action: NEW_FILE },
  malformed: { message: "The file with your permissions is damaged.", action: NEW_FILE },
  tampered: { message: "The file with your permissions was changed by something other than omo.", action: NEW_FILE },
  unsupported: {
    message: "The engine cannot check the file with your permissions on this system, so it takes no input.",
    action: "There is nothing to set: input is not supported on this system yet.",
  },
}

const HELPERS_BESIDE_ENGINE = `${UPDATE} Both helpers belong in the engine's own directory.`

const HOST: Readonly<Record<HostFault, Advice>> = {
  capture_helper_missing: {
    message: "omo-computer-capture-helper is missing beside the engine, so there are no pictures of a whole display.",
    action: HELPERS_BESIDE_ENGINE,
  },
  presence_helper_missing: {
    message: "omo-computer-presence-helper is missing beside the engine, so it cannot use your screen for you.",
    action: HELPERS_BESIDE_ENGINE,
  },
  ax_answers_application: {
    message: "In this login session macOS names no windows to other programs, so no app can be read or used.",
    action: "Log out of this Mac and log in again. If that does not help, restart it.",
  },
}

const NO_STOP_KEY = "The stop key cannot be heard, and without it the engine takes no input."

const DEAF: Readonly<Record<DeafReason, Advice>> = {
  "secure-input-active": {
    message: `${NO_STOP_KEY} An app hides the keyboard from all others, as password fields do.`,
    action: "Close the password field, or quit the app that asks for the password.",
  },
  "portal-unavailable": {
    message: `${NO_STOP_KEY} This desktop offers no global shortcuts.`,
    action: "Use a desktop whose portal (xdg-desktop-portal) offers global shortcuts.",
  },
  "xi2-raw-unavailable": {
    message: `${NO_STOP_KEY} This X server does not pass on key presses.`,
    action: "Use an X server with the XInput 2 extension.",
  },
  "hook-install-failed": {
    message: `${NO_STOP_KEY} The system refused the listener.`,
    action: `On a Mac, turn omo on in System Settings > Privacy & Security > Accessibility. ${NEW_ENGINE}`,
  },
  "listener-parked": { message: `${NO_STOP_KEY} Its listener was lost several times.`, action: NEW_ENGINE },
}

const TURN_ON = "turn on omo-computer-engine or the app you started omo from"
const ACCESSIBILITY = `Open System Settings > Privacy & Security > Accessibility and ${TURN_ON}.`

interface Grant {
  readonly name: string
  readonly pane: string
}

const GRANTS: Readonly<Record<"accessibility" | "capture" | "input", Grant>> = {
  accessibility: { name: "read the windows of your apps", pane: ACCESSIBILITY },
  input: { name: "click and type", pane: ACCESSIBILITY },
  capture: {
    name: "take pictures of the screen",
    pane: `Open System Settings > Privacy & Security > Screen Recording, called Screen & System Audio Recording on newer systems, and ${TURN_ON}. Then quit and reopen that app.`,
  },
}

/** What the user does about an engine that did not answer, where that is not an update. */
const NO_ANSWER: Readonly<Record<string, string>> = {
  engine_busy: "Ask again when the agent's call is over.",
  engine_not_installed: "There is nothing to do: the first use downloads it.",
}

/** The entry of `table`, or a word for one that an engine of another release sent. */
function known<T>(table: Readonly<Record<string, T>>, key: string, unknown: T): T {
  return Object.hasOwn(table, key) ? (table[key] ?? unknown) : unknown
}

function unnamed(code: string): Advice {
  return { message: `The computer engine reports ${code}, which this omo does not know.`, action: UPDATE }
}

function grantProblems(name: string, { state, settingsUrl, needsRelaunch }: PermissionFact): Problem[] {
  const grant = known<Grant>(GRANTS, name, {
    name,
    pane: `Look for it in the system's privacy settings, and ${TURN_ON}.`,
  })
  const link = settingsUrl === null ? {} : { settingsUrl }
  switch (state) {
    case "Denied":
      return [
        { code: `${name}_denied`, message: `The system does not let omo ${grant.name}.`, action: grant.pane, ...link },
      ]
    case "Unknown": {
      const message = `The system does not say whether omo may ${grant.name}.`
      return [{ code: `${name}_unknown`, message, action: grant.pane, ...link }]
    }
    case "Granted": {
      if (!needsRelaunch) return []
      const message = `omo may ${grant.name}, but only after a new start.`
      return [
        { code: `${name}_needs_relaunch`, message, action: "Quit and reopen the app you started omo from.", ...link },
      ]
    }
    default:
      return state satisfies never
  }
}

function ruleProblems({ rules, canAsk, settingsFile }: HostFacts): Problem[] {
  return (["read", "exec"] as const).flatMap((tier): Problem[] => {
    const rule = `computer:${tier}`
    const what = tier === "read" ? "look at the desktop" : "click, type and open apps"
    switch (rules[tier]) {
      case "allow":
        return []
      case "deny": {
        const message = `Your permission rules do not let the agent ${what}.`
        const action = `Change the rule for ${rule} under "permission" in ${settingsFile}, in the settings of this project, or in the --permission flag you started with.`
        return [{ code: `${tier}_denied`, message, action }]
      }
      case "ask": {
        if (canAsk) return []
        const message = `The agent has to ask you before it may ${what}, and this session has no screen to ask on.`
        return [{ code: `${tier}_cannot_be_asked`, message, action: `Start it with --permission ${rule}=allow.` }]
      }
      default:
        return rules[tier] satisfies never
    }
  })
}

function engineProblems(answer: EngineAnswer): Problem[] {
  if ("refusal" in answer) {
    const { code, message } = answer.refusal
    return [{ code, message, action: known(NO_ANSWER, code, UPDATE) }]
  }
  const { permissions, consentFault, hostFaults, deafness, isStopped } = answer.facts
  const problems = Object.entries(permissions).flatMap(([name, fact]) => grantProblems(name, fact))
  if (consentFault !== null)
    problems.push({ code: consentFault, ...known(CONSENT, consentFault, unnamed(consentFault)) })
  for (const fault of hostFaults) problems.push({ code: fault, ...known(HOST, fault, unnamed(fault)) })
  if (isStopped) {
    const message = "Computer use was stopped on this computer with the stop key."
    problems.push({
      code: "stop_key_pressed",
      message,
      action: "This release has no command that takes the stop back.",
    })
  }
  if (deafness === "unknown") problems.push({ code: "stop_key_unheard", message: NO_STOP_KEY, action: NEW_ENGINE })
  else if (deafness !== null) problems.push({ code: deafness, ...known(DEAF, deafness, unnamed(deafness)) })
  return problems
}

/** Everything the host and the engine know to be missing, the user's own rules first. */
export function diagnosisOf(host: HostFacts, engine: EngineAnswer): ComputerDiagnosis {
  return { problems: [...ruleProblems(host), ...engineProblems(engine)] }
}
