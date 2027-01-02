#!/usr/bin/env node
// Manual QA driver for model profiles (`model_profile` / `model_profiles` in omo.json): proves on a
// REAL senpi process with an isolated home that the profile component selects the main-session
// model through the SESSION-ONLY setter and never persists it.
//   node model-profile-e2e.mjs [--bundle <pluginDir>] [--scenario <name>]
// Scenarios (all run by default, each in its own throwaway sandbox):
//   daily-normal-opus / daily-heavy-opus / daily-heavy-fable / geeky-heavy-astra
//                    each leaf's first rung + thinking level in the applied notice.
//   daily-normal-fable52 / daily-normal-kimi  later Daily · Normal rungs.
//   geeky-normal-astra  serves GPT-6.2 Astra beside the Sol ids and proves Astra heads the lane at medium.
//   geeky-normal-gpt6-only-unavailable  only unranked GPT-6 Sol ids served: unavailable; the lane's Astra head is not served.
//   geeky-normal-sol serves gpt-6.1-sol next to gpt-5.6-sol and proves the first Sol rung applies when Astra is absent.
//   geeky-normal-api-sol / geeky-normal-copilot-sol  the gpt-5.6-sol medium fallback through the openai / github-copilot ids.
//   unset            empty omo.json starts on Daily · Normal (kimi-k3.1-pro on kimi-coding here; #10029).
//   unset-skips-gateway  the default never takes opengateway's vendor-prefixed Opus; kimi-k3.1-pro wins.
//   unset-gpt-6-1-sol / unset-copilot-gpt-6-sol  GPT beside Kimi: Daily · Normal's kimi-k3.1-pro max wins.
//   unset-chatgpt-only-geeky-normal  no Daily lane resolves: Obsessive · Normal's gpt-6.1-sol applies (Astra not served).
//   retired-recommended  model_profile "recommended" (retired, #10029) starts Daily · Normal (kimi-k3.1-pro max).
//   empty-registry   Daily · Normal against only mock-1: unavailable, session keeps mock-1.
//   literal-pin      model_profile "anthropic/claude-opus-5": that model id is applied.
//   unknown-profile / capable-removed / deep-work-removed / simple-work-removed
//                    unknown-profile notice listing the four lane ids.
//   custom-profile   user model_profiles.night-shift applies its chain.
//   cli-model-wins   `--model` (provenance "cli") with an active lane: the CLI model survives.
//   lane-beats-recommended-models  the session starts off senpi's recommended ladder (mock-1), the
//                    recommended-models builtin switches to claude-fable-5-2 xhigh, Daily · Normal still wins at medium.
//   unset-rejected-login-falls-back / unset-every-login-rejected / unset-pooled-login-sibling-account
//                    a stored login the fixture OAuth exchange refuses to refresh (offline, no real
//                    identity endpoint): the walk skips it and the turn runs on the next rung, or
//                    stays on the engine default; a pool whose sibling account is valid is kept.
//   geeky-normal-transient-refresh-keeps-subscription  a subscription refresh that fails transiently at
//                    session start keeps chatgpt-subscription over the openai API lane (#11432).
// Isolation: HOME/USERPROFILE, SENPI_CODING_AGENT_DIR and the XDG dirs point at a throwaway
// sandbox, so the omo config user layer (~/.omo/omo.jsonc) resolves inside the sandbox and never
// merges the operator's real home (#13561); the real ~/.senpi/agent credential files are
// digest-compared before/after and MUST stay identical.
// The memory root is sandboxed too (isolatedChildEnv sets OMO_MEMORY_HOME): every scenario checks
// that its child resolves a memory root inside the sandbox and that no child output names the
// caller's real memory root, so a sweep over the real ~/.omo/memory fails the run (#9239).
// The real tree is not content-digested: other live sessions on the same machine write to it.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createHash } from "node:crypto"

import { createSandbox } from "./drive.mjs"
import { resolveMemoryRoot } from "../../../memory-core/src/identity/layout.ts"

const HOST_VOLATILE_SETTINGS_KEYS = ["workflow-skills", "tipsHistory", "skills"]

