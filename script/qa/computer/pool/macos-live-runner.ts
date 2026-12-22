// Runs the commands of the macOS live set one after another and records each. The self-test goes first, the console is
// asked for before every command, and the first miss of either ends the run: what did not run leaves no record.

import { closeSync, openSync, readFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"

import { transcriptPath, writeRecord } from "./macos-live-records.ts"
import { type Image, isRunName, RUNS, type RunName, SELF_TEST } from "./macos-live-set.ts"
import { selfTest } from "./macos-live-verdicts.ts"

/** The exit code of every command of the set whose login session does not hold the console. */
const OFF_CONSOLE_EXIT = 2
const LOAD_EVERY_MS = 5_000

export type SetRun = {
  readonly commands: Readonly<Record<RunName, readonly string[]>>
  readonly out: string
  readonly image: Image
  readonly sha: string
  /** Why this login session may not post input, or undefined when it may. */
  readonly offConsole: () => Promise<string | undefined>
  readonly limitMs?: (run: RunName) => number
}

/** The command's exit code, or null when it was still running at its limit and was ended. */
async function runOne(run: RunName, set: SetRun): Promise<number | null> {
  const log = openSync(transcriptPath(set.out, run), "w")
  const sample = (): number => loadavg()[0] ?? Number.NaN
  const load = [sample()]
  const sampler = setInterval(() => load.push(sample()), LOAD_EVERY_MS)
  const startedMs = Date.now()
  let isOverLimit = false
  let limit: ReturnType<typeof setTimeout> | undefined
  let exit: number
  try {
    const child = Bun.spawn([...set.commands[run]], { stdin: "ignore", stdout: log, stderr: log })
    limit = setTimeout(
      () => {
        isOverLimit = true
        child.kill("SIGKILL")
      },
      set.limitMs?.(run) ?? RUNS[run].limitMs,
    )
    exit = await child.exited
  } finally {
    clearTimeout(limit)
    clearInterval(sampler)
    closeSync(log)
  }
  load.push(sample())
  writeRecord(set.out, {
    run,
    image: set.image,
    sha: set.sha,
    startedMs,
    endedMs: Date.now(),
    exit: isOverLimit ? null : exit,
    cores: cpus().length,
    load,
  })
  return isOverLimit ? null : exit
}

/** Why the run ended early, or undefined when every command ran. */
export async function runSet(set: SetRun): Promise<string | undefined> {
  for (const run of Object.keys(RUNS).filter(isRunName)) {
    const cause = await set.offConsole()
    if (cause !== undefined) return `before ${run}: ${cause}`
    const exit = await runOne(run, set)
    const transcript = readFileSync(transcriptPath(set.out, run), "utf8")
    process.stdout.write(`=== ${run} exit=${exit ?? "limit"}\n${transcript}`)
    // What a killed command started is still on the desktop, so no later leg could be read.
    if (exit === null) return `${run} was still running at its limit`
    if (exit === OFF_CONSOLE_EXIT) return `${run} did not hold the console`
    if (run === SELF_TEST && (exit !== 0 || selfTest(transcript) !== undefined)) return "the sentinel self-test failed"
  }
  return undefined
}
