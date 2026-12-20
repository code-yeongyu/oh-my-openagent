#!/usr/bin/env bun
// Behavioural parity gate: drives the standalone binary and the npm launcher through the same
// scripted session, omo doctor and omo setup --dry-run in isolated sandboxes, then fails on any
// difference that is not an expected distribution line.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { finishParity } from "./omo-native-parity-cleanup.mjs"
import { downloadedCopy, parityCommand } from "./omo-native-parity-command.mjs"
import { parityProcesses } from "./omo-native-parity-processes.mjs"
import { checkFirstCommand } from "./omo-native-parity-first-command.mjs"
import { binaryOnlyFailures, compareRuns, normalizeText, PARITY_STEPS } from "./omo-native-parity-compare.mjs"
import { parityProviderSource } from "./omo-native-parity-provider.mjs"
import { withTelemetryOptOut } from "../../packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs"

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DAwMDAxMDAAAAR8QIDrWHbdwAAAABJRU5ErkJggg=="
const SESSION_BUDGET_MS = 240_000
const COMMAND_BUDGET_MS = 120_000

function scrubbedEnv(overrides) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(SENPI_|OMO_|PI_|CLAUDE_|ANTHROPIC_|OPENAI_)/.test(key)) continue
    if (/TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|API_KEY/i.test(key)) continue
    env[key] = value
  }
  return withTelemetryOptOut({
    ...env,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    OMO_SEND_ANONYMOUS_TELEMETRY: "0",
    ...overrides,
  })
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]]
    if (value === undefined) throw new Error(`missing value for ${flag}`)
    if (flag === "--binary") options.binary = resolve(value)
    else if (flag === "--npm-omo") options.npm = value
    else if (flag === "--evidence-dir") options.evidence = resolve(value)
    else throw new Error(`unknown flag ${flag}`)
  }
  if (!options.binary) {
    throw new Error(
      "usage: bun script/qa/omo-native-parity-smoke.mjs --binary <omo binary> [--npm-omo <omo launcher command>] [--evidence-dir <dir>]",
    )
  }
  return options
}

function sandbox(root, label) {
  const base = join(root, label)
  const dirs = {
    base,
    home: join(base, "home"),
    cwd: join(base, "project"),
    sessions: join(base, "sessions"),
    tmp: join(base, "tmp"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const agentDir = join(dirs.home, ".omo", "agent")
  mkdirSync(join(agentDir, "extensions"), { recursive: true })
  mkdirSync(join(agentDir, "omo-senpi", "omo-native"), { recursive: true })
  writeFileSync(join(agentDir, "omo-senpi", "omo-native", "onboarding-completed"), '{"version":1}\n')
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(dirs.cwd)]: true }))
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProjectTrust: "ask", defaultProvider: "openai", defaultModel: "gpt-5.6-sol" }),
  )
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        openai: { models: [{ id: "gpt-5.6-sol", name: "Parity", contextWindow: 200000, maxTokens: 4096 }] },
      },
    }),
  )
  writeFileSync(join(agentDir, "extensions", "parity-provider.ts"), parityProviderSource())
  writeFileSync(join(dirs.cwd, "notes.txt"), "alpha\nomo-parity-needle\nomega\n")
  writeFileSync(join(dirs.cwd, "sample.ts"), "export const value: number = 1\n")
  writeFileSync(join(dirs.cwd, "pixel.png"), Buffer.from(PNG_1X1, "base64"))
  return dirs
}