function isolationDigest(agentDir) {
  const hash = createHash("sha256")
  for (const name of ["auth.json", "models.json", "trust.json"]) {
    const path = join(agentDir, name)
    hash.update(name)
    hash.update("\0")
    hash.update(existsSync(path) ? readFileSync(path) : Buffer.from("absent"))
    hash.update("\0")
  }
  const settingsPath = join(agentDir, "settings.json")
  if (existsSync(settingsPath)) {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
    for (const key of HOST_VOLATILE_SETTINGS_KEYS) delete settings[key]
    hash.update(JSON.stringify(settings))
  } else {
    hash.update("settings-absent")
  }
  return hash.digest("hex")
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

const scriptDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(scriptDir, "..", "..")
const defaultPluginRoot = join(packageRoot, "plugin")
const mockProviderEntry = join(scriptDir, "model-profile-e2e-mock-provider.ts")
const realSenpiAgentDir = join(homedir(), ".senpi", "agent")
const realMemoryRoot = resolveMemoryRoot(process.env, process.cwd())

function isInside(root, path) {
  const rel = relative(root, path)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

function mentionsPath(text, path) {
  const home = homedir()
  const forms = [path]
  if (path === home || path.startsWith(home + sep)) forms.push("~" + path.slice(home.length))
  return forms.some((form) => text.includes(form))
}

import {
  APPLIED_TYPE,
  UNKNOWN_TYPE,
  UNAVAILABLE_TYPE,
  PROFILE_TYPES,
  KNOWN_PROFILES,
  SCENARIOS,
} from "./model-profile-e2e-scenarios.mjs"

function parseArgs(argv) {
  const args = { bundle: defaultPluginRoot, scenarios: Object.keys(SCENARIOS) }
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (key === "--bundle") args.bundle = resolve(value)
    else if (key === "--scenario") {
      if (!(value in SCENARIOS)) throw new Error(`unknown scenario: ${value}`)
      args.scenarios = [value]
    } else throw new Error(`unknown argument: ${key}`)
  }
  return args
}

function findOnPath(bin) {
  if (bin.includes("/")) return existsSync(bin) ? bin : null
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(dir || ".", bin)
    if (existsSync(candidate)) return candidate
  }
  return null
}

// `--thinking` persists the chosen level for the CLI model; that write belongs to senpi, so a
// CLI scenario allows exactly those two per-model keys and nothing else.
function onlyCliThinkingPersisted(beforeJson, afterJson, modelKey, level) {
  if (afterJson === null) return true
  const before = JSON.parse(beforeJson)
  const after = JSON.parse(afterJson)
  const cliKeys = ["modelThinkingLevels", "modelLastOnThinkingLevels"]
  for (const key of cliKeys) {
    const value = after[key]
    if (value === undefined) continue
    if (JSON.stringify(value) !== JSON.stringify({ [modelKey]: level })) return false
    delete after[key]
  }
  return JSON.stringify(after) === JSON.stringify(before)
}

function seedScenario(pluginRoot, scenario) {
  const sandbox = createSandbox()
  mkdirSync(sandbox.cwd, { recursive: true })
  mkdirSync(sandbox.agentDir, { recursive: true })
  mkdirSync(sandbox.xdgConfigHome, { recursive: true })
  // The child HOME lands here (spawnEnv), so materialize a clean sandbox home.
  mkdirSync(sandbox.homeDir, { recursive: true })
  const settingsPath = join(sandbox.agentDir, "settings.json")
  const settings = { defaultProjectTrust: "ask", packages: [pluginRoot] }
  if (scenario.cliThinking !== undefined) settings.defaultThinkingLevel = scenario.cliThinking
  if (!("recommendedModels" in scenario)) settings.recommendedModels = ["mock-1"]
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  writeFileSync(join(sandbox.agentDir, "trust.json"), `${JSON.stringify({ [sandbox.canonicalCwd]: true }, null, 2)}\n`)
  if (scenario.authJson !== undefined) {
    writeFileSync(join(sandbox.agentDir, "auth.json"), `${JSON.stringify(scenario.authJson, null, 2)}\n`)
  }
  const sessionDir = join(sandbox.root, "sessions")
  mkdirSync(sessionDir, { recursive: true })
  const omoDir = join(sandbox.cwd, ".omo")
  mkdirSync(omoDir, { recursive: true })
  writeFileSync(join(omoDir, "omo.json"), `${JSON.stringify(scenario.omoConfig, null, 2)}\n`)
  const script = {
    models: scenario.mockModels,
    parentSteps: [{ type: "text", text: "model profile scenario complete" }],
    childSteps: [{ type: "text", text: "unused" }],
  }
  writeFileSync(join(sandbox.cwd, "mock-script.json"), `${JSON.stringify(script, null, 2)}\n`)
  return { sandbox, sessionDir, settingsPath }
}

