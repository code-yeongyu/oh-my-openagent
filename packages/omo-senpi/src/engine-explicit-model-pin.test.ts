import { spawn } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { describe, expect, it } from "bun:test"

import { withTelemetryOptOut } from "../scripts/qa/telemetry-opt-out-env.mjs"
import { testTempDir } from "../test-support/temp-dir"
import { awaitWithinTestBudget } from "../../../test-support/test-deadline"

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

type RunResult = {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly entries: readonly SessionEntry[]
}

async function runPrintTurn(launch: Launch): Promise<RunResult> {
  const root = realpathSync(testTempDir("omo-model-pin-"))
  const cwd = join(root, "project")
  const agentDir = join(root, "agent")
  const sessionDir = join(root, "sessions")
  const home = join(root, "home")
  for (const dir of [cwd, agentDir, sessionDir, home]) mkdirSync(dir, { recursive: true })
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
  // The runner's own session, agent dirs and a pinned runner's NO_FALLBACK switch must not reach the probed engine.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(PI_|SENPI_|OMO_)/.test(key) && key !== "DBUS_SESSION_BUS_ADDRESS",
    ),
  )
  const env: NodeJS.ProcessEnv = {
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
    SENPI_CODING_AGENT_SESSION_DIR: sessionDir,
  }
  const modelArgs = launch === "default-model" ? [] : ["--provider", PROVIDER, "--model", PRIMARY]
  const pinArgs =
    launch === "pinned-model"
      ? ["--no-model-fallback"]
      : launch === "pinned-no-extensions"
        ? ["--no-extensions", "--no-model-fallback"]
        : []
  const child = spawn(
    process.execPath,
    [
      join(packageDir, packaged.bin.senpi),
      "-e",
      mockProvider,
      "-p",
      ...pinArgs,
      ...modelArgs,
      "--session-dir",
      sessionDir,
      "say hello",
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  )
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")))
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
  // A spawn that fails emits 'error' and never 'exit'; settle on either so teardown never hangs.
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
    child.once("error", () => resolve(null))
  })
  let code: number | null
  try {
    code = await awaitWithinTestBudget(exited, `the ${launch} print turn to exit`)
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  return { code, stdout, stderr, entries: readSessionEntries(sessionDir) }
}

function readSessionEntries(sessionDir: string): SessionEntry[] {
  const entries: SessionEntry[] = []
  for (const entry of readdirSync(sessionDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
    for (const line of readFileSync(join(entry.parentPath, entry.name), "utf8").split("\n")) {
      if (line.trim() !== "") entries.push(JSON.parse(line) as SessionEntry)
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