function toolResults(sessionDir) {
  const files = readdirSync(sessionDir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".jsonl"))
  const records = files
    .flatMap((name) => readFileSync(join(sessionDir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return records
    .filter((record) => record?.type === "message" && record.message?.role === "toolResult")
    .map((record) => record.message)
}

function resultText(message) {
  if (!Array.isArray(message.content)) return ""
  return message.content.map((part) => (part?.type === "text" ? part.text : `<${part?.type}>`)).join("\n")
}

async function collect({ scope, pageUrl }, label, launcher, dirs) {
  mkdirSync(dirs.sessions, { recursive: true })
  const log = join(dirs.base, "provider.jsonl")
  const stepsFile = join(dirs.base, "steps.json")
  writeFileSync(log, "")
  const steps = PARITY_STEPS.map((step) => ({
    ...step,
    arguments: JSON.parse(JSON.stringify(step.arguments).replace("{{PAGE_URL}}", pageUrl)),
  }))
  writeFileSync(stepsFile, JSON.stringify(steps))
  const env = {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    OMO_PARITY_STEPS: stepsFile,
    OMO_PARITY_LOG: log,
  }
  const argv = launcher.split(" ")
  const roots = [dirs.base, realpathSync(dirs.base)]
  const run = (argv, stdinText) =>
    parityCommand(
      scope,
      { argv, cwd: dirs.cwd, env, stdinText },
      AbortSignal.timeout(stdinText === undefined ? COMMAND_BUDGET_MS : SESSION_BUDGET_MS),
    )
  const session = await run(
    [
      ...argv,
      "--mode",
      "rpc",
      "--approve",
      "--no-context-files",
      "--session-dir",
      dirs.sessions,
      "--provider",
      "openai",
      "--model",
      "gpt-5.6-sol",
    ],
    `${JSON.stringify({ type: "prompt", message: "Run the parity scenario." })}\n`,
  )
  const messages = toolResults(dirs.sessions)
  const results = {}
  steps.forEach((step, index) => {
    const message = messages[index]
    if (message !== undefined)
      results[step.id] = { isError: message.isError === true, text: normalizeText(resultText(message), roots) }
  })
  const firstRequest = readFileSync(log, "utf8").split("\n").find(Boolean)
  const doctor = await run([...argv, "doctor"])
  const setup = await run([...argv, "setup", "--dry-run"])
  const extensionFailures = session.stderr
    .split("\n")
    .filter((line) => line.includes("Failed to load extension"))
    .map((line) => normalizeText(line, roots))
  return {
    label,
    tools: firstRequest === undefined ? [] : JSON.parse(firstRequest).tools,
    results,
    doctor: normalizeText(doctor.stdout + doctor.stderr, roots).split("\n"),
    setup: normalizeText(setup.stdout + setup.stderr, roots).split("\n"),
    extensionFailures,
    exitCodes: { session: session.code, doctor: doctor.code, setup: setup.code },
  }
}

function servePage() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" })
    response.end(
      "<html><head><title>Parity</title></head><body><h1>omo parity 42</h1><p>hello <b>world</b></p></body></html>",
    )
  })
  return new Promise((resolveServer) => server.listen(0, "127.0.0.1", () => resolveServer(server)))
}

// The first command owns a distinct startup contract. It must return a real OmO version and remove
// the legacy plaintext file before the parity session starts (#10890, #13374).
async function main() {
  const options = parseArgs(process.argv.slice(2))
  const scope = parityProcesses()
  const root = mkdtempSync(join(tmpdir(), "omo-parity-"))
  let server
  try {
    const dirs = sandbox(root, "legacy-credentials")
    const env = scrubbedEnv({
      HOME: dirs.home,
      USERPROFILE: dirs.home,
      TMPDIR: dirs.tmp,
      TEMP: dirs.tmp,
      TMP: dirs.tmp,
    })
    checkFirstCommand(dirs, options.evidence, () =>
      spawnSync(downloadedCopy(options.binary, dirs), ["--version"], {
        cwd: dirs.cwd,
        env,
        encoding: "utf8",
        timeout: COMMAND_BUDGET_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      }),
    )
    server = await servePage()
    const run = { scope, pageUrl: `http://127.0.0.1:${server.address().port}/page` }
    const binaryDirs = sandbox(root, "binary")
    const downloaded = downloadedCopy(options.binary, binaryDirs)
    const binary = await collect(run, "binary", downloaded, binaryDirs)
    if (options.npm === undefined) {
      // The second run starts the same download against the runtime the first run provisioned.
      const again = await collect(run, "binary-again", downloaded, {
        ...binaryDirs,
        sessions: join(binaryDirs.base, "sessions-again"),
      })
      const failures = [...binaryOnlyFailures("first run", binary), ...binaryOnlyFailures("second run", again)]
      if (options.evidence) {
        mkdirSync(options.evidence, { recursive: true })
        writeFileSync(join(options.evidence, "binary-runs.json"), JSON.stringify({ binary, again, failures }, null, 2))
      }
      if (failures.length > 0) {
        process.stderr.write(
          `FAIL binary from a download folder: ${failures.length} failure(s)\n${failures.map((line) => `  - ${line}`).join("\n")}\n`,
        )
        process.exitCode = 1
        return
      }
      process.stdout.write(
        `PASS binary from a download folder: first and second run, ${binary.tools.length} tools, eval and pty steps ok\n`,
      )
      return
    }
    const npm = await collect(run, "npm", options.npm, sandbox(root, "npm"))
    const differences = compareRuns(binary, npm)
    if (options.evidence) {
      mkdirSync(options.evidence, { recursive: true })
      writeFileSync(join(options.evidence, "parity-runs.json"), JSON.stringify({ binary, npm, differences }, null, 2))
    }
    if (differences.length > 0) {
      process.stderr.write(
        `FAIL binary/npm parity: ${differences.length} difference(s)\n${differences.map((line) => `  - ${line}`).join("\n")}\n`,
      )
      process.exitCode = 1
      return
    }
    process.stdout.write(
      `PASS binary/npm parity: ${PARITY_STEPS.length} tool steps, ${binary.tools.length} tools, doctor and setup sections match\n`,
    )
  } catch (error) {
    // Keep the primary failure visible even if teardown also fails.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  } finally {
    server?.close()
    const stopped = await finishParity(scope, { root, evidence: options.evidence })
    process.stdout.write(`cleanup: stopped ${stopped} parity process(es), verified no survivors, removed the sandbox\n`)
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
