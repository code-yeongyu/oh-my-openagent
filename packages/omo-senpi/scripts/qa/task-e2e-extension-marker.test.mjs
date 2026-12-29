import { describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { testBudgetSignal } from "../../../../test-support/test-deadline"

import { checkExtensionSuppression, seedExtensionMarker } from "./task-e2e-extension-marker.mjs"

const hostTask = { execution_mode: "process", runner_kind: "host-session" }

describe("task-e2e extension discovery (#17036)", () => {
  test("#given two print parents #when a snapshot is cold #then only its own preparation is separate", () => {
    for (const spawn of ["", "prepare:spawn:11\n"]) {
      for (const resume of ["", "prepare:resume:22\n"]) {
        const log = `${spawn}spawn:11\n${resume}resume:22\n`
        expect(checkExtensionSuppression(log, hostTask)).toEqual({
          ok: true,
          loads: 2,
          preparations: Number(Boolean(spawn)) + Number(Boolean(resume)),
        })
      }
    }
  })

  test("#given unpaired, foreign or corrupt loads #when checked #then a total of two cannot mask a leak", () => {
    for (const log of [
      "",
      "spawn:11\n",
      "spawn:11\nhost:22\n",
      "spawn:11\nspawn:11\n",
      "resume:22\nspawn:11\n",
      "spawn:11\nresume:22\nhost:33\n",
      "prepare:host:11\nspawn:11\nresume:22\n",
      "prepare:spawn:33\nspawn:11\nresume:22\n",
      "prepare:spawn:11\nprepare:spawn:11\nspawn:11\nresume:22\n",
      "spawn:11\nprepare:spawn:11\nresume:22\n",
      "spawn:11\nresume:22\nprepare:resume:22\n",
      "spawn:11\nresume:22",
      "spawn:11\nresume:NaN\n",
    ]) {
      expect(checkExtensionSuppression(log, hostTask).ok, log).toBe(false)
    }
  })

  test("#given a missing or non-host child #when both parents load #then this is not task-host evidence", () => {
    for (const task of [
      undefined,
      { execution_mode: "in-process" },
      { execution_mode: "process", runner_kind: "child-process" },
    ]) {
      expect(checkExtensionSuppression("spawn:11\nresume:22\n", task).ok).toBe(false)
    }
  })

  test("#given the seeded factory #when a host prepares #then its load cannot pass as parent preparation", async () => {
    const root = mkdtempSync(join(tmpdir(), "task-e2e-marker-"))
    try {
      const provider = join(root, "parent provider.ts")
      const log = seedExtensionMarker({ root, agentDir: root }, provider)
      const invoke = (args, prepare = false) =>
        promisify(execFile)(
          "node",
          ["--input-type=module", "-e", 'import run from "./extensions/marker.js"; run()', "--", ...args],
          {
            cwd: root,
            env: { ...process.env, HOME: root, SENPI_RUNTIME_PREPARE_CHILD: prepare ? "1" : "0" },
            encoding: "utf8",
            signal: testBudgetSignal("extension marker factory"),
          },
        )
      const parent = ["-e", provider, "-p", "--mode", "json"]
      await invoke(parent)
      await invoke([...parent, "--session-id", "example"])
      const normal = readFileSync(log, "utf8")
      expect(checkExtensionSuppression(normal, hostTask).ok).toBe(true)
      await invoke(["-e", "daemon-copy.ts", "-p", "--mode", "json"], true)
      await invoke(["--mode", "rpc", "--listen", "example"])
      const leaked = readFileSync(log, "utf8")
      expect(leaked.slice(normal.length)).toMatch(/^prepare:host:\d+\nhost:\d+\n$/)
      expect(checkExtensionSuppression(leaked, hostTask).ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
