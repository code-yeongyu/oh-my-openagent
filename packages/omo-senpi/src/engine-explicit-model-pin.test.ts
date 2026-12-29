import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import { withTelemetryOptOut } from "../scripts/qa/telemetry-opt-out-env.mjs"
import { testTempDir } from "../test-support/temp-dir"
import { awaitWithinTestBudget, resetTestDeadline } from "../../../test-support/test-deadline"

// omo#13243 under senpi's option B (senpi#8416): naming a model with `--model` does not pin it, and the configured
// chain may still answer, marked by a `model_switch` note. A launch pins its model only with `--no-model-fallback`,
// which omo passes wherever it means one model (the memory reflection child, which walks its own candidate list).
// This probes the packaged engine omo ships, started from its bin, against a provider whose first model fails with
// a fallback-eligible error and whose configured chain offers a healthy second model.
const PROVIDER = "omo-mock"
const PRIMARY = "claude-opus-5"
const FALLBACK = "mock-weak"
const PRIMARY_REF = `${PROVIDER}/${PRIMARY}`
const FALLBACK_ANSWER = "fallback model answered"

const requireFromHere = createRequire(import.meta.url)
const packageDir = dirname(requireFromHere.resolve("@code-yeongyu/senpi/package.json"))
const packaged = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
  bin: Record<string, string>
}
const mockProvider = join(import.meta.dir, "..", "scripts", "qa", "fallback-architect-mock-provider.ts")

type Launch = "default-model" | "explicit-model" | "pinned-model" | "pinned-no-extensions"

type SessionEntry = {
  readonly type?: string
  readonly reason?: string
  readonly provider?: string
  readonly modelId?: string
  readonly customType?: string
  readonly message?: { readonly role?: string; readonly provider?: string; readonly model?: string }
}

type Folders = { readonly root: string; readonly agentDir: string }

type RunResult = {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly entries: readonly SessionEntry[]
}

/** Everything the engine reads or writes: a fresh home for each launch, one agent folder for all of them. */
function engineEnvironment({ root, agentDir }: Folders): NodeJS.ProcessEnv {
  // The runner's own session, agent dirs and a pinned runner's NO_FALLBACK switch must not reach the probed engine.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(PI_|SENPI_|OMO_)/.test(key) && key !== "DBUS_SESSION_BUS_ADDRESS",
    ),
  )
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  return {
    ...withTelemetryOptOut(inherited),
    OMO_CODING_AGENT_DIR: agentDir,
    SENPI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    SENPI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    // Writing the compile cache takes longer than the turn and serves only later starts.
    NODE_DISABLE_COMPILE_CACHE: "1",
  }
}

/** Runs the packaged engine to its exit within the current budget; `reached` says how far a cut-off run had come. */
async function runEngine(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  what: string,
  reached: () => string,
): Promise<Omit<RunResult, "entries">> {
  const child = spawn(process.execPath, [join(packageDir, packaged.bin.senpi), ...args], {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")))
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
  // A spawn that fails emits 'error' and never 'exit'; settle on either so teardown never hangs.
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
    child.once("error", () => resolve(null))
  })
  try {
    return { code: await awaitWithinTestBudget(exited, `${what} to exit`), stdout, stderr }
  } catch (error) {
    throw new Error(`${(error as Error).message}; reached: ${reached()}; stderr: ${stderr.slice(-2_000) || "empty"}`)
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
  }
}

let agentDir = ""

/**
 * The first start in a new agent folder copies the whole engine into it. That is an install, not a print turn: as a part
 * of every test it let a busy macOS runner take up to 22 s for a turn of a fraction of a second (omo#17878).
 */
async function prepareEngine(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-model-pin-engine-")))
  agentDir = join(root, "agent")
  mkdirSync(agentDir)
  const help = await runEngine(
    ["--help"],
    { cwd: root, env: engineEnvironment({ root, agentDir }) },
    "the engine's first start in a new agent folder",
    () => (existsSync(join(agentDir, "runtime")) ? "its runtime folder exists" : "no runtime folder yet"),
  )
  expect(help.code, help.stderr).toBe(0)
}

/** The furthest step the session file shows. */
function reachedStage(entries: readonly SessionEntry[]): string {
  if (entries.length === 0) return "start, no session yet"
  const answers = assistantModels(entries)
  if (answers.length === 0) return "session open, no model has answered"
  if (answers.at(-1) !== PRIMARY_REF) return `answer from ${answers.at(-1)}, not exited`
  if (fallbackChanges(entries).length > 0) return "switch to the fallback model, no answer from it"
  return `${answers.length} failed answer(s) of the first model`
}

