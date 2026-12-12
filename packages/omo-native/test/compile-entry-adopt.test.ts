import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { buildSenpiArgs, runCompiledLauncher, shouldPrintCompiledBanner } from "../compile-entry"
import { INTERNAL_SUPERVISOR_FLAG, isInternalSupervisorLaunch } from "../supervisor-fast-path"

/**
 * The compiled binary's `omo daemon adopt`: the released session becomes this process's own launch
 * (argv rewritten, cwd moved to the session's directory), and the user's queued messages replayed
 * after `--` stay messages - none of the launch-time argv scans may read one as a flag.
 */

const roots: string[] = []
const temp = () => {
  const root = realpathSync(mkdtempSync(join(homedir(), "omo-compile-adopt-test-")))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function releasingSdk(cwd: string, userMessages: readonly string[]) {
  return {
    locate: async () => ({
      kind: "ok",
      thread: {
        thread_id: "dur-host",
        title: "host lane",
        cwd,
        status: "live",
        session_path: "/sessions/dur-host.jsonl",
        endpoint: { kind: "rpc_host", socket: "/agent/rpc/shards/i-0123456789abcdef.sock", routing_id: "rpc-1" },
        surface: "desktop",
        alive: true,
      },
    }),
    release: async () => ({
      success: true,
      data: {
        released: true,
        session_path: "/sessions/dur-host.jsonl",
        attachments: 0,
        dropped: { deliveries: [], user_messages: userMessages },
      },
    }),
    dispose: async () => undefined,
  }
}

// #15984: an `omo daemon` answer ends the compiled process, so nothing the command left open (a warm given up on its
// bound) keeps it alive; a usage error is the answer that reaches the exit without an engine.
describe("compiled omo daemon answer", () => {
  test("#given a daemon command that answers an exit code #when it returns #then the process ends with that code", async () => {
    // given
    const execDir = temp()
    writeFileSync(join(execDir, "package.json"), JSON.stringify({ version: "1.2.3-test.0" }))
    const savedExitCode = process.exitCode
    const exits: number[] = []
    try {
      // when
      const handled = await runCompiledLauncher(
        ["daemon", "frobnicate"],
        execDir,
        "2026.9.29",
        undefined,
        {},
        {
          exit: (code) => void exits.push(code),
        },
      )
      // then
      expect({ handled, exitCode: process.exitCode, exits }).toEqual({ handled: true, exitCode: 2, exits: [2] })
    } finally {
      process.exitCode = savedExitCode
    }
  })
})

describe("compiled omo daemon adopt", () => {
  test("#given queued messages that read as launcher flags #when adopted #then the session resumes in its own directory with the plugin, and they stay messages", async () => {
    // given
    const execDir = temp()
    const sessionCwd = temp()
    writeFileSync(join(execDir, "package.json"), JSON.stringify({ version: "1.2.3-test.0" }))
    const sdk = releasingSdk(sessionCwd, ["--no-extensions", "   ", INTERNAL_SUPERVISOR_FLAG, "--mode", "rpc"])
    const savedArgv = [...process.argv]
    const savedCwd = process.cwd()
    const savedExitCode = process.exitCode
    const exits: number[] = []
    try {
      // when
      const handled = await runCompiledLauncher(
        ["daemon", "adopt", "dur-host"],
        execDir,
        "2026.9.29",
        undefined,
        {},
        { threadSdk: async () => ({ sdk }), exit: (code) => void exits.push(code) },
      )
      const launch = process.argv.slice(2)
      const cwd = process.cwd()
      // then
      if (process.platform === "win32") {
        // win32 has no task host to adopt from: `omo daemon` answers unsupported (exit 4) and launches nothing
        expect({ handled, exitCode: process.exitCode, exits, launch, cwd: realpathSync(cwd) }).toEqual({
          handled: true,
          exitCode: 4,
          exits: [4],
          launch: savedArgv.slice(2),
          cwd: realpathSync(savedCwd),
        })
        return
      }
      expect(handled).toBe(false)
      expect(exits).toEqual([])
      expect(launch).toEqual([
        "--session",
        "/sessions/dur-host.jsonl",
        "--",
        "--no-extensions",
        INTERNAL_SUPERVISOR_FLAG,
        "--mode",
        "rpc",
      ])
      expect(realpathSync(cwd)).toBe(sessionCwd)
      expect(buildSenpiArgs(launch, execDir)).toEqual(["--extension", join(execDir, "plugin"), ...launch])
      expect(shouldPrintCompiledBanner(launch, true)).toBe(true)
      expect(isInternalSupervisorLaunch(launch)).toBe(false)
    } finally {
      process.argv.splice(0, process.argv.length, ...savedArgv)
      process.chdir(savedCwd)
      process.exitCode = savedExitCode
    }
  })

  test("#given the launch's own flags before -- #when scanned #then they still decide the extension list, the banner and the supervisor route", () => {
    expect(buildSenpiArgs(["--no-extensions", "--", "hi"], "/provisioned")).toEqual(["--no-extensions", "--", "hi"])
    expect(buildSenpiArgs(["--mode", "rpc", "--no-extensions", "--", "x"], "/provisioned")).toEqual([
      "--mode",
      "rpc",
      "--no-extensions",
      "--",
      "x",
    ])
    expect(buildSenpiArgs(["-p", "hi", "--", "--no-extensions"], "/provisioned")).toEqual([
      "--extension",
      join("/provisioned", "plugin"),
      "-p",
      "hi",
      "--",
      "--no-extensions",
    ])
    expect(shouldPrintCompiledBanner(["--mode", "rpc", "--", "hi"], true)).toBe(false)
    expect(isInternalSupervisorLaunch(["--extension", "/p", INTERNAL_SUPERVISOR_FLAG, "--", "hi"])).toBe(true)
  })
})
