import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { watch } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { launchEngine, type LaunchOptions } from "../src/index.ts"

const repo = join(import.meta.dirname, "../../..")
const heldEngine = join(import.meta.dirname, "fixtures/held-engine.mjs")
const silentEngine = join(import.meta.dirname, "fixtures/silent-engine.mjs")
const fixtures = join(repo, "crates/omo-computer-backend-fake/fixtures")

/** Where the run's setup says what it built. */
export const BUILT_ENGINE = "SDK_TEST_ENGINE"

interface Desktop {
  /** The scripted desktop, a file of the fake backend's fixtures. */
  readonly scenario?: string
  /** Scenario keys to add to that file. */
  readonly extra?: object
  /** The runtime directory of an earlier engine, whose reservations this one must respect. */
  readonly sharedWith?: string
  /** The reply to the request with this text reaches the host only after it was cancelled. */
  readonly heldUntilCancel?: string
  /** The desktop gets the request with this text and its reply never arrives, because it is swallowed or the engine dies. */
  readonly loses?: { readonly text: string; readonly fault: "mute" | "die" }
}

/**
 * The engine binary of this checkout. A whole run builds it once before its first test: a build on macOS replaces the
 * file even when nothing changed, and an engine another test starts at that moment is not there.
 */
export function buildEngine(): string {
  const built = process.env[BUILT_ENGINE]
  if (built) return built
  const messages = execFileSync(
    "cargo",
    ["build", "--locked", "--quiet", "-p", "omo-computer-engine", "--message-format=json"],
    { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
  const binary = messages
    .split("\n")
    .filter(Boolean)
    .map((line): { executable?: string | null } => JSON.parse(line))
    .findLast(({ executable }) => executable)?.executable
  if (!binary) throw new Error("cargo named no engine binary")
  return binary
}

/** The engine process on its scripted desktop, with every file it writes under one directory. */
export async function realEngine(
  command: string,
  {
    scenario = "two-displays-one-window.json",
    extra = {},
    sharedWith,
    heldUntilCancel,
    loses,
    env,
    ...options
  }: Partial<LaunchOptions> & Desktop = {},
) {
  const root = await mkdtemp(join(tmpdir(), "omo-computer-sdk-"))
  const desktop = join(root, "scenario.json")
  await writeFile(
    desktop,
    JSON.stringify({ ...JSON.parse(await readFile(join(fixtures, scenario), "utf8")), ...extra }),
  )
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("OMO_COMPUTER_"))
  const lost = Promise.withResolvers<undefined>()
  const watcher = watch(root, (_event, file) => {
    if (file === "lost") lost.resolve(undefined)
  })
  const wrapped = heldUntilCancel === undefined ? undefined : [heldEngine, command, heldUntilCancel]
  const args = loses === undefined ? wrapped : [silentEngine, command, loses.text, loses.fault]
  const engine = await launchEngine({
    ...(args === undefined ? { command } : { command: process.execPath, args }),
    env: {
      ...Object.fromEntries(inherited),
      OMO_COMPUTER_BACKEND: "fake",
      OMO_COMPUTER_FAKE_STOP_PATH: "live",
      OMO_COMPUTER_FAKE_SCENARIO: desktop,
      OMO_COMPUTER_RUNTIME_DIR: sharedWith ?? root,
      ...env,
    },
    stopPath: {},
    ...options,
  })
  const pid = args === undefined ? engine.pid : Number(await readFile(join(root, "engine.pid"), "utf8"))
  const sinkName = `fake-sink-${pid}.log`
  const effects = async () => (await readFile(join(root, sinkName), "utf8")).split("\n").filter(Boolean)
  return {
    engine,
    pid,
    root,
    /** Everything the scripted desktop saw, one line per effect. */
    effects,
    /** Resolves once the desktop saw this line. */
    async seen(line: string): Promise<void> {
      // The file itself: on macOS the watch of a directory begins later than it returns and misses what comes between.
      const changes = watch(join(root, sinkName))
      try {
        const written = () => once(changes, "change")
        for (let next = written(); !(await effects()).includes(line); next = written()) await next
      } finally {
        changes.close()
      }
    },
    /** Resolves once the desktop has the input whose reply is lost, or the engine is gone. */
    lost: Promise.race([lost.promise, engine.exited]).finally(() => watcher.close()),
    /** The input the scripted desktop received, in the corpus's own words. */
    async delivered(): Promise<string[]> {
      return (await effects()).flatMap((line) => {
        if (line.endsWith("button left down=true")) return ["click"]
        if (line.startsWith("open_app ") || line.startsWith("ax_")) return [line]
        const key = / key (".*") down=true$/.exec(line)?.[1]
        if (key !== undefined) return [`key ${JSON.parse(key)}`]
        const text = / text (".*")$/.exec(line)?.[1]
        return text === undefined ? [] : [`text ${JSON.parse(text)}`]
      })
    },
    /** Every pointer event the scripted desktop received, as its log words it. */
    async pointed(): Promise<string[]> {
      const sink = await readFile(join(root, `fake-sink-${pid}.log`), "utf8")
      return [...sink.matchAll(/^post_input \S+ \S+ ((?:pointer_move|button|scroll) .*)$/gm)].map(
        ([, event = ""]) => event,
      )
    },
    /** The audit log's own ID of every delivered input, in order. */
    async audited(): Promise<string[]> {
      // The engine opens it at its first effect.
      const log = await readFile(join(root, "audit/computer/local/audit.jsonl"), "utf8").catch((error) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
      return log
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter(({ status }) => status === "success")
        .map(({ lineHash }) => lineHash)
    },
    async dispose() {
      await engine.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** The windows a session of this runtime directory holds, as the files other sessions read. */
export async function windowsReserved(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true })
  return files.filter((file) => basename(dirname(file)) === "windows").map((file) => basename(file))
}

export function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) throw new Error("The engine has no process ID")
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false
    throw error
  }
}
