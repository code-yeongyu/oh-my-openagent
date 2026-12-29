/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type FallbackDriverOptions, runFallbackDriver } from "./task-runtime-fallback-driver"

// The wrapper's failure path is a process boundary: each case runs a real child script, never a mock of
// close/exit handling, so a lost exit code, a swallowed tail or a deleted evidence directory cannot hide.
const expected = [{ runner: "child-process", scenario: "user-fallback" }]
const passing = { result: "PASS", scenarios: [{ ...expected[0], result: "PASS", checks: { exit_zero: "PASS" } }] }
const realDriver = fileURLToPath(new URL("./task-runtime-fallback-e2e.mjs", import.meta.url))

type Fixture = {
  readonly root: string
  readonly outDir: string
  readonly evidenceRoot: string
  readonly run: (source: string, overrides?: Partial<FallbackDriverOptions>) => Promise<unknown>
  readonly retained: () => string
  readonly cleanup: () => void
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omo-fallback-driver-"))
  const outDir = join(root, "out")
  const evidenceRoot = join(root, "retained")
  mkdirSync(outDir)
  const env = { ...process.env, OUT: outDir }
  return {
    root,
    outDir,
    evidenceRoot,
    run: (source, overrides = {}) => {
      const script = join(root, `driver-${readdirSync(root).length}.cjs`)
      writeFileSync(script, `const fs=require("node:fs"),path=require("node:path");\n${source}\n`)
      return runFallbackDriver({
        command: process.execPath,
        args: [script],
        cwd: root,
        env,
        outDir,
        evidenceRoot,
        expected,
        timeoutMs: 15_000,
        ...overrides,
      })
    },
    retained: () => {
      const runs = existsSync(evidenceRoot) ? readdirSync(evidenceRoot) : []
      expect(runs).toHaveLength(1)
      return join(evidenceRoot, runs[0] ?? "")
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const writeVerdict = (value: unknown) =>
  `fs.writeFileSync(path.join(process.env.OUT,"verdict.json"),${JSON.stringify(JSON.stringify(value))});`

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("expected the fallback driver run to fail")
}

describe("fallback driver failure evidence", () => {
  test.each([
    { name: "a nonzero exit without a verdict", source: "process.exitCode=23;", reason: "exit code=23 signal=null" },
    {
      name: "a malformed verdict",
      source: `fs.writeFileSync(path.join(process.env.OUT,"verdict.json"),"{broken");`,
      reason: "aggregate verdict missing or malformed",
    },
    {
      name: "a verdict without scenarios",
      source: writeVerdict({ result: "PASS", scenarios: null }),
      reason: "aggregate verdict invalid",
    },
    {
      name: "a verdict missing an expected scenario",
      source: writeVerdict({ result: "PASS", scenarios: [] }),
      reason: "expected scenarios child-process/user-fallback",
    },
    {
      name: "a failed check behind a PASS result",
      source: writeVerdict({ ...passing, scenarios: [{ ...passing.scenarios[0], checks: { cleanup: "FAIL" } }] }),
      reason: "fallback scenario failure",
    },
    {
      name: "a nonzero exit after a passing verdict",
      source: `${writeVerdict(passing)}process.exitCode=9;`,
      reason: "exit code=9 signal=null",
    },
  ])(
    "#given $name #when the driver closes #then its reason, output tails and evidence survive",
    async ({ source, reason }) => {
      const f = fixture()
      try {
        // given / when
        const message = await failure(
          f.run(`console.log("driver stdout sentinel");console.error("driver stderr sentinel");${source}`),
        )

        // then
        expect(message).toContain(reason)
        expect(message).toContain("driver stdout sentinel")
        expect(message).toContain("driver stderr sentinel")
        const retained = f.retained()
        expect(message).toContain(`Retained fallback evidence: ${retained}`)
        expect(readFileSync(join(retained, "driver-diagnostics.txt"), "utf8")).toContain(reason)
      } finally {
        f.cleanup()
      }
    },
  )

  test.skipIf(process.platform === "win32")(
    "#given a driver killed by a signal #when it closes #then the signal is reported, not a missing file",
    async () => {
      const f = fixture()
      try {
        const message = await failure(f.run(`process.kill(process.pid,"SIGTERM");`))
        expect(message).toContain("exit code=null signal=SIGTERM")
        expect(message).toContain("aggregate verdict missing or malformed")
      } finally {
        f.cleanup()
      }
    },
  )

  test("#given a missing executable #when spawning fails #then the spawn error leads and evidence remains", async () => {
    const f = fixture()
    try {
      const message = await failure(f.run("", { command: join(f.root, "missing-driver") }))
      expect(message).toContain("fallback driver spawn error")
      expect(message).toContain("ENOENT")
      expect(message.indexOf("spawn error")).toBeLessThan(message.indexOf("aggregate verdict"))
      f.retained()
    } finally {
      f.cleanup()
    }
  })

  test("#given a driver that never finishes #when its deadline expires #then it is killed and the active scenario's task record is recovered", async () => {
    const f = fixture()
    try {
      // given: the driver has started its scenario in a sandbox under the TMPDIR it was handed, then hangs.
      const source = [
        `const stateDir=path.join(process.env.TMPDIR,"omo-senpi-qa-fixture","state");`,
        `fs.mkdirSync(path.join(stateDir,"tasks"),{recursive:true});fs.mkdirSync(path.join(stateDir,"logs"));`,
        `fs.writeFileSync(path.join(stateDir,"tasks","bg_fixture.json"),JSON.stringify({task_id:"bg_fixture",status:"running"}));`,
        `fs.writeFileSync(path.join(stateDir,"logs","bg_fixture.jsonl"),"task-start-event\\n");`,
        `fs.writeFileSync(path.join(process.env.OUT,"progress.json"),JSON.stringify({state:"RUNNING",active:{runner:"child-process",scenario:"user-fallback"},scenarios:[{runner:"child-process",scenario:"user-fallback",state:"RUNNING",stateDir}]}));`,
        `console.log("driver-pid="+process.pid);setInterval(()=>{},1000);`,
      ].join("")

      // when
      const message = await failure(f.run(source, { timeoutMs: 2_000 }))

      // then
      expect(message).toContain("fallback driver deadline expired after 2000ms")
      expect(message).toContain(`"active":{"runner":"child-process","scenario":"user-fallback"}`)
      const pid = Number(/driver-pid=(\d+)/.exec(message)?.[1])
      expect(pid).toBeGreaterThan(0)
      expect(() => process.kill(pid, 0)).toThrow()
      const scenarioDir = join(f.retained(), "child-process", "user-fallback")
      expect(JSON.parse(readFileSync(join(scenarioDir, "task.json"), "utf8")).status).toBe("running")
      expect(readFileSync(join(scenarioDir, "task.jsonl.log"), "utf8")).toBe("task-start-event\n")
    } finally {
      f.cleanup()
    }
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given sandbox cleanup fails #when the driver exits nonzero #then the exit, tails and retained evidence still survive",
    async () => {
      const f = fixture()
      let locked: string | undefined
      try {
        // given: the driver leaves an unreadable directory in its sandbox TMPDIR, so removing it throws EACCES.
        const source = [
          `const locked=path.join(process.env.TMPDIR,"locked");fs.mkdirSync(path.join(locked,"inner"),{recursive:true});`,
          `fs.writeFileSync(path.join(locked,"inner","file"),"x");fs.chmodSync(locked,0o000);`,
          `console.log("locked-dir="+locked);console.log("driver stdout sentinel");console.error("driver stderr sentinel");`,
          `process.exitCode=23;`,
        ].join("")

        // when
        const message = await failure(f.run(source))
        locked = /locked-dir=(\S+)/.exec(message)?.[1]

        // then
        expect(message).toContain("exit code=23 signal=null")
        expect(message).toContain("fallback sandbox cleanup failed")
        expect(message).toContain("driver stdout sentinel")
        expect(message).toContain("driver stderr sentinel")
        expect(readFileSync(join(f.retained(), "driver-diagnostics.txt"), "utf8")).toContain("exit code=23")
      } finally {
        if (locked !== undefined) {
          chmodSync(locked, 0o700)
          rmSync(join(locked, ".."), { recursive: true, force: true })
        }
        f.cleanup()
      }
    },
  )

  test("#given a driver that exits while its descendant still runs #when the wrapper finishes #then the descendant is stopped and an unrelated process survives", async () => {
    const f = fixture()
    const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
    try {
      // given: an unrelated process started by the test itself, outside the driver's tree.
      await new Promise<void>((resolve, reject) => {
        unrelated.once("spawn", resolve)
        unrelated.once("error", reject)
      })
      const source = [
        `const {spawn}=require("node:child_process");const ready=path.join(process.env.OUT,"descendant-ready");`,
        `const child=spawn(process.execPath,["-e","require('node:fs').writeFileSync(process.argv[1],'ready');setInterval(()=>{},1000)",ready],{stdio:["ignore","inherit","inherit"]});`,
        `console.log("descendant-pid="+child.pid);`,
        `const wait=setInterval(()=>{if(fs.existsSync(ready)){clearInterval(wait);process.exit(0)}},10);`,
      ].join("")

      // when
      const message = await failure(f.run(source, { timeoutMs: 3_000 }))

      // then
      const descendant = Number(/descendant-pid=(\d+)/.exec(message)?.[1])
      expect(descendant).toBeGreaterThan(0)
      expect(() => process.kill(descendant, 0)).toThrow()
      expect(unrelated.pid).toBeGreaterThan(0)
      expect(() => process.kill(Number(unrelated.pid), 0)).not.toThrow()
    } finally {
      const closed = new Promise((resolve) => unrelated.once("close", resolve))
      unrelated.kill("SIGKILL")
      await closed
      f.cleanup()
    }
  })

  test("#given secrets, large output and private files #when evidence is retained #then only bounded, redacted fixture files are kept", async () => {
    const f = fixture()
    try {
      // given
      const scenarioDir = join(f.outDir, "child-process", "user-fallback")
      mkdirSync(scenarioDir, { recursive: true })
      writeFileSync(join(scenarioDir, "auth.json"), "private-auth-sentinel")
      writeFileSync(join(scenarioDir, "env.txt"), "private-env-sentinel")
      writeFileSync(join(scenarioDir, "stderr.log"), "leaked fictional-secret-value")
      writeFileSync(join(scenarioDir, "verdict.json"), JSON.stringify({ credential_digest_before: "private-hash" }))
      mkdirSync(join(f.outDir, "child-process", "user-fallback", "agent"))
      writeFileSync(join(scenarioDir, "agent", "auth.json"), "private-agent-sentinel")

      // when
      const message = await failure(
        f.run(
          `console.log("x".repeat(100000)+"stdout-end");console.error(process.env.FAKE_API_KEY);console.error("Authorization: Bearer abc.def");process.exitCode=17;`,
          { env: { ...process.env, OUT: f.outDir, FAKE_API_KEY: "fictional-secret-value" } },
        ),
      )

      // then
      expect(message).toContain("exit code=17")
      expect(message).toContain("stdout-end")
      expect(message).toContain("[REDACTED]")
      expect(message).not.toContain("fictional-secret-value")
      expect(message).not.toContain("abc.def")
      expect(message.length).toBeLessThan(40_000)
      const retained = join(f.retained(), "child-process", "user-fallback")
      expect(readdirSync(retained).sort()).toEqual(["stderr.log", "verdict.json"])
      expect(readFileSync(join(retained, "stderr.log"), "utf8")).toBe("leaked [REDACTED]")
      expect(readFileSync(join(retained, "verdict.json"), "utf8")).not.toContain("private-hash")
    } finally {
      f.cleanup()
    }
  })

  test("#given a symlinked scenario directory #when evidence is retained #then nothing outside the output directory is read", async () => {
    const f = fixture()
    try {
      const outside = join(f.root, "private")
      mkdirSync(outside)
      for (const file of ["task.json", "task.jsonl.log", "stderr.log"]) {
        writeFileSync(join(outside, file), "outside-private-sentinel")
      }
      mkdirSync(join(f.outDir, "child-process"))
      symlinkSync(
        outside,
        join(f.outDir, "child-process", "user-fallback"),
        process.platform === "win32" ? "junction" : "dir",
      )
      const message = await failure(f.run("process.exitCode=31;"))
      expect(message).toContain("exit code=31")
      expect(message).not.toContain("outside-private-sentinel")
      const retained = f.retained()
      expect(existsSync(join(retained, "child-process", "user-fallback"))).toBe(false)
      expect(readFileSync(join(retained, "driver-diagnostics.txt"), "utf8")).not.toContain("outside-private-sentinel")
      expect(readdirSync(outside).sort()).toEqual(["stderr.log", "task.json", "task.jsonl.log"])
    } finally {
      f.cleanup()
    }
  })

  test("#given a passing driver #when every expected check passes #then its scenarios return and nothing is retained", async () => {
    const f = fixture()
    try {
      expect(await f.run(writeVerdict(passing))).toEqual(passing.scenarios)
      expect(existsSync(f.outDir)).toBe(false)
      expect(existsSync(f.evidenceRoot)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test.skipIf(process.platform === "win32")(
    "#given a driver group still visible after close #when its adopter reaps it #then success waits for group disappearance",
    async () => {
      const f = fixture()
      try {
        // The real driver exits normally. Keep the group visible for its first
        // probe, independently of how fast the CI runner reaps orphaned children.
        const source = `fs.writeFileSync("driver-pid",String(process.pid));${writeVerdict(passing)}`
        const probes: number[] = []
        const result = await f.run(source, {
          probeGroup: (target) => {
            probes.push(target)
            // What a group of ended, not yet reaped processes answers on each platform.
            if (probes.length === 1 && process.platform === "darwin")
              throw Object.assign(new Error("only ended processes are left"), { code: "EPERM" })
            if (probes.length === 1) return
            process.kill(target, 0)
          },
        })
        const pid = Number(readFileSync(join(f.root, "driver-pid"), "utf8"))
        expect(pid).toBeGreaterThan(1)
        expect(probes).toEqual([-pid, -pid])
        expect(result).toEqual(passing.scenarios)
      } finally {
        f.cleanup()
      }
    },
  )

  test.skipIf(process.platform !== "linux")(
    "#given group disappearance cannot be verified #when the driver passes #then cleanup still fails with evidence",
    async () => {
      const f = fixture()
      try {
        const message = await failure(
          f.run(writeVerdict(passing), {
            probeGroup: () => {
              throw Object.assign(new Error("group probe denied"), { code: "EPERM" })
            },
          }),
        )
        expect(message).toContain("process tree cleanup failed")
        expect(readFileSync(join(f.retained(), "driver-diagnostics.txt"), "utf8")).toContain("group probe denied")
      } finally {
        f.cleanup()
      }
    },
  )

  test("#given the real driver cannot start Senpi #when it finishes #then retained progress names the scenario and its spawn failure", async () => {
    const f = fixture()
    try {
      // when: the actual driver script runs one scenario against a missing binary; no plugin or provider is touched.
      const message = await failure(
        runFallbackDriver({
          command: process.execPath,
          args: [realDriver],
          cwd: f.root,
          env: {
            ...process.env,
            HOME: f.root,
            USERPROFILE: f.root,
            SENPI_BIN: join(f.root, "missing-senpi"),
            TASK_RUNTIME_FALLBACK_OUT_DIR: f.outDir,
            TASK_RUNTIME_FALLBACK_RUNNERS: "child-process",
            TASK_RUNTIME_FALLBACK_SCENARIOS: "user-fallback",
          },
          outDir: f.outDir,
          evidenceRoot: f.evidenceRoot,
          expected,
          timeoutMs: 15_000,
        }),
      )

      // then
      expect(message).toContain("exit code=1")
      const progress = JSON.parse(readFileSync(join(f.retained(), "progress.json"), "utf8"))
      // FAIL when the scenario finished its checks, ERROR when its own sandbox sweep could not run; either way the
      // scenario is no longer RUNNING and its spawn failure is on record.
      expect(["FAIL", "ERROR"]).toContain(progress.state)
      expect(progress.scenarios).toEqual([
        expect.objectContaining({
          ...expected[0],
          state: expect.stringMatching(/^(FAIL|ERROR)$/),
          process: expect.objectContaining({
            code: null,
            error: expect.stringContaining("missing-senpi"),
            timed_out: false,
          }),
        }),
      ])
    } finally {
      f.cleanup()
    }
  })
})
