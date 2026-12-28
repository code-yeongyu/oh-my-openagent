import { type ChildProcess, type SpawnOptions } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentSessionEvent } from "@code-yeongyu/senpi"
import { afterEach, describe, expect, test } from "bun:test"

import { RunnerError } from "./in-process/runner-error"
import type { RpcSpawnDescriptor } from "./rpc/spawn"
import { mapExitOutcomeToError } from "./rpc/exit-mapping"
import { stopFakeChild } from "./rpc/__fixtures__/stop-fake-child"
import { spawnFakeChild } from "./rpc/__fixtures__/spawn-fake"
import { RpcProcessRunner } from "./rpc-process"
import type { RpcRunnerSpec } from "./types"

const isWin32 = process.platform === "win32"
const children: ChildProcess[] = []
const tmpDirs: string[] = []

function makeSpec(overrides: Partial<RpcRunnerSpec> = {}): RpcRunnerSpec {
  const stateDir = mkdtempSync(join(tmpdir(), "senpi-task-rpc-"))
  tmpDirs.push(stateDir)
  return { task_id: "st_deadbeef", cwd: process.cwd(), state_dir: stateDir, prompt: "hello", ...overrides }
}

function makeRunner(extra: { heartbeatIntervalMs?: number; now?: () => number } = {}): {
  runner: RpcProcessRunner
  captured: () => RpcSpawnDescriptor | undefined
} {
  let captured: RpcSpawnDescriptor | undefined
  const runner = new RpcProcessRunner({
    ...extra,
    spawnChild: (descriptor) => {
      captured = descriptor
      const child = spawnFakeChild(descriptor.env)
      children.push(child)
      return child
    },
  })
  return { runner, captured: () => captured }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition")
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

afterEach(async () => {
  while (children.length > 0) {
    const child = children.pop()
    if (child) {
      await stopFakeChild(child)
    }
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("RpcProcessRunner", () => {
  test("#given an opted-out process child and a default sibling #when they launch #then only its argv disables builtin rules", async () => {
    const persona = { toolAllowlist: ["read"], toolDenylist: ["write"], instructions: "synthetic-agent-instructions" }
    const optedOut = makeRunner()
    const sibling = makeRunner()
    const policy = { rules: false } as const
    await Promise.all([
      optedOut.runner.start(makeSpec({ ...persona, ...policy, prompt: "finish:done" })),
      sibling.runner.start(makeSpec({ ...persona, prompt: "finish:done" })),
    ])

    const disabled = optedOut.captured()
    const control = sibling.captured()
    expect(disabled?.args.filter((arg) => arg === "--pi-rules-disabled")).toHaveLength(1)
    expect(disabled?.args.filter((arg) => arg !== "--pi-rules-disabled")).toEqual(control?.args.slice())
    expect(control?.args).not.toContain("--pi-rules-disabled")
    expect(control?.args).not.toContain("--no-context-files")
    expect(control?.args).toEqual(
      expect.arrayContaining([
        "--append-system-prompt",
        persona.instructions,
        "--tools",
        "read",
        "--exclude-tools",
        "write",
      ]),
    )
    const { SENPI_CODING_AGENT_SESSION_DIR: _disabledDir, ...disabledEnv } = disabled?.env ?? {}
    const { SENPI_CODING_AGENT_SESSION_DIR: _controlDir, ...controlEnv } = control?.env ?? {}
    expect(disabledEnv).toEqual(controlEnv)
  })

  test.each([
    ["with a transcript", true],
    ["without a transcript", false],
  ] as const)(
    "#given an opted-out child bound to a recorded host #when a dedicated runner starts it %s #then it refuses without launching",
    async (_scenario, withTranscript) => {
      // given
      let launches = 0
      const runner = new RpcProcessRunner({
        spawnChild: () => {
          launches += 1
          throw new Error("attempted to launch on a different endpoint")
        },
      })
      const spec = makeSpec({ rules: false, hostSocket: join(tmpdir(), "recorded.sock") })

      // when
      const error = await runner
        .start(withTranscript ? { ...spec, resumeSessionPath: join(spec.state_dir, "recorded.jsonl") } : spec)
        .catch((error: unknown) => error)

      // then
      expect(launches).toBe(0)
      expect(RunnerError.is(error)).toBe(true)
      expect(error).toMatchObject({ failure: { kind: "host_unavailable", reason: "host_incompatible" } })
    },
  )

  test("#given the default RPC child spawner #when started #then Windows hides the child console", async () => {
    let capturedOptions: SpawnOptions | undefined
    const runner = new RpcProcessRunner({
      spawnProcess: (_command, _args, options) => {
        capturedOptions = options
        const child = spawnFakeChild()
        children.push(child)
        return child
      },
    })

    await runner.start(makeSpec())

    expect(capturedOptions).toMatchObject({
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    })
  })

  test("#given a completing child #when started #then the handle reports final text and a clean exit", async () => {
    // given
    const { runner } = makeRunner()

    // when
    const handle = await runner.start(makeSpec({ prompt: "finish:final answer" }))
    await handle.waitForIdle()
    const outcome = await handle.waitForExit()

    // then
    expect(handle.lastAssistantText()).toBe("final answer")
    expect(handle.pid).toBeDefined()
    expect(outcome.kind).toBe("clean")
    expect(mapExitOutcomeToError(outcome, { alreadyTerminal: true })).toBeNull()
  })

  test("#given a busy child #when steered #then the steer is acked while the turn is in flight", async () => {
    // given
    const { runner } = makeRunner()
    const handle = await runner.start(makeSpec({ prompt: "hold" }))
    const events: AgentSessionEvent[] = []
    handle.subscribe((event) => events.push(event))

    // when
    await handle.steer("mid-course")

    // then
    await waitFor(() => events.some((e) => e.type === "queue_update"))
    const queued = events.find((e) => e.type === "queue_update")
    expect(queued && "steering" in queued ? queued.steering : []).toContain("mid-course")
  })

  test("#given a busy child #when followUp is sent #then it is routed as a prompt with followUp streaming behavior", async () => {
    // given
    const { runner } = makeRunner()
    const handle = await runner.start(makeSpec({ prompt: "hold" }))
    const events: AgentSessionEvent[] = []
    handle.subscribe((event) => events.push(event))

    // when
    await handle.followUp("later note")

    // then
    await waitFor(() => events.some((e) => e.type === "queue_update" && "followUp" in e && e.followUp.length > 0))
    const queued = events.find((e) => e.type === "queue_update" && "followUp" in e && e.followUp.length > 0)
    expect(queued && "followUp" in queued ? queued.followUp : []).toContain("later note")
  })

  test.skipIf(isWin32)(
    "#given a child killed by signal #when it exits #then the outcome is killed and maps to status error with killed:true",
    async () => {
      // given
      const { runner } = makeRunner()

      // when
      const handle = await runner.start(makeSpec({ prompt: "diesignal" }))
      const outcome = await handle.waitForExit()

      // then
      expect(outcome.kind).toBe("killed")
      expect(outcome.facts.signal).toBe("SIGKILL")
      expect(outcome.facts.pid).toBeDefined()
      const mapped = mapExitOutcomeToError(outcome, { alreadyTerminal: false })
      expect(mapped?.status).toBe("error")
      expect(mapped?.killed).toBe(true)
    },
  )

  test("#given the initial prompt rejects while the child is alive #when startup cleans up #then the failure records alive and no cleanup exit", async () => {
    // given: force the stdin write to reject without changing the child's live exit state.
    const runner = new RpcProcessRunner({
      modelAdmission: async () => {},
      buildSpawn: (spec) => ({ command: process.execPath, args: [], cwd: spec.cwd, env: process.env }),
      spawnChild: () => {
        const child = spawnFakeChild()
        children.push(child)
        const stdin = child.stdin
        if (stdin === null) throw new Error("fake child stdin was not piped")
        const write = (...args: unknown[]): boolean => {
          const callback = args.findLast((value): value is (error: Error) => void => typeof value === "function")
          callback?.(new Error("synthetic prompt rejection"))
          return false
        }
        Object.defineProperty(stdin, "write", { value: write })
        return child
      },
    })

    // when / then
    const failure = await runner.start(makeSpec()).catch((error: unknown) => error)
    expect(failure).toMatchObject({
      failure: {
        kind: "child-prompt-failed",
        rejected_while: "alive",
      },
    })
    expect(failure).not.toMatchObject({ failure: { exit: expect.anything() } })
    await runner.settleTeardowns()
  })

  test("#given a failed resume and held teardown #when reopening could retry #then rejection awaits termination", async () => {
    const release = Promise.withResolvers<void>()
    const terminating = Promise.withResolvers<void>()
    let terminated = false
    let rejected = false
    const runner = new RpcProcessRunner({
      modelAdmission: async () => {},
      spawnChild: () => {
        const child = spawnFakeChild()
        children.push(child)
        if (child.stdin === null) throw new Error("fake child stdin was not piped")
        Object.defineProperty(child.stdin, "write", {
          value: (...args: unknown[]): boolean => {
            const callback = args.findLast((value): value is (error: Error) => void => typeof value === "function")
            callback?.(new Error("synthetic switch_session refusal"))
            return false
          },
        })
        return child
      },
      terminateChild: async (child) => {
        terminating.resolve()
        await release.promise
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
        child.kill("SIGTERM")
        await exited
        terminated = true
      },
    })
    const start = runner
      .start(makeSpec({ resumeSessionPath: join(tmpdir(), "held-resume.jsonl") }))
      .catch((error: unknown) => {
        rejected = true
        expect(terminated).toBe(true)
        return error
      })
    try {
      await terminating.promise
      expect(rejected).toBe(false)
    } finally {
      release.resolve()
    }
    expect(await start).toMatchObject({ failure: { kind: "session_unavailable", rejected_while: "alive" } })
    expect(terminated).toBe(true)
  })

  test("#given a child that exits nonzero before terminal #when it crashes #then the outcome carries the stderr tail", async () => {
    // given
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on("unhandledRejection", onRejection)
    const { runner } = makeRunner()

    // when
    const start = runner.start(makeSpec({ prompt: "crash:4:boom stderr detail" }))
    await expect(start).rejects.toMatchObject({
      failure: {
        kind: "child-prompt-failed",
        message: expect.stringContaining("boom stderr detail"),
        rejected_while: "exited",
        exit: { kind: "crashed", code: 4, signal: null },
      },
    })
    await Promise.resolve()
    process.off("unhandledRejection", onRejection)

    // then
    expect(rejections).toEqual([])
  })

  test("#given a resident child #when heartbeats poll #then lastSeen and sessionId are recorded", async () => {
    // given
    let signalHeartbeat: (() => void) | undefined
    const heartbeatObserved = new Promise<void>((resolve) => {
      signalHeartbeat = resolve
    })
    const observedAt = 123_456
    const { runner } = makeRunner({
      heartbeatIntervalMs: 20,
      now: () => {
        signalHeartbeat?.()
        return observedAt
      },
    })
    const handle = await runner.start(makeSpec({ prompt: "hold" }))

    // when
    await Promise.race([
      heartbeatObserved,
      new Promise<never>((_, reject) => {
        const timeout = setTimeout(() => reject(new Error("timed out waiting for heartbeat update")), 2_000)
        timeout.unref?.()
      }),
    ])

    // then
    expect(handle.lastSeen()).toBe(observedAt)
    expect(handle.sessionId).toBe("fake-session")
  })

  test("#given a spawn #when the descriptor is built #then the child gets an isolated session dir, not the real HOME", async () => {
    // given
    const { runner, captured } = makeRunner()
    const spec = makeSpec({ prompt: "hold" })

    // when
    const handle = await runner.start(spec)
    const descriptor = captured()

    // then
    expect(handle.pid).toBeDefined()
    const sessionDir = descriptor?.env.SENPI_CODING_AGENT_SESSION_DIR ?? ""
    expect(sessionDir.startsWith(join(spec.state_dir, "sessions", spec.task_id))).toBe(true)
    expect(sessionDir.startsWith(join(homedir(), ".senpi"))).toBe(false)
    expect(descriptor?.cwd).toBe(spec.cwd)
  })

  test("#given an idle resident child #when revived with a follow-up #then waitForIdle re-arms for the new turn instead of the consumed first idle", async () => {
    // given a first turn that completed while the child stays resident
    const { runner } = makeRunner()
    const handle = await runner.start(makeSpec({ prompt: "first" }))
    await handle.waitForIdle()
    expect(handle.lastAssistantText()).toBe("first")

    // when a follow-up revives the idle child
    await handle.followUp("second")

    // then the already-consumed first idle must NOT satisfy the re-armed waitForIdle
    const nextIdle = handle.waitForIdle()
    const raced = await Promise.race([
      nextIdle.then(() => "resolved" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
    ])
    expect(raced).toBe("pending")

    // and the re-armed waitForIdle resolves once the new turn actually completes
    await handle.steer("complete")
    await nextIdle
    expect(handle.lastAssistantText()).toBe("steered-complete")
  })

  test("#given prior assistant text #when a revived turn produces no output #then the stale text cannot become a fresh success", async () => {
    // given
    const { runner } = makeRunner()
    const handle = await runner.start(makeSpec({ prompt: "first" }))
    if (handle.waitForOutcome === undefined) throw new Error("waitForOutcome was not exposed")
    expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "first" })

    // when
    await handle.followUp("empty-followup")
    const outcome = await handle.waitForOutcome()

    // then
    expect(outcome).toMatchObject({
      status: "error",
      failure: { kind: "child-turn-failed", message: "RPC child turn produced no assistant output" },
    })
    expect(handle.lastAssistantText()).toBe("first")
  })

  test("#given inheritedExtensions and a spec without its own extensions #when started #then the child spec carries the inherited entries", async () => {
    // given
    let seen: RpcRunnerSpec | undefined
    const runner = new RpcProcessRunner({
      inheritedExtensions: ["/tmp/mock.ts"],
      buildSpawn: (spec) => {
        seen = spec
        return { command: "/bin/true", args: [], cwd: spec.cwd, env: {} }
      },
      spawnChild: (descriptor) => {
        const child = spawnFakeChild(descriptor.env)
        children.push(child)
        return child
      },
    })

    // when
    await runner.start(makeSpec())

    // then
    expect(seen?.extensions).toEqual(["/tmp/mock.ts"])
  })

  test("#given a spec that already carries extensions #when started #then inheritedExtensions do NOT override them", async () => {
    // given
    let seen: RpcRunnerSpec | undefined
    const runner = new RpcProcessRunner({
      inheritedExtensions: ["/tmp/inherited.ts"],
      buildSpawn: (spec) => {
        seen = spec
        return { command: "/bin/true", args: [], cwd: spec.cwd, env: {} }
      },
      spawnChild: (descriptor) => {
        const child = spawnFakeChild(descriptor.env)
        children.push(child)
        return child
      },
    })

    // when
    await runner.start(makeSpec({ extensions: ["/tmp/explicit.ts"] }))

    // then
    expect(seen?.extensions).toEqual(["/tmp/explicit.ts"])
  })
})
