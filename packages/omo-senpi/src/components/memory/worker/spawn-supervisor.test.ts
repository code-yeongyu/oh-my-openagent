import { afterEach, describe, expect, onTestFinished, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createNodeGitExec, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { runReflectionChild } from "./spawn-supervisor"
import { waitForRunSentinel } from "./run-sentinel"
import { remainingTestTime, useTestTimeout } from "../../../../../../test-support/test-deadline"
import { restoreEnvironment } from "../../../../../../test-support/environment-integrity"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

describe("supervised child outcome authority", () => {
  test.each([undefined, "drain-request.json", "host-drain-request.json", "stop-intent.json"])(
    "#given a supervisor launch and optional host stop marker %s #when spawn preparation completes #then stopping generations do not spawn",
    async (marker) => {
      // given
      const runDir = await mkdtemp(join(tmpdir(), "supervisor-outcome-authority-"))
      roots.push(runDir)
      const payloadDir = join(runDir, "payload")
      await mkdir(payloadDir)
      const exec = createNodeGitExec()
      const daemonDir = join(runDir, "daemon")
      const generation = join(daemonDir, "generations", "host-generation")
      await mkdir(generation, { recursive: true })
      const originalEnv = { ...process.env }
      onTestFinished(() => restoreEnvironment(originalEnv))
      process.env.SENPI_RPC_HOST_DAEMON_DIR = daemonDir
      process.env.SENPI_RPC_HOST_INSTANCE_ID = "host-generation"

      // when
      const result = runReflectionChild(
        {
          runId: "run-1",
          kind: "reflection",
          trigger: "step-count",
          origin: "manual",
          attempt: 1,
          hardDeadlineAt: Date.now() + 10_000,
          category: "quick",
          conversationIds: ["conversation-a"],
          model: "fixture/model",
          command: process.execPath,
          args: [],
          cwd: runDir,
          env: {},
          detached: true,
          paths: {
            sessionDir: runDir,
            worktree: runDir,
            gitCommonDir: runDir,
            transcript: join(payloadDir, "transcript.jsonl"),
            persona: join(payloadDir, "persona.md"),
            prompt: join(payloadDir, "prompt.md"),
            commitMessage: join(payloadDir, "commit-message.txt"),
          },
          mergePolicy: "auto",
          worktree: {
            parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
            dir: runDir,
            branch: "reflection/run-1",
            baseSha: "base-sha",
            gitFilePath: join(runDir, ".git"),
            gitFileSnapshot: "gitdir: original\n",
            commonConfigPath: join(runDir, "config"),
            commonConfigSnapshot: null,
            exec,
          },
        },
        {
          supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-outcome-then-fail.ts"),
          sandbox: async (args) => {
            if (marker !== undefined) {
              await writeFile(
                join(generation, marker),
                JSON.stringify({
                  sender: { pid: process.pid, kind: "stop" },
                  reason: "test-teardown",
                  nonce: "test-request",
                  at: new Date().toISOString(),
                  targetPid: process.pid,
                  signal: "SIGTERM",
                }),
              )
            }
            return { ...args, env: {} }
          },
        },
      )

      // then
      if (marker === undefined) {
        await expect(result).resolves.toMatchObject({ code: null, signal: "SIGTERM", timedOut: true })
      } else {
        await expect(result).rejects.toThrow("memory reflection launch refused: RPC host is stopping")
        expect(existsSync(join(runDir, "outcome.json"))).toBe(false)
      }
    },
    30_000,
  )

  test("#given an outcome before launch cleanup and a supervisor failure #when the parent completes #then the incomplete outcome is rejected", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-incomplete-outcome-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const run = runReflectionChild(
      {
        runId: "run-incomplete",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        hardDeadlineAt: Date.now() + 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
        detached: true,
        paths: {
          sessionDir: runDir,
          worktree: runDir,
          gitCommonDir: runDir,
          transcript: join(payloadDir, "transcript.jsonl"),
          persona: join(payloadDir, "persona.md"),
          prompt: join(payloadDir, "prompt.md"),
          commitMessage: join(payloadDir, "commit-message.txt"),
        },
        mergePolicy: "auto",
        worktree: {
          parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
          dir: runDir,
          branch: "reflection/run-incomplete",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-incomplete-outcome-then-fail.ts"),
      },
    )

    // then
    await expect(run).rejects.toThrow("memory run supervisor exited with 1")
  }, 30_000)

  test("#given a matching durable outcome while the supervisor stays alive #when the parent completes #then the outcome wins without waiting for close", async () => {
    useTestTimeout(5_000)
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-outcome-linger-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const result = await runReflectionChild(
      {
        runId: "run-linger",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        hardDeadlineAt: Date.now() + 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
        detached: true,
        paths: {
          sessionDir: runDir,
          worktree: runDir,
          gitCommonDir: runDir,
          transcript: join(payloadDir, "transcript.jsonl"),
          persona: join(payloadDir, "persona.md"),
          prompt: join(payloadDir, "prompt.md"),
          commitMessage: join(payloadDir, "commit-message.txt"),
        },
        mergePolicy: "auto",
        worktree: {
          parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
          dir: runDir,
          branch: "reflection/run-linger",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-outcome-then-linger.ts"),
      },
    )
    await writeFile(join(runDir, "release"), "")
    expect(await waitForRunSentinel(join(runDir, "released.json"), Date.now() + remainingTestTime(), Date.now)).toBe(
      "present",
    )

    // then
    expect(result).toMatchObject({ code: 0, signal: null, timedOut: false })
  }, 5_000)

  test("#given a supervisor that never publishes #when the parent deadline expires #then publication timeout is reported", async () => {
    // given
    const runDir = await mkdtemp(join(tmpdir(), "supervisor-no-outcome-"))
    roots.push(runDir)
    const payloadDir = join(runDir, "payload")
    await mkdir(payloadDir)
    const exec = createNodeGitExec()

    // when
    const run = runReflectionChild(
      {
        runId: "run-no-outcome",
        kind: "reflection",
        trigger: "step-count",
        origin: "manual",
        attempt: 1,
        // Already past both the default 5 s termination grace and the parent's 5 s publication margin,
        // so the deadline has expired the moment the supervisor admits the run (the ledger stays queued,
        // with no deadline, until then). The margin arithmetic is owned by ledger-deadline-reader.test.ts.
        hardDeadlineAt: Date.now() - 10_000,
        category: "quick",
        conversationIds: ["conversation-a"],
        model: "fixture/model",
        command: process.execPath,
        args: [],
        cwd: runDir,
        env: {},
        detached: true,
        paths: {
          sessionDir: runDir,
          worktree: runDir,
          gitCommonDir: runDir,
          transcript: join(payloadDir, "transcript.jsonl"),
          persona: join(payloadDir, "persona.md"),
          prompt: join(payloadDir, "prompt.md"),
          commitMessage: join(payloadDir, "commit-message.txt"),
        },
        mergePolicy: "auto",
        worktree: {
          parent: new GitMemoryRepo({ dir: runDir, agentId: "agent-test", exec }),
          dir: runDir,
          branch: "reflection/run-no-outcome",
          baseSha: "base-sha",
          gitFilePath: join(runDir, ".git"),
          gitFileSnapshot: "gitdir: original\n",
          commonConfigPath: join(runDir, "config"),
          commonConfigSnapshot: null,
          exec,
        },
      },
      {
        supervisorPath: join(import.meta.dir, "__fixtures__", "supervisor-never-publishes.ts"),
      },
    )

    // then
    try {
      await expect(run).rejects.toThrow(
        "memory run supervisor did not publish an outcome before its deadline: Error: waiting for publication",
      )
    } finally {
      await writeFile(join(runDir, "release"), "")
      expect(await waitForRunSentinel(join(runDir, "released.json"), Date.now() + 5_000, Date.now)).toBe("present")
    }
    expect(await readFile(join(runDir, "supervisor-stderr.log"), "utf8")).toContain("late supervisor stderr")
  }, 30_000)
})
