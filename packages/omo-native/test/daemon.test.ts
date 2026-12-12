import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { daemonFindings, runDaemonCommand } from "../bin/lib/daemon.js"
import { renderFindings } from "../bin/lib/diagnostics-findings.js"

// The doctor's daemon section as `omo doctor` prints it.
const daemonReportLines = (options: Parameters<typeof daemonFindings>[0]) => renderFindings(daemonFindings(options))

/**
 * `omo daemon` is a thin wrapper: every decision about who serves the socket belongs to the
 * engine's `senpi host`. These tests pin what the wrapper itself owes - which argv it builds,
 * which exit code a caller can branch on, and that it never invents its own ensure path.
 */

interface EngineCall {
  args: string[]
  env: Record<string, string>
}

function fakeEngine(result: { exitCode: number; stdout?: string; stderr?: string }) {
  const calls: EngineCall[] = []
  return {
    calls,
    run(args: string[], options: { env: Record<string, string> }) {
      calls.push({ args, env: options.env })
      return { exitCode: result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
    },
  }
}

function workspace(config?: Record<string, unknown>): { pluginRoot: string; agentDir: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-daemon-cli-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const pluginRoot = join(root, "plugin")
  const agentDir = join(root, "agent")
  mkdirSync(pluginRoot, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(pluginRoot, "daemon-launch-spec.json"),
    JSON.stringify({ schemaVersion: 1, argv: ["--mode", "rpc"], env: {} }),
  )
  if (config !== undefined) writeFileSync(join(agentDir, "omo.json"), JSON.stringify(config))
  return { pluginRoot, agentDir }
}

function capture() {
  const chunks: string[] = []
  return { chunks, write: (text: string) => void chunks.push(text), text: () => chunks.join("") }
}

type WarmAnswer =
  { kind: "warm"; state: "warmed" | "already_warm" } | { kind: "unsupported" } | { kind: "refused"; code: string }

/**
 * The thread SDK `omo daemon run` warms the daemon through after its ensure: records each warm and each dispose.
 * `hangs` names the call that never settles, as a warm or a store close stuck on a host that never answers.
 */
function warmingSdk(answer: WarmAnswer = { kind: "warm", state: "warmed" }, hangs?: "warm" | "dispose") {
  const events: string[] = []
  const never = new Promise<never>(() => {})
  return {
    events,
    threadSdk: async () => ({
      sdk: {
        warmDaemon: async () => {
          events.push("warm")
          return hangs === "warm" ? never : answer
        },
        dispose: async () => {
          events.push("dispose")
          if (hangs === "dispose") await never
        },
      },
    }),
  }
}

describe("omo daemon", () => {
  test("run delegates to the engine with the launch spec and the resolved policy", async () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 4242 }) })
    const stdout = capture()

    const exitCode = await runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(exitCode).toBe(0)
    expect(engine.calls).toHaveLength(1)
    expect(engine.calls[0]?.args).toEqual([
      "host",
      "ensure",
      "--json",
      "--launch-spec",
      join(pluginRoot, "daemon-launch-spec.json"),
      "--policy",
      "upgrade",
    ])
    expect(stdout.text()).toContain("daemon: start pid 4242")
  })

  describe("a reused host serving another runtime build than this install (#14375)", () => {
    const HOST_BUILD = `sha256:${"a".repeat(64)}`
    const INSTALLED_BUILD = `sha256:${"b".repeat(64)}`
    const reuse = (runtimeBuildId: string) =>
      JSON.stringify({
        action: "reuse",
        socket: "/agent/rpc/rpc.sock",
        pid: 77,
        instanceId: "inst-1",
        generation: 3,
        runtimeBuildId,
        clientRuntimeBuildId: INSTALLED_BUILD,
        reused: true,
      })
    const engineAnswering = (ensure: string, handover: { exitCode: number; stdout: string }) => {
      const calls: EngineCall[] = []
      return {
        calls,
        run(args: string[], options: { env: Record<string, string> }) {
          calls.push({ args, env: options.env })
          return args[1] === "ensure"
            ? { exitCode: 0, stdout: ensure, stderr: "" }
            : { exitCode: handover.exitCode, stdout: handover.stdout, stderr: "" }
        },
      }
    }
    const runWith = async (engine: ReturnType<typeof engineAnswering>, args: string[] = ["run"]) => {
      const { pluginRoot, agentDir } = workspace()
      const stdout = capture()
      const stderr = capture()
      const exitCode = await runDaemonCommand(args, {
        engine,
        pluginRoot,
        agentDir,
        env: {},
        stdout,
        stderr,
        platform: "darwin",
        threadSdk: warmingSdk().threadSdk,
      })
      return { exitCode, stdout: stdout.text(), stderr: stderr.text(), pluginRoot }
    }
    const pending = {
      exitCode: 0,
      stdout: JSON.stringify({ action: "handover_pending", handover: { state: "handover_pending" } }),
    }

    test("asks the engine to hand the host over to the installed build once it is idle", async () => {
      const engine = engineAnswering(reuse(HOST_BUILD), pending)
      const { exitCode, stdout, pluginRoot } = await runWith(engine)

      expect(exitCode).toBe(0)
      expect(engine.calls).toHaveLength(2)
      const handoff = engine.calls[1]?.args ?? []
      expect(handoff.slice(0, 3)).toEqual(["host", "handoff", "--json"])
      const flag = (name: string) => handoff[handoff.indexOf(name) + 1]
      expect(flag("--when")).toBe("idle")
      expect(flag("--if-instance")).toBe("inst-1")
      expect(flag("--if-generation")).toBe("3")
      expect(flag("--target-build")).toBe(INSTALLED_BUILD)
      expect(flag("--socket")).toBe("/agent/rpc/rpc.sock")
      expect(flag("--launch-spec")).toBe(join(pluginRoot, "daemon-launch-spec.json"))
      expect(flag("--operation")).toMatch(/\S/)
      expect(stdout).toContain("stale install")
    })

    test("a host already serving the installed build is reused without a handover", async () => {
      const engine = engineAnswering(reuse(INSTALLED_BUILD), pending)
      await runWith(engine)
      expect(engine.calls.map((call) => call.args[1])).toEqual(["ensure"])
    })

    test("--no-upgrade never touches the serving host", async () => {
      const engine = engineAnswering(reuse(HOST_BUILD), pending)
      await runWith(engine, ["run", "--no-upgrade"])
      expect(engine.calls.map((call) => call.args[1])).toEqual(["ensure"])
    })

    test("a refused handover is reported and the run still exits 0 on the host it reused", async () => {
      const refused = { exitCode: 3, stdout: JSON.stringify({ action: "refuse", reason: "handover_in_progress" }) }
      const { exitCode, stderr } = await runWith(engineAnswering(reuse(HOST_BUILD), refused))
      expect(exitCode).toBe(0)
      expect(stderr).toContain("handover_in_progress")
    })
  })

  test("--json prints the engine's line verbatim instead of the human summary", () => {
    const { pluginRoot, agentDir } = workspace()
    const line = JSON.stringify({ action: "reuse", pid: 77, instanceId: "abc" })
    const engine = fakeEngine({ exitCode: 0, stdout: line })
    const stdout = capture()

    runDaemonCommand(["run", "--json"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(stdout.text().trim()).toBe(line)
  })

  test("--no-upgrade downgrades the policy so an upgrade can never hand off", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "reuse", pid: 1 }) })

    runDaemonCommand(["run", "--no-upgrade"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(engine.calls[0]?.args).toContain("never")
  })

  test("omo.json task.host_engine_policy chooses the policy when no flag overrides it", () => {
    const { pluginRoot, agentDir } = workspace({ task: { host_engine_policy: "fallback" } })
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })

    runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(engine.calls[0]?.args).toContain("fallback")
  })

  test("task.host_idle_exit_ms reaches the engine", () => {
    const { pluginRoot, agentDir } = workspace({ task: { host_idle_exit_ms: 900_000 } })
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })

    runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(engine.calls[0]?.args).not.toContain("--idle-exit-ms")
    expect(engine.calls[0]?.env.SENPI_RPC_HOST_IDLE_EXIT_MS).toBe("900000")
  })

  test("--persistent stays an accepted wrapper-only no-op for the adopted engine", async () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })

    const exitCode = await runDaemonCommand(["run", "--persistent"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(exitCode).toBe(0)
    expect(engine.calls[0]?.args).not.toContain("--persistent")
  })

  // #13037 cold wake: a multi-session host loads omo only for an open or a warm, so `run` warms the daemon it ensured
  // and the daemon declares the delivery consumer with no session running.
  test("run warms the daemon it ensured through the thread SDK, then closes the SDK", async () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })
    const stderr = capture()
    const warm = warmingSdk()

    const exitCode = await runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr,
      platform: "darwin",
      threadSdk: warm.threadSdk,
    })

    expect(exitCode).toBe(0)
    expect(warm.events).toEqual(["warm", "dispose"])
    expect(stderr.text()).toBe("")
  })

  test.each([
    ["refuses the warm", { kind: "refused", code: "host_draining" } as const, "host_draining"],
    ["has no warm", { kind: "unsupported" } as const, "the engine has no warm"],
  ])("a daemon that %s is reported and the run still exits 0", async (_what, answer, reason) => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "reuse", pid: 9 }) })
    const stderr = capture()

    const exitCode = await runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr,
      platform: "darwin",
      threadSdk: warmingSdk(answer).threadSdk,
    })

    expect(exitCode).toBe(0)
    expect(stderr.text()).toContain(reason)
  })

  // #15984: the ensure answer is final once printed; a warm or a store close that never settles is given up after its
  // own bound with one stderr line, and nothing more is asked of the engine or the host.
  test.each([
    [
      "warm",
      "omo daemon: the daemon did not load omo (warm timed out after 20 ms); its delivery consumer starts with its first session\n",
    ],
    ["dispose", "omo daemon: closing the gateway store timed out after 20 ms; the daemon keeps serving\n"],
  ] as const)("a %s that never settles ends the run with ensure's answer after its bound", async (hangs, line) => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })
    const stdout = capture()
    const stderr = capture()
    const warm = warmingSdk(undefined, hangs)

    const exitCode = await runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr,
      platform: "darwin",
      threadSdk: warm.threadSdk,
      warmBoundMs: 20,
    })

    expect(exitCode).toBe(0)
    expect(stdout.text()).toBe("daemon: start pid 9\n")
    expect(stderr.text()).toBe(line)
    expect(warm.events).toEqual(["warm", "dispose"])
    expect(engine.calls.map((call) => call.args.slice(0, 2))).toEqual([["host", "ensure"]])
  })

  test("a run whose ensure the engine refused warms nothing", async () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 3, stdout: JSON.stringify({ action: "refuse" }) })
    const warm = warmingSdk()

    const exitCode = await runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr: capture(),
      platform: "darwin",
      threadSdk: warm.threadSdk,
    })

    expect(exitCode).toBe(3)
    expect(warm.events).toEqual([])
  })

  // omo#14191: a bare `daemon: refuse` in the session host unit's log hid why every ensure was refused for days.
  test("a refused run says why, where, and which host holds the socket", async () => {
    const { pluginRoot, agentDir } = workspace()
    const refusal = {
      action: "refuse",
      reason: "endpoint_occupied",
      detail: "no host registration names this socket",
      socket: "/h/.omo/agent/rpc/rpc.sock",
      host: { engineVersion: "2026.11.15-2", generation: 15, instanceId: "8b27df13" },
    }
    const engine = fakeEngine({ exitCode: 3, stdout: JSON.stringify(refusal) })
    const stdout = capture()

    const exitCode = await runDaemonCommand(["run", "--pinned"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      threadSdk: warmingSdk().threadSdk,
    })

    expect(exitCode).toBe(3)
    for (const part of [refusal.reason, refusal.detail, refusal.socket, "2026.11.15-2", "8b27df13"])
      expect(stdout.text()).toContain(part)
  })

  test("--foreground fails clearly because the adopted engine always detaches", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: "start", pid: 9 }) })
    const stderr = capture()

    const exitCode = runDaemonCommand(["run", "--foreground"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr,
      platform: "darwin",
    })

    expect(exitCode).toBe(2)
    expect(stderr.text()).toContain("--foreground")
    expect(engine.calls).toHaveLength(0)
  })

  test("attach is no longer a subcommand: usage exit, empty stdout, engine untouched, and stderr points to adopt", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: "" })
    const stdout = capture()
    const stderr = capture()

    const exitCode = runDaemonCommand(["attach", "--model", "x"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr,
      platform: "darwin",
    })

    expect(exitCode).toBe(2)
    expect(stdout.text()).toBe("")
    expect(stderr.text()).toContain("unknown subcommand 'attach'")
    expect(stderr.text()).toContain("omo daemon adopt <session>")
    expect(stderr.text()).not.toContain("attach ")
    expect(engine.calls).toHaveLength(0)
  })

  test("status exits 3 and says so in prose when no daemon answers", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 3, stdout: "", stderr: "no host" })
    const stdout = capture()

    const exitCode = runDaemonCommand(["status"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
    })

    expect(exitCode).toBe(3)
    expect(stdout.text()).toContain("daemon: not running")
  })

  test("windows has no unix socket to share, so the wrapper refuses with its own code", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: "" })
    const stderr = capture()

    const exitCode = runDaemonCommand(["run"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr,
      platform: "win32",
    })

    expect(exitCode).toBe(4)
    expect(engine.calls).toHaveLength(0)
    expect(stderr.text()).toContain("win32")
  })

  test("doctor reports one honest win32 line without probing the engine", () => {
    const engine = fakeEngine({ exitCode: 0, stdout: "" })

    const lines = daemonReportLines({
      engine,
      pluginRoot: "/p",
      agentDir: "/a",
      env: {},
      platform: "win32",
    })

    expect(lines).toEqual(["INFO Daemon: unavailable on win32 (no unix socket to share)"])
    expect(engine.calls).toHaveLength(0)
  })

  test("an unknown subcommand prints usage and exits 2 without touching the engine", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: "" })
    const stderr = capture()

    const exitCode = runDaemonCommand(["frobnicate"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout: capture(),
      stderr,
      platform: "darwin",
    })

    expect(exitCode).toBe(2)
    expect(engine.calls).toHaveLength(0)
    expect(stderr.text()).toContain("usage")
  })

  test("stop and handoff reach the engine as their own subcommands", () => {
    const { pluginRoot, agentDir } = workspace()
    for (const [command, expected] of [
      ["stop", "stop"],
      ["handoff", "handoff"],
    ] as const) {
      const engine = fakeEngine({ exitCode: 0, stdout: JSON.stringify({ action: expected }) })
      runDaemonCommand([command], {
        engine,
        pluginRoot,
        agentDir,
        env: {},
        stdout: capture(),
        stderr: capture(),
        platform: "darwin",
      })
      expect(engine.calls.at(-1)?.args.slice(0, 2)).toEqual(["host", expected])
    }
  })

  test("--help prints usage on stdout and exits 0", () => {
    const { pluginRoot, agentDir } = workspace()
    const engine = fakeEngine({ exitCode: 0, stdout: "" })
    const stdout = capture()

    const exitCode = runDaemonCommand(["--help"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
    })

    expect(exitCode).toBe(0)
    expect(engine.calls).toHaveLength(0)
    expect(stdout.text()).toContain("usage: omo daemon")
  })
})
