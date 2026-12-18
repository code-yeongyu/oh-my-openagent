/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { lineRunsGh } from "./detect"
import { createGithubCliReminderComponent, GITHUB_CLI_REMINDER } from "./index"

interface ToolResultTransform {
  content: ReadonlyArray<{ type: string; text?: string }>
}

function testContext(): ComponentContext {
  return { logger: { info() {}, warn() {}, error() {} }, config: { getFlag: () => undefined } }
}

function sessionCtx(sessionId: string): { sessionManager: { getSessionId(): string } } {
  return { sessionManager: { getSessionId: () => sessionId } }
}

function bashResult(command: string): Record<string, unknown> {
  return {
    type: "tool_result",
    toolCallId: "tc-1",
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text: "ok" }],
    isError: false,
    details: {},
  }
}

function evalResult(code: string): Record<string, unknown> {
  return { ...bashResult(""), toolName: "eval", input: { language: "js", code } }
}

type SkillListing = readonly string[] | "host-without-listing"

async function setup(enabled = true, skills: SkillListing = ["github"]): Promise<FakeExtensionAPI> {
  const pi = new FakeExtensionAPI()
  if (skills !== "host-without-listing")
    pi.getCommands = () => skills.map((name) => ({ name: `skill:${name}`, source: "skill" }))
  await createGithubCliReminderComponent({ loadEnabled: () => enabled }).register(pi, testContext())
  return pi
}

async function dispatchResult(
  pi: FakeExtensionAPI,
  payload: Record<string, unknown>,
  sessionId = "s1",
): Promise<ToolResultTransform | undefined> {
  const [result] = await pi.dispatch("tool_result", payload, sessionCtx(sessionId))
  return result as ToolResultTransform | undefined
}

describe("lineRunsGh", () => {
  it("#given command lines that run gh #when checked #then each is detected", () => {
    for (const line of [
      "gh pr view 12",
      "cd x && gh api repos/o/r/pulls",
      "echo body | gh api --input - repos/o/r/issues",
      "GH_TOKEN=x timeout 30 gh run watch 5",
      "bash -lc 'gh pr checks 3'",
      "/opt/homebrew/bin/gh issue list",
      "echo $(gh pr view --json number)",
    ])
      expect({ line, runs: lineRunsGh(line) }).toEqual({ line, runs: true })
  })

  it("#given command lines that only mention gh #when checked #then none is detected", () => {
    for (const line of [
      "ghq get github.com/o/r",
      "echo gh",
      'git commit -m "use gh pr view"',
      "grep -rn 'gh api' src",
      "bun ~/.omo/plugin/skills/github/scripts/cli.ts pr view 12",
      "bun ~/.omo/plugin/skills/github/scripts/cli.ts pr view 12 || gh pr view 12",
    ])
      expect({ line, runs: lineRunsGh(line) }).toEqual({ line, runs: false })
  })
})

describe("omo-senpi github-cli-reminder component", () => {
  it("#given a bash call that ran gh pr view #when its result arrives #then one reminder is appended after the output", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 12"))

    // then
    expect(transform?.content).toEqual([
      { type: "text", text: "ok" },
      { type: "text", text: GITHUB_CLI_REMINDER },
    ])
  })

  it("#given an eval cell that shells out to gh #when its result arrives #then the reminder is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, evalResult('await tool.bash({ command: "cd x && gh api user" })'))

    // then
    expect(transform?.content.at(-1)?.text).toBe(GITHUB_CLI_REMINDER)
  })

  it("#given an eval cell that only prints gh #when its result arrives #then nothing is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, evalResult('print("run gh pr view yourself")'))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given a reminded run #when more gh calls arrive #then no reminder repeats until the next agent run", async () => {
    // given
    const pi = await setup()
    await dispatchResult(pi, bashResult("gh pr view 1"))

    // when
    const second = await dispatchResult(pi, bashResult("gh pr checks 1"))
    await pi.dispatch("agent_start", {}, sessionCtx("s1"))
    const nextRun = await dispatchResult(pi, bashResult("gh pr checks 1"))

    // then
    expect(second).toBeUndefined()
    expect(nextRun?.content.at(-1)?.text).toBe(GITHUB_CLI_REMINDER)
  })

  it("#given one session already reminded #when another session runs gh #then that session gets its own reminder", async () => {
    // given
    const pi = await setup()
    await dispatchResult(pi, bashResult("gh pr view 1"), "s1")

    // when
    const other = await dispatchResult(pi, bashResult("gh pr view 1"), "s2")

    // then
    expect(other?.content.at(-1)?.text).toBe(GITHUB_CLI_REMINDER)
  })

  it("#given github_cli_reminder.enabled false #when gh runs #then nothing is appended", async () => {
    // given
    const pi = await setup(false)

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 12"))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given a session whose skill listing lacks github (disabled_skills, enabled_skills or an empty bundled root) #when gh runs #then nothing is appended", async () => {
    // given
    const pi = await setup(true, ["git", "programming"])

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 12"))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given a host that cannot list the session's skills #when gh runs #then nothing is appended", async () => {
    // given
    const pi = await setup(true, "host-without-listing")

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 12"))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given github listed by a non-skill source only #when gh runs #then nothing is appended", async () => {
    // given
    const pi = await setup(true, [])
    pi.getCommands = () => [{ name: "skill:github", source: "prompt" }]

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 12"))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given a non-shell tool result #when it arrives #then nothing is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, { ...bashResult("gh pr view"), toolName: "read" })

    // then
    expect(transform).toBeUndefined()
  })
})
