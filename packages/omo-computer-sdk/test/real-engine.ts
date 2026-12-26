import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { launchEngine, type LaunchOptions } from "../src/index.ts"

const repo = join(import.meta.dirname, "../../..")
const fixtures = join(repo, "crates/omo-computer-backend-fake/fixtures")

interface Desktop {
  /** The scripted desktop, a file of the fake backend's fixtures. */
  readonly scenario?: string
  /** Scenario keys to add to that file. */
  readonly extra?: object
}

/** The engine binary of this checkout. Cargo only rebuilds what changed. */
export function buildEngine(): string {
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
  { scenario = "two-displays-one-window.json", extra = {}, ...options }: Partial<LaunchOptions> & Desktop = {},
) {
  const root = await mkdtemp(join(tmpdir(), "omo-computer-sdk-"))
  const desktop = join(root, "scenario.json")
  await writeFile(
    desktop,
    JSON.stringify({ ...JSON.parse(await readFile(join(fixtures, scenario), "utf8")), ...extra }),
  )
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("OMO_COMPUTER_"))
  const engine = await launchEngine({
    command,
    env: {
      ...Object.fromEntries(inherited),
      OMO_COMPUTER_BACKEND: "fake",
      OMO_COMPUTER_FAKE_STOP_PATH: "live",
      OMO_COMPUTER_FAKE_SCENARIO: desktop,
      OMO_COMPUTER_RUNTIME_DIR: root,
    },
    stopPath: {},
    ...options,
  })
  return {
    engine,
    /** The input the scripted desktop received, in the corpus's own words. */
    async delivered(): Promise<string[]> {
      const sink = await readFile(join(root, `fake-sink-${engine.pid}.log`), "utf8")
      return sink.split("\n").flatMap((line) => {
        if (line.endsWith("button left down=true")) return ["click"]
        const text = / text (".*")$/.exec(line)?.[1]
        return text === undefined ? [] : [`text ${JSON.parse(text)}`]
      })
    },
    /** The audit log's own ID of every delivered input, in order. */
    async audited(): Promise<string[]> {
      const log = await readFile(join(root, "audit/computer/local/audit.jsonl"), "utf8")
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
