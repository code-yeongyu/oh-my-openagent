import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { rmSyncEfaultTolerant } from "../teardown.test-support"
import { createRunnerHarness } from "./runner.test-support"

const roots: string[] = []

// Each case launches a real supervisor and child process and performs git work, like the other runner suites.
setDefaultTimeout(60_000)

afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

// Credentials that let a process act on a user's repositories or hosting account. None may reach the child.
const REPOSITORY_CREDENTIALS = {
  GH_TOKEN: "gh-dummy",
  GITHUB_TOKEN: "github-dummy",
  GH_ENTERPRISE_TOKEN: "ghe-dummy",
  GITLAB_TOKEN: "gitlab-dummy",
  GIT_ASKPASS: "/bin/askpass-dummy",
  GIT_CONFIG_PARAMETERS: "'credential.helper=store'",
  SSH_AUTH_SOCK: "/tmp/agent-dummy.sock",
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim()
}

describe("reflection child least privilege (#16172)", () => {
  test("#given repository credentials in the engine environment #when a reflection launches #then the child runs isolated in its memory worktree with no credentials", async () => {
    // given
    const harness = await createRunnerHarness({
      childMode: "commit",
      env: { ...process.env, ...REPOSITORY_CREDENTIALS, ANTHROPIC_API_KEY: "model-key-dummy" },
    })
    roots.push(harness.root)

    // when
    await harness.runner.launch(harness.run)

    // then
    const spawn = harness.spawnCalls[0]
    if (spawn === undefined) throw new Error("expected one reflection spawn")
    expect({
      fork: spawn.args.includes("--fork"),
      systemPrompt: spawn.args[spawn.args.indexOf("--system-prompt") + 1],
      noContextFiles: spawn.args.includes("--no-context-files"),
      cwd: spawn.cwd,
      leakedCredentials: Object.keys(REPOSITORY_CREDENTIALS).filter((name) => spawn.env[name] !== undefined),
      modelKeyKept: spawn.env.ANTHROPIC_API_KEY,
    }).toEqual({
      fork: false,
      systemPrompt: spawn.paths.persona,
      noContextFiles: true,
      cwd: spawn.paths.worktree,
      leakedCredentials: [],
      modelKeyKept: "model-key-dummy",
    })
  })

  test("#given a child that only edits files and leaves a commit message #when the run finalizes #then the parent commits those edits, deletes emptied files, and merges", async () => {
    // given
    const harness = await createRunnerHarness({ childMode: "edit" })
    roots.push(harness.root)
    const repo = harness.identity.paths.repo

    // when
    const result = await harness.runner.launch(harness.run)

    // then
    expect(result.outcome).toBe("merged")
    expect(existsSync(join(repo, "system", "reflected.md"))).toBe(true)
    expect(existsSync(join(repo, "system", "base.md"))).toBe(false)
    const childCommit = git(repo, "log", "-n", "1", "--format=%H", "--fixed-strings", "--grep=record the stub fact")
    expect({
      subject: git(repo, "log", "-n", "1", "--format=%s", childCommit),
      agentId: git(repo, "log", "-n", "1", "--format=%(trailers:key=Agent-ID,valueonly)", childCommit),
    }).toEqual({ subject: "feat(reflection): record the stub fact", agentId: harness.identity.id })
  })
})