import { readSessionEntries, loadStreamCaptures, observeEngineThinking } from "./model-profile-e2e-observations.mjs"
import { isolatedChildEnv } from "./sandbox-child-env.mjs"

// An omo/senpi session exports its own runtime locators; a child senpi that inherits them boots
// against that runtime dir instead of the binary on PATH, so they are dropped from the spawn env.
const INHERITED_RUNTIME_KEYS = ["SENPI_PACKAGE_DIR", "OMO_PACKAGE_DIR", "OMO_BIN", "PI_SESSION_FILE"]

export function spawnEnv(sandbox, sessionDir, scenario) {
  const env = { ...process.env }
  for (const key of INHERITED_RUNTIME_KEYS) delete env[key]
  env.OMO_PROFILE_QA_PROVIDERS = (scenario.registerProviders ?? []).join(",")
  env.OMO_PROFILE_QA_OAUTH_PROVIDERS = (scenario.oauthProviders ?? []).join(",")
  return {
    ...isolatedChildEnv(env, sandbox.agentDir),
    SENPI_CODING_AGENT_DIR: sandbox.agentDir,
    // The child must not inherit the operator's home: omo-config-core resolves the USER layer
    // (`~/.omo/omo.jsonc`) from HOME/USERPROFILE, so an inherited home merges the operator's real
    // model profiles into every scenario (#13561). drive.mjs sandboxes HOME the same way.
    HOME: sandbox.homeDir,
    USERPROFILE: sandbox.homeDir,
    XDG_CONFIG_HOME: sandbox.xdgConfigHome,
    XDG_DATA_HOME: sandbox.xdgDataHome,
    XDG_CACHE_HOME: sandbox.xdgCacheHome,
    SENPI_CODING_AGENT_SESSION_DIR: sessionDir,
    OMO_SENPI_QA: "1",
  }
}

