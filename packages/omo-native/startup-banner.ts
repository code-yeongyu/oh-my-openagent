import { launchOptions, shouldPrintCompiledBanner, trustLaunchKind } from "./compile-args"

// Tells the processes this start re-executes into that the banner is already on screen. The process that goes on to
// the engine takes it out of the environment, so an omo started from inside the session prints its own.
const STARTUP_BANNER_ENV = "OMO_STARTUP_BANNER_SHOWN"

// The engine's own first loading frame, so it takes the line over unchanged. The cursor returns to column 0: whatever
// writes next, the engine's indicator or an error, starts on this line instead of after it.
const LOADING_LINE = "\u001b[2m⠋ Loading OmO…\u001b[0m\r"

const ENGINE_ANSWERS = new Set(["--help", "-h", "--version", "-v"])

type StartupTerminal = { readonly stdin: boolean; readonly stdout: boolean; readonly stderr: boolean }

/**
 * Prints the banner, and the loading line of an interactive start, before the slow steps: unpacking the runtime, the
 * trust stage and the re-execs they need. A single bare word may be a command, and only running it tells, so that start
 * prints its banner once no command has answered.
 */
export function showStartupBanner(input: {
  readonly args: string[]
  readonly lines: readonly string[]
  readonly terminal: StartupTerminal
  readonly env: NodeJS.ProcessEnv
  readonly write: (text: string) => void
}): void {
  const { args, terminal, env } = input
  if (env[STARTUP_BANNER_ENV] !== undefined) return
  const first = args[0]
  if (first !== undefined && !first.startsWith("-") && !/\s/.test(first)) return
  if (trustLaunchKind(args) !== "long-lived" || !shouldPrintCompiledBanner(args, terminal.stderr)) return
  const loading = terminal.stdin && terminal.stdout && !launchOptions(args).some((option) => ENGINE_ANSWERS.has(option))
  input.write(`${input.lines.join("\n")}\n${loading ? LOADING_LINE : ""}`)
  env[STARTUP_BANNER_ENV] = "1"
}

/** Whether this start already printed its banner; forgets it, so nothing the engine starts inherits the answer. */
export function takeStartupBannerShown(env: NodeJS.ProcessEnv): boolean {
  const shown = env[STARTUP_BANNER_ENV] !== undefined
  delete env[STARTUP_BANNER_ENV]
  return shown
}