async function runPrintTurn(launch: Launch): Promise<RunResult> {
  const root = realpathSync(testTempDir("omo-model-pin-"))
  const cwd = join(root, "project")
  const sessionDir = join(root, "sessions")
  for (const dir of [cwd, sessionDir]) mkdirSync(dir)
  // The mock ends every non-fallback model's turn with "Request timed out.", a transient error the retry engine
  // answers with the configured chain.
  writeFileSync(join(cwd, "mock-script.json"), `${JSON.stringify({ primaryOutcome: "transient" })}\n`)
  writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [cwd]: true })}\n`)
  writeFileSync(
    join(agentDir, "settings.json"),
    `${JSON.stringify(
      {
        ...(launch === "default-model" ? { defaultProvider: PROVIDER, defaultModel: PRIMARY } : {}),
        retry: {
          enabled: true,
          maxRetries: 1,
          baseDelayMs: 1,
          modelFallback: true,
          fallbackChains: { [PRIMARY_REF]: [`${PROVIDER}/${FALLBACK}`] },
        },
      },
      null,
      2,
    )}\n`,
  )
  const modelArgs = launch === "default-model" ? [] : ["--provider", PROVIDER, "--model", PRIMARY]
  const pinArgs =
    launch === "pinned-model"
      ? ["--no-model-fallback"]
      : launch === "pinned-no-extensions"
        ? ["--no-extensions", "--no-model-fallback"]
        : []
  const run = await runEngine(
    ["-e", mockProvider, "-p", ...pinArgs, ...modelArgs, "--session-dir", sessionDir, "say hello"],
    { cwd, env: engineEnvironment({ root, agentDir }) },
    `the ${launch} print turn`,
    () => reachedStage(readSessionEntries(sessionDir)),
  )
  return { ...run, entries: readSessionEntries(sessionDir) }
}

function readSessionEntries(sessionDir: string): SessionEntry[] {
  const entries: SessionEntry[] = []
  for (const entry of readdirSync(sessionDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
    // Behind the last line break stands nothing, or a line that a cut-off engine was still writing.
    for (const line of readFileSync(join(entry.parentPath, entry.name), "utf8").split("\n").slice(0, -1)) {
      entries.push(JSON.parse(line) as SessionEntry)
    }
  }
  return entries
}

function assistantModels(entries: readonly SessionEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
    .map((entry) => `${entry.message?.provider}/${entry.message?.model}`)
}

function fallbackChanges(entries: readonly SessionEntry[]): SessionEntry[] {
  return entries.filter((entry) => entry.type === "model_change" && entry.reason === "fallback")
}

function switchMarkers(entries: readonly SessionEntry[]): SessionEntry[] {
  return entries.filter((entry) => entry.type === "custom_message" && entry.customType === "model_switch")
}

function expectFallbackAnswered(run: RunResult): void {
  expect(fallbackChanges(run.entries).map((entry) => `${entry.provider}/${entry.modelId}`)).toEqual([
    `${PROVIDER}/${FALLBACK}`,
  ])
  expect(assistantModels(run.entries)).toContain(PRIMARY_REF)
  expect(assistantModels(run.entries).at(-1)).toBe(`${PROVIDER}/${FALLBACK}`)
  expect(run.stdout).toContain(FALLBACK_ANSWER)
  expect(run.code).toBe(0)
  expect(switchMarkers(run.entries)).toHaveLength(1)
}

// The pinned turn ends on the named model's own error. senpi 2026.12.8 reports it as the provider's generic text
// ("Request timed out."); a typed pinned failure naming the model is code-yeongyu/senpi#8455.
function expectPinnedFailure(run: RunResult): void {
  expect(fallbackChanges(run.entries)).toEqual([])
  expect(switchMarkers(run.entries)).toEqual([])
  expect(assistantModels(run.entries).length).toBeGreaterThan(0)
  expect(new Set(assistantModels(run.entries))).toEqual(new Set([PRIMARY_REF]))
  expect(run.stdout).not.toContain(FALLBACK_ANSWER)
  expect(run.code).toBe(1)
  expect(run.stderr).toContain("Request timed out.")
}

describe.skipIf(process.platform === "win32")("packaged senpi engine: a model pin is opt-in", () => {
  beforeAll(async () => {
    resetTestDeadline()
    await prepareEngine()
  })
  afterAll(() => rmSync(dirname(agentDir), { recursive: true, force: true }))

  it("#given a launch that names its model without --no-model-fallback #when that model fails with a fallback-eligible error #then the chain may answer and the model reads a switch note", async () => {
    expectFallbackAnswered(await runPrintTurn("explicit-model"))
  })

  it("#given a launch that names its model with --no-model-fallback #when that model fails #then the turn ends on it and no other model answers", async () => {
    expectPinnedFailure(await runPrintTurn("pinned-model"))
  })

  it("#given the pinned launch under --no-extensions, as the reflection child starts #when that model fails #then the pin still holds", async () => {
    expectPinnedFailure(await runPrintTurn("pinned-no-extensions"))
  })

  it("#given a launch on the default model with the same chain #when that model fails #then the chain answers, every turn records its own model and the model reads a switch note", async () => {
    expectFallbackAnswered(await runPrintTurn("default-model"))
  })
})
