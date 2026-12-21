/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { lineRunsGh } from "./detect"
import { createGithubCliReminderComponent } from "./index"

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
    pi.getCommands = () =>
      skills.map((name) => ({
        name: `skill:${name}`,
        source: "skill",
        sourceInfo: { path: "/tmp/skills/" + name + "/SKILL.md" },
      }))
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
      "bash -lc 'gh pr checks 3'",
      "/opt/homebrew/bin/gh issue list",
      "echo $(gh pr view --json number)",
      "gh auth status",
      "gh auth token --user B && gh repo fork o/n",
      "gh codespace list",
      "gh release view v1",
      "if gh pr view 5; then echo done; fi",
    ])
      expect({ line, runs: lineRunsGh(line) }).toEqual({ line, runs: true })
  })

  it("#given gh-only commands the github skill leaves to gh #when checked #then none is detected", () => {
    for (const line of [
      "gh auth token --user B",
      "export GH_TOKEN=$(gh auth token --user B)",
      "gh auth login --hostname github.com",
      "gh auth switch -u B",
      "gh auth setup-git",
      "gh config set editor vim",
      "gh extension install o/gh-x",
      "gh repo set-default o/r",
      "gh codespace ssh -c cs-1",
      "gh attestation verify a.tgz --owner o",
      "gh release verify v1",
      "gh release verify-asset v1 a.tgz",
      "gh.exe auth token",
      "GH_TOKEN=token gh pr view 1",
      "GITHUB_TOKEN=token gh issue list",
      "GH_TOKEN=x timeout 30 gh run watch 5",
    ])
      expect({ line, runs: lineRunsGh(line) }).toEqual({ line, runs: false })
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
  it("#given the real skill path #when a reminder is emitted #then the import points beside SKILL.md", async () => {
    const pi = await setup()
    const transform = await dispatchResult(pi, bashResult("gh pr view 5"))
    expect(transform?.content.at(-1)?.text).toContain("/tmp/skills/github/scripts/sdk.ts")
    expect(transform?.content.at(-1)?.text).toContain("RUNNING `gh pr view`")
    expect(transform?.content.at(-1)?.text).not.toContain("<subcommand>")
  })
})

