import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig } from "@oh-my-opencode/omo-config-core"
import { BUILTIN_AGENTS, buildTaskToolDescription, resolveAgent } from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { loadSenpiOmoConfig, resolveSenpiAgentPromptAppends } from "../config-resolution"
import { composeTaskEngine, type TaskEngine } from "./engine"

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-senpi-engine-agents-"))
  tempRoots.push(dir)
  return dir
}

function composeIn(cwd: string): TaskEngine {
  return composeTaskEngine({
    pi: new FakeExtensionAPI(),
    omoConfig: loadOmoConfig({ cwd }).config,
    cwd,
    sharedParentTools: () => [],
  })
}

function writeOmoJson(cwd: string, config: unknown): void {
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify(config)}\n`)
}

// The rendered "Available agents: a, b, c" fragment of the task tool description. The example line
// quoting subagent_type="plan-reviewer" must never leak into this extraction, so the marker anchors it.
function advertisedAgentNames(engine: TaskEngine): string {
  const description = buildTaskToolDescription({ omoConfig: engine.omoConfig, agents: engine.agents })
  const marker = "Available agents: "
  const start = description.indexOf(marker)
  if (start < 0) throw new Error("task tool description is missing the Available agents list")
  const rest = description.slice(start + marker.length)
  const end = rest.indexOf("\n")
  return (end < 0 ? rest : rest.slice(0, end)).trim()
}

function advertisedPlanGatedAgentNames(engine: TaskEngine): string {
  const description = buildTaskToolDescription({ omoConfig: engine.omoConfig, agents: engine.agents })
  const marker =
    "Plan-gated agents (spawnable only after the user explicitly requests the ulw-plan workflow, a .omo/plans/*.md plan artifact was touched in this session, and ulw-execute was never invoked): "
  const start = description.indexOf(marker)
  if (start < 0) throw new Error("task tool description is missing the Plan-gated agents list")
  const rest = description.slice(start + marker.length)
  const end = rest.indexOf("\n")
  return (end < 0 ? rest : rest.slice(0, end)).trim()
}

function resolvedInstructions(result: ReturnType<typeof resolveAgent>): string | undefined {
  if (result.kind !== "resolved") throw new Error(`expected a resolved agent, got ${result.kind}`)
  return result.instructions
}

describe("task engine builtin agent overlay", () => {
  test("#given no omo.json agents #when the engine resolves agents #then the builtin curated agents are present", () => {
    // given / when
    const engine = composeIn(tempProject())

    // then
    expect(Object.keys(engine.agents).sort()).toEqual([
      "explore",
      "librarian",
      "omo-native-code-reviewer",
      "omo-native-gate-reviewer",
      "omo-native-qa-executor",
      "plan-consultant",
      "plan-reviewer",
    ])
    expect(engine.agents["explore"]?.executionMode).toBe("in-process")
    expect(engine.agents["omo-native-code-reviewer"]?.executionMode).toBe("in-process")
  })

  test("#given an omo.json model override for a builtin agent #when the engine resolves agents #then the model wins and the builtin prompt and allowlist survive", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { explore: { model: "acme/custom-1" } } })

    // when
    const engine = composeIn(cwd)

    // then
    const explore = engine.agents["explore"]
    expect(explore?.model).toBe("acme/custom-1")
    expect(explore?.prompt).toBe(BUILTIN_AGENTS["explore"]?.prompt)
    expect(explore?.tools?.length).toBe(BUILTIN_AGENTS["explore"]?.tools?.length)
    expect(explore?.tools).toContainEqual({ pattern: "x_search", allow: false })
  })

  test("#given an omo.json prompt_append for a builtin agent #when resolved #then the append lands after the builtin prompt", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { explore: { prompt_append: "Prefer the smallest correct change." } } })

    // when
    const result = resolveAgent("explore", composeIn(cwd).agents, undefined, { modelOverride: "acme/any-1" })

    // then
    expect(resolvedInstructions(result)).toBe(
      `${BUILTIN_AGENTS["explore"]?.prompt}\nPrefer the smallest correct change.`,
    )
  })

  test("#given an omo.json prompt_append file reference inside the project #when resolved #then the file content lands after the builtin prompt", () => {
    // given
    const cwd = tempProject()
    writeFileSync(join(cwd, "append.md"), "Read the diff first.")
    writeOmoJson(cwd, { agents: { explore: { prompt_append: "file://./append.md" } } })
    const loaded = loadSenpiOmoConfig({ cwd, env: { HOME: cwd } })
    const engine = composeTaskEngine({
      pi: new FakeExtensionAPI(),
      omoConfig: loaded.config,
      agentPromptAppends: resolveSenpiAgentPromptAppends(loaded, { cwd, env: { HOME: cwd } }).appends,
      cwd,
      sharedParentTools: () => [],
    })

    // when
    const result = resolveAgent("explore", engine.agents, undefined, { modelOverride: "acme/any-1" })

    // then
    expect(resolvedInstructions(result)).toBe(`${BUILTIN_AGENTS["explore"]?.prompt}\nRead the diff first.`)
  })

  test("#given no prompt_append for a builtin agent #when resolved #then the persona is the builtin prompt byte for byte", () => {
    // given
    const cwd = tempProject()

    // when
    const result = resolveAgent("explore", composeIn(cwd).agents, undefined, { modelOverride: "acme/any-1" })

    // then
    expect(resolvedInstructions(result)).toBe(BUILTIN_AGENTS["explore"]?.prompt)
  })

  test("#given an omo.json-only agent #when the engine resolves agents #then it is appended alongside the builtins", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { scout: { description: "Project scout", prompt: "Scout the repo." } } })

    // when
    const engine = composeIn(cwd)

    // then
    expect(Object.keys(engine.agents).sort()).toEqual([
      "explore",
      "librarian",
      "omo-native-code-reviewer",
      "omo-native-gate-reviewer",
      "omo-native-qa-executor",
      "plan-consultant",
      "plan-reviewer",
      "scout",
    ])
    expect(engine.agents["scout"]?.prompt).toBe("Scout the repo.")
  })

  test("#given a process override for a curated agent #when the engine resolves agents #then in-process execution remains pinned", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { explore: { execution_mode: "process" } } })

    // when
    const engine = composeIn(cwd)

    // then
    expect(engine.agents["explore"]?.executionMode).toBe("in-process")
  })

  test("#given the daemon-backed auto default #when the engine resolves agents #then every curated read-only agent stays pinned in-process", () => {
    // given - the shipped default is now `auto`, which routes ordinary children at the daemon
    const cwd = tempProject()
    writeOmoJson(cwd, { task: { default_execution_mode: "auto", process_runner: "host" } })

    // when
    const engine = composeIn(cwd)

    // then
    for (const name of ["explore", "librarian", "plan-consultant", "plan-reviewer"]) {
      expect(engine.agents[name]?.executionMode).toBe("in-process")
    }
  })

  test("#given a process override for a reviewer agent #when the engine resolves agents #then in-process execution remains pinned", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { "omo-native-code-reviewer": { execution_mode: "process" } } })

    // when
    const engine = composeIn(cwd)

    // then
    expect(engine.agents["omo-native-code-reviewer"]?.executionMode).toBe("in-process")
    expect(engine.agents["omo-native-qa-executor"]?.executionMode).toBe("in-process")
    expect(engine.agents["omo-native-gate-reviewer"]?.executionMode).toBe("in-process")
  })

  test("#given a process-mode user agent #when the engine resolves agents #then its execution mode remains configurable", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, {
      agents: { scout: { description: "Project scout", execution_mode: "process" } },
    })

    // when
    const engine = composeIn(cwd)

    // then
    expect(engine.agents["scout"]?.executionMode).toBe("process")
  })

  test("#given the default engine agents #when the task tool description renders #then plain builtins are advertised and the plan-gated tier is classified separately", () => {
    // given
    const engine = composeIn(tempProject())

    // when / then
    expect(advertisedAgentNames(engine)).toBe(
      "explore, librarian, omo-native-code-reviewer, omo-native-gate-reviewer, omo-native-qa-executor",
    )
    expect(advertisedPlanGatedAgentNames(engine)).toBe("plan-consultant, plan-reviewer")
  })

  test("#given agents.plan-reviewer.disable in omo.json #when the description renders #then plan-reviewer is hidden and the other agents stay listed", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { "plan-reviewer": { disable: true } } })

    // when
    const engine = composeIn(cwd)

    // then
    expect(engine.agents["plan-reviewer"]?.disable).toBe(true)
    expect(advertisedAgentNames(engine)).toBe(
      "explore, librarian, omo-native-code-reviewer, omo-native-gate-reviewer, omo-native-qa-executor",
    )
    expect(advertisedPlanGatedAgentNames(engine)).toBe("plan-consultant")
  })

  test("#given the retired agents.momus key in omo.json #when the engine resolves agents #then it defines a momus agent and leaves plan-reviewer builtin", () => {
    // given
    const cwd = tempProject()
    writeOmoJson(cwd, { agents: { momus: { model: "omo-mock/mock-1", disable: true } } })

    // when
    const engine = composeIn(cwd)

    // then
    expect(engine.agents["momus"]?.model).toBe("omo-mock/mock-1")
    expect(engine.agents["momus"]?.disable).toBe(true)
    expect(engine.agents["plan-reviewer"]?.model).toBeUndefined()
    expect(engine.agents["plan-reviewer"]?.disable).toBeUndefined()
    expect(advertisedPlanGatedAgentNames(engine)).toBe("plan-consultant, plan-reviewer")
  })
})
