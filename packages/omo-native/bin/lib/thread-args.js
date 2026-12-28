/**
 * The `omo thread` command-line contract: its exit codes and the one argv parser every subcommand
 * uses. Exit codes follow `omo daemon` (`daemon-args.js`): 2 usage, 3 nothing answering, 4 not
 * possible here; a refusal the gateway answered as data is 1 (its `error.code` is in the JSON).
 */

export const THREAD_EXIT = {
  ok: 0,
  refused: 1,
  usage: 2,
  unavailable: 3,
  unsupported: 4,
  failed: 5,
}

/**
 * Splits argv into positionals, boolean flags and value flags. An unknown `--flag`, a value flag
 * without its value, or a repeated value flag is a usage error, except a flag in `repeatable`, whose
 * values are collected in order as an array; `--` ends flag parsing, so a text that starts with `-`
 * can still be sent.
 */
export function parseArgs(args, { booleans = [], values = [], repeatable = [] } = {}) {
  const flags = new Set()
  const options = {}
  const positionals = []
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === "--") {
      positionals.push(...args.slice(index + 1))
      break
    }
    if (!argument.startsWith("--")) {
      positionals.push(argument)
      continue
    }
    if (booleans.includes(argument)) {
      flags.add(argument)
      continue
    }
    if (!values.includes(argument)) return { error: `unknown option '${argument}'` }
    const value = args[index + 1]
    if (value === undefined) return { error: `${argument} needs a value` }
    if (repeatable.includes(argument)) {
      options[argument] = [...(options[argument] ?? []), value]
      index += 1
      continue
    }
    if (Object.hasOwn(options, argument)) return { error: `${argument} was given twice` }
    options[argument] = value
    index += 1
  }
  return { flags, options, positionals }
}

/** The thread states `list --state` takes (omo-senpi `THREAD_STATES`). */
const THREAD_STATES = ["opening", "running", "idle", "inactive", "archived", "held", "unknown"]

/** Every `--state` value, comma-separated or repeated, in order and each once; undefined when the flag is absent. */
export function stateOption(options) {
  const raw = options["--state"]
  if (raw === undefined) return undefined
  return [...new Set(raw.flatMap((value) => value.split(",").map((state) => state.trim())))]
}

/** A non-negative integer flag value, or undefined when the flag is absent; NaN marks a bad value. */
export function integerOption(options, name) {
  const raw = options[name]
  if (raw === undefined) return undefined
  return /^\d+$/.test(raw) ? Number(raw) : Number.NaN
}

const INTEGER_FLAGS = ["--expected-turn", "--limit", "--max-bytes"]
const deliveries = ["auto", "steer", "follow_up"]
const CHOICE_FLAGS = { "--delivery": deliveries, "--mode": deliveries }

export function validateThreadArgs(name, command, parsed) {
  const [min, max] = command.arity
  const count = parsed.positionals.length
  if (count < min || count > max) return `expects ${min === max ? min : `${min}-${max}`} argument(s), got ${count}`
  for (const flag of INTEGER_FLAGS)
    if (Number.isNaN(integerOption(parsed.options, flag) ?? 0)) return `${flag} must be a non-negative integer`
  const unknownState = (stateOption(parsed.options) ?? []).find((state) => !THREAD_STATES.includes(state))
  if (unknownState !== undefined) return `--state must be one of ${THREAD_STATES.join(", ")}, got '${unknownState}'`
  for (const [flag, choices] of Object.entries(CHOICE_FLAGS)) {
    const value = parsed.options[flag]
    if (value !== undefined && !choices.includes(value))
      return `${flag} must be one of ${choices.join(", ")}, got '${value}'`
  }
  if (
    parsed.options["--delivery"] !== undefined &&
    parsed.options["--mode"] !== undefined &&
    parsed.options["--delivery"] !== parsed.options["--mode"]
  )
    return "--mode and --delivery must name the same delivery mode"
  if (name === "send" && parsed.positionals[1].trim() === "") return "<text> is empty"
  return undefined
}