describe("omo-senpi github-cli-reminder component", () => {
  it("#given an eval cell that shells out to gh #when its result arrives #then the reminder is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, evalResult('await tool.bash({ command: "cd x && gh api user" })'))

    // then
    expect(transform?.content.at(-1)?.text).toContain("client.")
  })

  it("#given an eval cell that only prints gh #when its result arrives #then nothing is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(pi, evalResult('print("run gh pr view yourself")'))

    // then
    expect(transform).toBeUndefined()
  })

  it("#given an eval cell that only fetches a token with gh auth token #when its result arrives #then nothing is appended", async () => {
    // given
    const pi = await setup()

    // when
    const transform = await dispatchResult(
      pi,
      evalResult("const tok = (await Bun.$`gh auth token --user B`.quiet().text()).trim()"),
    )

    // then
    expect(transform).toBeUndefined()
  })

  it("#given bash and powershell calls that run gh auth token #when their results arrive #then nothing is appended", async () => {
    // given
    const pi = await setup()

    // when
    const bash = await dispatchResult(pi, bashResult("gh auth token --user B"))
    const powershell = await dispatchResult(pi, { ...bashResult("gh auth token --user B"), toolName: "powershell" })

    // then
    expect({ bash, powershell }).toEqual({ bash: undefined, powershell: undefined })
  })

  it("#given a gh-only call earlier in the run #when gh pr view runs #then the reminder still arrives", async () => {
    // given
    const pi = await setup()
    await dispatchResult(pi, bashResult("gh auth token --user B"))

    // when
    const transform = await dispatchResult(pi, bashResult("gh pr view 1"))

    // then
    expect(transform?.content.at(-1)?.text).toContain("client.")
  })

  it("#given repeated typed gh calls #when results arrive #then reminders repeat on every call", async () => {
    const pi = await setup()
    for (let i = 0; i < 6; i++) {
      const result = await dispatchResult(pi, bashResult("gh pr view 1"))
      expect(result?.content.at(-1)?.text).toContain("RUNNING `gh pr view`")
    }
  })

  it("#given one session already reminded #when another session runs gh #then that session gets its own reminder", async () => {
    // given
    const pi = await setup()
    await dispatchResult(pi, bashResult("gh pr view 1"), "s1")

    // when
    const other = await dispatchResult(pi, bashResult("gh pr view 1"), "s2")

    // then
    expect(other?.content.at(-1)?.text).toContain("client.")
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

  it("#given a gh result #when reminded #then output is preserved and reminder follows it", async () => {
    const pi = await setup()
    const original = [
      { type: "text", text: "line 1\nline 2" },
      { type: "text", text: "bytes: <>&" },
    ]
    const transform = await dispatchResult(pi, { ...bashResult("gh pr view 1"), content: original })
    expect(transform?.content.slice(0, original.length)).toEqual(original)
    expect(transform?.content.at(-1)?.text).toContain("SERIOUS VIOLATION")
  })

  it("#given the reminder component #when registered #then it has no gh pre-execution hook", async () => {
    const pi = await setup()
    expect(pi.handlers.some((handler) => handler.event === "tool_call")).toBe(false)
  })

  it("#given mapped gh commands #when results arrive #then each reminder names its typed operation", async () => {
    const pi = await setup()
    for (const [command, operation] of [
      ["gh pr view 1", "client.pr.view"],
      ["gh pr create", "client.pr.create"],
      ["gh pr merge 1", "client.pr.merge"],
      ["gh pr checks 1", "client.pr.checks"],
      ["gh issue view 1", "client.issue.view"],
      ["gh run view 1", "client.run.view"],
    ]) {
      const transform = await dispatchResult(pi, bashResult(command))
      expect(transform?.content.at(-1)?.text).toContain(operation)
    }
  })

  it("#given a reminder #when split into lines #then the wrapper tags stand on their own lines", async () => {
    const pi = await setup()
    const transform = await dispatchResult(pi, bashResult("gh pr view 5"))
    const lines = String(transform?.content.at(-1)?.text).split("\n")
    expect(lines.at(0)).toBe("<system-reminder>")
    expect(lines.at(-1)).toBe("</system-reminder>")
    expect(lines).toContain("**REPLACE IT WITH:** `client.pr.view({ repo, number })`")
  })

  it("#given words that only contain gh #when their results arrive #then nothing is appended", async () => {
    const pi = await setup()
    const ghost = await dispatchResult(pi, bashResult("ghost pr view 1"))
    const dashed = await dispatchResult(pi, bashResult("gh-foo pr view 1"))
    expect({ ghost, dashed }).toEqual({ ghost: undefined, dashed: undefined })
  })

  it("#given gh.exe, a shell keyword prefix and a repo command #when results arrive #then each reminder names the real operation", async () => {
    const pi = await setup()
    for (const [command, expected] of [
      ["gh.exe pr view 1", "RUNNING `gh pr view`"],
      ["if gh pr view 5; then echo done; fi", "client.pr.view({ repo, number })"],
      ["gh repo view o/n", "client.repo.view({ repo })"],
      ["gh api repos/o/n/pulls", "RUNNING `gh api`"],
      ["gh api repos/o/n/pulls", "client.api.rest({ path })"],
    ]) {
      const transform = await dispatchResult(pi, bashResult(command))
      expect({ command, text: transform?.content.at(-1)?.text }).toEqual({
        command,
        text: expect.stringContaining(expected),
      })
    }
  })

  it("#given a gh group without a mapped verb #when its result arrives #then the reminder has no replace line", async () => {
    const pi = await setup()
    const transform = await dispatchResult(pi, bashResult("gh pr status"))
    const text = String(transform?.content.at(-1)?.text)
    expect(text).toContain("RUNNING `gh pr`")
    expect(text).not.toContain("REPLACE IT WITH")
    expect(text).toContain("/tmp/skills/github/scripts/sdk.ts")
  })

  it("#given a gh call made from inside an eval cell #when the inner result arrives #then the cell's own output stays untouched", async () => {
    const pi = await setup()
    const inner = await dispatchResult(pi, { ...bashResult("gh pr view 5"), toolCallId: "codemode-1f0c" })
    const outer = await dispatchResult(
      pi,
      evalResult('const r = await tool.bash({ command: "gh pr view 5" }); print(r.text)'),
    )
    expect(inner).toBeUndefined()
    expect(outer?.content.at(-1)?.text).toContain("RUNNING `gh pr view`")
  })

  it("#given every emitted reminder #when checked #then it contains only ASCII characters", async () => {
    const pi = await setup()
    for (const command of ["gh pr view 1", "gh pr create", "gh run view 1", "gh issue view 1"]) {
      const transform = await dispatchResult(pi, bashResult(command))
      expect(transform?.content.at(-1)?.text).toMatch(/^[\x00-\x7F]*$/)
    }
  })
})