function runScenario(name, scenario, args, senpiBin) {
  const { sandbox, sessionDir, settingsPath } = seedScenario(args.bundle, scenario)
  const settingsBefore = sha256File(settingsPath)
  const settingsBeforeJson = readFileSync(settingsPath, "utf8")
  const modelArgs = scenario.cliModel === undefined ? [] : ["--provider", "omo-mock", "--model", scenario.cliModel]
  const thinkingArgs = scenario.cliThinking === undefined ? [] : ["--thinking", scenario.cliThinking]
  try {
    const spawnSenpi = (extraArgs, prompt) =>
      spawnSync(
        senpiBin,
        ["-e", mockProviderEntry, "-p", "--mode", "json", ...extraArgs, "--session-dir", sessionDir, prompt],
        {
          cwd: sandbox.cwd,
          env: spawnEnv(sandbox, sessionDir, scenario),
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 64 * 1024 * 1024,
        },
      )
    // A resume scenario first runs a turn on the CLI model, then continues that session with the
    // lane configured: the continued session must keep its own model and get no profile notice.
    const runs = [spawnSenpi([...modelArgs, ...thinkingArgs], "run the scripted scenario")]
    if (scenario.resumeRun === true) runs.push(spawnSenpi(["--continue"], "continue the scripted scenario"))
    const run = runs.at(-1)
    const settingsAfter = sha256File(settingsPath)
    const settingsAfterJson = settingsBefore === settingsAfter ? null : readFileSync(settingsPath, "utf8")
    const entries = readSessionEntries(sessionDir)
    const assistantMessages = entries
      .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
      .map((entry) => ({ provider: entry.message.provider, model: entry.message.model }))
    // The component records its outcome as a session entry; a profile notice in the conversation would
    // reach the model as user text.
    const profileNotices = entries
      .filter((entry) => entry.type === "custom" && PROFILE_TYPES.includes(entry.customType))
      .map((entry) => ({
        customType: entry.customType,
        content: entry.data?.content ?? "",
        details: entry.data?.details ?? null,
      }))
    const lastAssistant = assistantMessages.at(-1) ?? null

    const checks = {
      exit_zero: runs.every((each) => each.status === 0),
      turn_ran: run.stdout.includes("model profile scenario complete"),
      settings_json_unchanged:
        scenario.cliThinking === undefined
          ? settingsBefore === settingsAfter
          : onlyCliThinkingPersisted(
              settingsBeforeJson,
              settingsAfterJson,
              `omo-mock/${scenario.cliModel}`,
              scenario.cliThinking,
            ),
      turn_model: lastAssistant?.model === scenario.expect.model,
      notice:
        scenario.expect.notice === null
          ? profileNotices.length === 0
          : profileNotices.length === 1 && profileNotices[0].customType === scenario.expect.notice,
      notice_not_in_conversation: entries.every(
        (entry) => !(entry.type === "custom_message" && PROFILE_TYPES.includes(entry.customType)),
      ),
    }
    checks.memory_root_in_sandbox = isInside(
      sandbox.root,
      resolveMemoryRoot(spawnEnv(sandbox, sessionDir, scenario), sandbox.cwd),
    )
    checks.real_memory_root_unseen = runs.every(
      (each) => !mentionsPath(`${each.stdout ?? ""}\n${each.stderr ?? ""}`, realMemoryRoot),
    )
    const provider = scenario.expect.provider ?? "omo-mock"
    const engine = observeEngineThinking(entries, loadStreamCaptures(sandbox.cwd))
    checks.stream_model = engine.captures.some((capture) => capture.model === scenario.expect.model)
    checks.notice_not_in_request =
      engine.captures.length > 0 && engine.captures.every((capture) => capture.profileNoticeInRequest === false)
    if (scenario.expect.notice === APPLIED_TYPE) {
      const applied = profileNotices[0]
      checks.notice_names_model = applied?.content.includes(`selected ${provider}/${scenario.expect.model}`) === true
      checks.applied_details = applied?.details?.model === `${provider}/${scenario.expect.model}`
      if (scenario.expect.thinking !== undefined) {
        checks.notice_names_thinking =
          applied?.content.includes(`${provider}/${scenario.expect.model} ${scenario.expect.thinking}`) === true
        checks.details_thinking = applied?.details?.reasoning === scenario.expect.thinking
      }
    }
    if (scenario.expect.label !== undefined) {
      checks.notice_names_lane = profileNotices[0]?.content.includes(scenario.expect.label) === true
    }
    if (scenario.expect.authFailed !== undefined) {
      checks.auth_failed_details =
        JSON.stringify(profileNotices[0]?.details?.authFailed ?? null) === JSON.stringify(scenario.expect.authFailed)
    }
    if (scenario.expect.authFailedAbsent === true) {
      checks.auth_failed_absent =
        profileNotices[0]?.details !== null && !("authFailed" in (profileNotices[0]?.details ?? {}))
    }
    if (scenario.oauthProviders !== undefined) {
      // The fixture exchange error carries the provider's response body; neither the notice nor the
      // engine's stderr may repeat it.
      const rawError = "invalid_grant"
      checks.notice_no_raw_error = profileNotices.every(
        (notice) => !notice.content.includes(rawError) && !JSON.stringify(notice.details).includes(rawError),
      )
      checks.stderr_no_raw_error = runs.every((each) => !(each.stderr ?? "").includes(rawError))
      checks.no_retry_fallback_turns = assistantMessages.every((message) => message.model === scenario.expect.model)
    }
    if (scenario.expect.thinking !== undefined) {
      checks.engine_thinking = engine.fromCapture === scenario.expect.thinking
    }
    if (scenario.expect.thinkingAbsent !== undefined) {
      checks.engine_thinking_not_profile = engine.observed !== scenario.expect.thinkingAbsent
    }
    if (scenario.expect.provider !== undefined) {
      checks.stream_provider = engine.captures.some((capture) => capture.provider === scenario.expect.provider) === true
    }
    if (name === "daily-normal-kimi") {
      const applied = profileNotices[0]
      checks.notice_lists_skipped =
        applied?.content.includes("skipped: anthropic-subscription/claude-opus-5-6") === true
      checks.notice_explains_runtime_fallback =
        /mid-session fallback follows (?:this profile|senpi's retry chains)/.test(applied?.content ?? "")
    }
    if (name === "unset" || name === "unset-skips-gateway") {
      checks.default_profile = profileNotices[0]?.details?.profile === "daily-normal"
    }
    if (name === "empty-registry") {
      checks.unavailable_names_registry = profileNotices[0]?.content.includes("model registry") === true
      checks.unavailable_does_not_infer_auth = /connected/i.test(profileNotices[0]?.content ?? "") === false
    }
    if (name === "unknown-profile") {
      checks.notice_lists_known_profiles =
        profileNotices[0]?.content.includes(
          `model_profile "nope" is not defined; known profiles: ${KNOWN_PROFILES}`,
        ) === true
    }
    if (name === "capable-removed" || name === "deep-work-removed" || name === "simple-work-removed") {
      const retired = name.replace("-removed", "")
      checks.notice_lists_remaining_profiles =
        profileNotices[0]?.content.includes(
          `model_profile "${retired}" is not defined; known profiles: ${KNOWN_PROFILES}`,
        ) === true
    }
    if (name === "lane-beats-recommended-models") {
      // The first model_change is the engine's record of the session's initial model, never a switch.
      const changes = entries
        .filter((entry) => entry.type === "model_change")
        .map((entry) => `${entry.provider}/${entry.modelId}`)
      const switched = changes.indexOf(scenario.expect.recommendedSwitch)
      checks.started_off_recommended_ladder = changes[0]?.endsWith(`/${scenario.expect.initialModel}`) === true
      checks.recommended_models_switched_first =
        switched > 0 && switched < changes.lastIndexOf(`${provider}/${scenario.expect.model}`)
    }
    if (scenario.resumeRun === true) {
      checks.resumed_one_session = entries.filter((entry) => entry.type === "session").length === 1
      checks.resumed_turns =
        assistantMessages.length === 2 && assistantMessages.every((message) => message.model === scenario.expect.model)
    }
    if (name === "cli-model-wins") {
      checks.cli_model_kept = lastAssistant?.provider === "omo-mock" && lastAssistant?.model === "mock-1"
    }

    return {
      scenario: name,
      result: Object.values(checks).every((value) => value === true) ? "PASS" : "FAIL",
      checks,
      settingsSha256: { before: settingsBefore, after: settingsAfter },
      settingsAfterJson,
      turnModel: lastAssistant,
      profileNotices,
      engineThinking: engine,
      modelChanges: entries
        .filter((entry) => entry.type === "model_change")
        .map((entry) => `${entry.provider}/${entry.modelId}`),
      stderrTail: (run.stderr ?? "")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .slice(-4),
    }
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
    console.error(`cleanup: removed sandbox ${sandbox.root}`)
  }
}

function main() {
  const wrongThinking = process.env.OMO_PROFILE_QA_WRONG_THINKING?.trim()
  if (wrongThinking !== undefined && wrongThinking.length > 0 && SCENARIOS["daily-normal-opus"] !== undefined) {
    SCENARIOS["daily-normal-opus"].expect.thinking = wrongThinking
  }
  const args = parseArgs(process.argv)
  const senpiBin = findOnPath(process.env.SENPI_BIN?.trim() || "senpi")
  if (senpiBin === null) {
    console.log(JSON.stringify({ result: "SKIP", reason: "senpi-binary-unavailable" }))
    return
  }
  const beforeCredentials = isolationDigest(realSenpiAgentDir)
  const scenarios = args.scenarios.map((name) => runScenario(name, SCENARIOS[name], args, senpiBin))
  const afterCredentials = isolationDigest(realSenpiAgentDir)
  const realSenpiCredentialsUntouched = beforeCredentials === afterCredentials
  const passed = scenarios.every((scenario) => scenario.result === "PASS") && realSenpiCredentialsUntouched
  console.log(
    JSON.stringify(
      { result: passed ? "PASS" : "FAIL", bundle: args.bundle, realSenpiCredentialsUntouched, scenarios },
      null,
      2,
    ),
  )
  process.exitCode = passed ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
