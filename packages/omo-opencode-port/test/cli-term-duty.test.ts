// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.ts"
import { TERM_USAGE, runTermCli } from "../src/cli/term.ts"
import { runDutyCli } from "../src/cli/duty.ts"
import {
  HC_INSTALL_HINT,
  HC_MISSING_ERROR,
  type TermGatewayPort,
  type TermGatewayRunner,
} from "../src/features/term-gateway.ts"
import { addBacklog, getBacklog, listBacklog } from "../src/features/dori-backlog.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface PortCall {
  method: string
  input: unknown
}

function makeFakePort(overrides: Partial<TermGatewayPort> = {}): { port: TermGatewayPort; calls: PortCall[] } {
  const calls: PortCall[] = []
  const port: TermGatewayPort = {
    ledgerPath: "/tmp/fake-term/ledger.json",
    resolveBinary: () => "/fake/bin/hc",
    probe: () => ({ present: true, binary: "/fake/bin/hc" }),
    list: async (input) => {
      calls.push({ method: "list", input: { ...input } })
      return {
        ok: true,
        terminals: [
          { id: "t-1", name: "build", status: "running", cwd: "/work", label: "space=work", pid: 42 },
          { id: "t-2", status: "idle" },
        ],
        count: 2,
      }
    },
    run: async (input) => {
      calls.push({ method: "run", input: { ...input, argv: input.argv !== undefined ? [...input.argv] : undefined } })
      return { ok: true, id: "t-9", name: input.name, ledgerRecorded: true }
    },
    read: async (input) => {
      calls.push({ method: "read", input: { ...input } })
      return { ok: true, id: input.id, text: "line one\nline two\n" }
    },
    send: async (input) => {
      calls.push({ method: "send", input: { ...input } })
      return { ok: true, id: input.id }
    },
    wait: async (input) => {
      calls.push({ method: "wait", input: { ...input } })
      return { ok: true, id: input.id, output: "finished cleanly", terminalStatus: "exited", exitCode: 0 }
    },
    listOpenedTerminals: () => [{ id: "t-known", openedAt: "2026-01-01T00:00:00.000Z" }],
    hasOpenedTerminal: (id) => id === "t-known",
    recordOpenedTerminal: () => undefined,
    ...overrides,
  }
  return { port, calls }
}

interface RunnerCall {
  binary: string
  args: string[]
  timeoutMs: number
}

function makeRecordingRunner(result: { status: number; stdout: string; stderr: string }): {
  runner: TermGatewayRunner
  calls: RunnerCall[]
} {
  const calls: RunnerCall[] = []
  const runner: TermGatewayRunner = (binary, args, options) => {
    calls.push({ binary, args: [...args], timeoutMs: options.timeoutMs })
    return result
  }
  return { runner, calls }
}

describe("term CLI", () => {
  test("#given a fake port #when term list --name runs #then the port receives the filter and entries print", async () => {
    // given
    const { port, calls } = makeFakePort()

    // when
    const result = await runTermCli(["list", "--name", "build"], { port })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: "list", input: { name: "build" } }])
    const out = result.lines.join("\n")
    expect(out).toContain("term list: 2 terminal(s)")
    expect(out).toContain("terminal t-1")
    expect(out).toContain("name: build")
    expect(out).toContain("status: running")
    expect(out).toContain("terminal t-2")
  })

  test("#given a fake port #when term run with flags and command tokens runs #then argv tokens reach the port and the command is not echoed", async () => {
    // given
    const { port, calls } = makeFakePort()

    // when
    const result = await runTermCli(["run", "--bg", "--name", "build", "--cwd", "/work", "--label", "space=work", "echo", "hello", "--flag"], {
      port,
    })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([
      { method: "run", input: { argv: ["echo", "hello", "--flag"], bg: true, name: "build", cwd: "/work", label: "space=work" } },
    ])
    const out = result.lines.join("\n")
    expect(out).toContain("term run: started")
    expect(out).toContain("terminal id: t-9")
    expect(out).toContain("term run ledger: recorded")
    expect(out).not.toContain("hello")
  })

  test("#given a fake port #when term read --lines runs #then lines pass through and text prints", async () => {
    // given
    const { port, calls } = makeFakePort()

    // when
    const result = await runTermCli(["read", "t-1", "--lines", "1"], { port })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: "read", input: { id: "t-1", lines: 1 } }])
    const out = result.lines.join("\n")
    expect(out).toContain("term read: t-1")
    expect(out).toContain("line one")
    expect(out).toContain("line two")
  })

  test("#given a fake port #when term send --wait runs #then joined text reaches the port and is never echoed", async () => {
    // given
    const { port, calls } = makeFakePort()

    // when
    const result = await runTermCli(["send", "--wait", "t-1", "hello", "world"], { port })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: "send", input: { id: "t-1", text: "hello world", wait: true } }])
    const out = result.lines.join("\n")
    expect(out).toContain("term send: sent")
    expect(out).toContain("terminal id: t-1")
    expect(out).not.toContain("hello world")
  })

  test("#given a fake port #when term wait runs #then the port receives the id and status plus output print", async () => {
    // given
    const { port, calls } = makeFakePort()

    // when
    const result = await runTermCli(["wait", "t-1"], { port })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: "wait", input: { id: "t-1" } }])
    const out = result.lines.join("\n")
    expect(out).toContain("term wait: done")
    expect(out).toContain("term wait status: exited")
    expect(out).toContain("term wait exitCode: 0")
    expect(out).toContain("finished cleanly")
  })

  test("#given a fake port returning the absent-hc refusal shape #when term list runs #then exit 1 names hc and the install hint", async () => {
    // given
    const { port } = makeFakePort({
      list: async () => ({ ok: false, error: HC_MISSING_ERROR, hint: HC_INSTALL_HINT, missingBinary: "hc" }),
    })

    // when
    const result = await runTermCli(["list"], { port })

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("hc binary not found on PATH")
    expect(out).toContain("Install hc")
    expect(out).not.toContain("unknown command")
    expect(out).not.toContain("unknown term subcommand")
  })

  test("#given no injected port and an absent hc binary #when term list runs #then the factory port refuses naming hc and the runner never fires", async () => {
    // given
    const dir = makeTempDir("omo-cli-term-absent-")
    const { runner, calls } = makeRecordingRunner({ status: 0, stdout: "", stderr: "" })

    // when
    const result = await runTermCli(["list"], { runner, whichFn: () => null, ledgerPath: join(dir, "ledger.json") })

    // then
    expect(result.code).toBe(1)
    expect(calls).toEqual([])
    const out = result.lines.join("\n")
    expect(out).toContain("hc binary not found on PATH")
    expect(out).toContain("Install hc")
  })

  test("#given a terminal outside the opener ledger #when term kill runs #then refusal names the ledger and the runner never fires", async () => {
    // given
    const { port } = makeFakePort()
    const { runner, calls } = makeRecordingRunner({ status: 0, stdout: "", stderr: "" })

    // when
    const result = await runTermCli(["kill", "t-stranger"], { port, runner })

    // then
    expect(result.code).toBe(1)
    expect(calls).toEqual([])
    const out = result.lines.join("\n")
    expect(out).toContain("opener ledger")
    expect(out).toContain("t-stranger")
    expect(out).toContain("did not open")
  })

  test("#given a ledger terminal and a present hc #when term kill runs #then hc kill argv fires through the runner", async () => {
    // given
    const { port } = makeFakePort()
    const { runner, calls } = makeRecordingRunner({ status: 0, stdout: "", stderr: "" })

    // when
    const result = await runTermCli(["kill", "t-known"], { port, runner })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["kill", "t-known"], timeoutMs: 30000 }])
    const out = result.lines.join("\n")
    expect(out).toContain("term kill: killed")
    expect(out).toContain("terminal id: t-known")
  })

  test("#given a ledger terminal #when term remove runs #then hc rm argv fires through the runner", async () => {
    // given (real hc spells the verb "rm"; the old "remove" expectation encoded an inferred shape)
    const { port } = makeFakePort()
    const { runner, calls } = makeRecordingRunner({ status: 0, stdout: "", stderr: "" })

    // when
    const result = await runTermCli(["remove", "t-known"], { port, runner })

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["rm", "t-known"], timeoutMs: 30000 }])
    expect(result.lines.join("\n")).toContain("term remove: removed")
  })

  test("#given an absent hc binary #when term kill runs #then refusal names hc before the runner and before the ledger guard fires the runner", async () => {
    // given
    const { port } = makeFakePort({ resolveBinary: () => undefined })
    const { runner, calls } = makeRecordingRunner({ status: 0, stdout: "", stderr: "" })

    // when
    const result = await runTermCli(["kill", "t-known"], { port, runner })

    // then
    expect(result.code).toBe(1)
    expect(calls).toEqual([])
    const out = result.lines.join("\n")
    expect(out).toContain("hc binary not found on PATH")
    expect(out).toContain("Install hc")
  })

  test("#given missing or unknown term arguments #when runTermCli runs #then usage exit 64 prints term usage", async () => {
    // given / when / then
    for (const argv of [[], ["bogus"], ["read"], ["run"], ["send", "t-1"], ["kill"], ["read", "t-1", "--lines", "abc"], ["list", "--bogus", "x"]]) {
      const result = await runTermCli(argv, {})
      expect(result.code).toBe(64)
      expect(result.lines.join("\n")).toContain(TERM_USAGE[0] ?? "")
    }
    const unknown = await runTermCli(["bogus"], {})
    expect(unknown.lines.join("\n")).toContain("unknown term subcommand: bogus")
  })

  test("#given the sync runCli dispatch #when term runs #then the async-required usage refusal prints instead of a faked run", async () => {
    // given
    const { port } = makeFakePort()

    // when
    const result = runCli(["term", "list"], { termPort: port })

    // then
    expect(result.code).toBe(64)
    const out = result.lines.join("\n")
    expect(out).toContain("async CLI entry required")
    expect(out).toContain("term list|run|read|send|wait|kill|remove")
    expect(out).not.toContain("unknown command: term")
  })
})

describe("duty CLI", () => {
  test("#given a fresh data dir #when duty stop, status, and resume run #then the stop file round-trips through status", () => {
    // given
    const dataDir = makeTempDir("omo-cli-duty-")
    const doriRoot = join(dataDir, "dori")
    const at = 1735689600000
    const deps = { dataDir, now: () => at }

    // when
    const fresh = runDutyCli(["duty", "status"], deps)
    const stopped = runDutyCli(["duty", "stop", "--reason", "maintenance window"], deps)

    // then
    expect(fresh.code).toBe(0)
    expect(fresh.lines.join("\n")).toContain("duty stopPresent: false")
    expect(fresh.lines.join("\n")).toContain("duty lastTick: none")
    expect(stopped.code).toBe(0)
    expect(stopped.lines.join("\n")).toContain("duty stop: stopped")
    const stopPath = join(doriRoot, "duty", "stop.json")
    expect(existsSync(stopPath)).toBe(true)
    expect(JSON.parse(readFileSync(stopPath, "utf8"))).toEqual({ reason: "maintenance window", at })

    // when
    const duringStop = runDutyCli(["duty", "status"], deps)
    const resumed = runDutyCli(["duty", "resume"], deps)
    const afterResume = runDutyCli(["duty", "status"], deps)

    // then
    expect(duringStop.code).toBe(0)
    expect(duringStop.lines.join("\n")).toContain("duty status: stopped")
    expect(duringStop.lines.join("\n")).toContain("duty stopPresent: true")
    expect(duringStop.lines.join("\n")).toContain("maintenance window")
    expect(resumed.code).toBe(0)
    expect(resumed.lines.join("\n")).toContain("duty resume removed: true")
    expect(existsSync(stopPath)).toBe(false)
    expect(afterResume.code).toBe(0)
    expect(afterResume.lines.join("\n")).toContain("duty stopPresent: false")
  })

  test("#given seeded tick and lock files #when duty status runs #then lock holder and last tick state print", () => {
    // given
    const dataDir = makeTempDir("omo-cli-duty-state-")
    const doriRoot = join(dataDir, "dori")
    mkdirSync(join(doriRoot, "watches"), { recursive: true })
    writeFileSync(
      join(doriRoot, "watches", "last-duty-tick.json"),
      JSON.stringify({
        at: 1735689600000,
        nudged: ["lane-a"],
        escalated: [],
        stuck: ["lane-b"],
        lost: [],
        flushedTargets: 1,
        flushedEntries: 3,
        actionCount: 2,
      }),
      "utf8",
    )
    mkdirSync(join(doriRoot, "loop"), { recursive: true })
    writeFileSync(
      join(doriRoot, "loop", "lock.json"),
      JSON.stringify({ pid: 4242, hostname: "testhost", acquiredAt: 1735689000000, token: "tok-1" }),
      "utf8",
    )

    // when
    const result = runDutyCli(["duty", "status"], { dataDir })

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("pid=4242")
    expect(out).toContain("hostname=testhost")
    expect(out).toContain("nudged=lane-a")
    expect(out).toContain("stuck=lane-b")
    expect(out).toContain("flushedEntries=3")
    expect(out).toContain("duty lanes: 0 lane(s)")
  })
})

describe("backlog CLI", () => {
  test("#given store-seeded items #when backlog list, decide, and drop run #then store state follows and wrong-state refusals name their codes", () => {
    // given
    const dataDir = makeTempDir("omo-cli-backlog-")
    const doriRoot = join(dataDir, "dori")
    const deps = { dataDir, now: () => 1735689700000 }
    const first = addBacklog(doriRoot, { title: "Fix the thing", body: "details", placement: "web" }, { now: 1735689600000 })
    const second = addBacklog(doriRoot, { title: "Unplaced idea", body: "more" }, { now: 1735689601000 })
    expect(second.placement).toBe("none")

    // when
    const listed = runDutyCli(["backlog", "list"], deps)
    const needsPlacement = runDutyCli(["backlog", "list", "--needs-placement"], deps)
    const decidedFilter = runDutyCli(["backlog", "list", "--status", "decided"], deps)

    // then
    expect(listed.code).toBe(0)
    expect(listed.lines.join("\n")).toContain(first.id)
    expect(listed.lines.join("\n")).toContain("Fix the thing")
    expect(listed.lines.join("\n")).toContain(second.id)
    expect(listed.lines.join("\n")).toContain("needsPlacement=1")
    expect(needsPlacement.code).toBe(0)
    expect(needsPlacement.lines.join("\n")).toContain(second.id)
    expect(needsPlacement.lines.join("\n")).not.toContain("Fix the thing")
    expect(decidedFilter.code).toBe(0)
    expect(decidedFilter.lines.join("\n")).toContain("backlog list: 0 item(s)")

    // when
    const decided = runDutyCli(["backlog", "decide", first.id, "ship", "it"], deps)

    // then
    expect(decided.code).toBe(0)
    expect(decided.lines.join("\n")).toContain("backlog decide: decided")
    expect(getBacklog(doriRoot, first.id)?.status).toBe("decided")
    expect(getBacklog(doriRoot, first.id)?.decision).toBe("ship it")

    // when
    const decidedAgain = runDutyCli(["backlog", "decide", first.id, "ship", "again"], deps)

    // then
    expect(decidedAgain.code).toBe(1)
    expect(decidedAgain.lines.join("\n")).toContain("wrong_state")
    expect(decidedAgain.lines.join("\n")).toContain("backlog_wrong_state")
    expect(getBacklog(doriRoot, first.id)?.decision).toBe("ship it")

    // when
    const dropped = runDutyCli(["backlog", "drop", second.id], deps)
    const droppedAgain = runDutyCli(["backlog", "drop", second.id], deps)
    const missing = runDutyCli(["backlog", "decide", "blg-20990101-000099", "nope"], deps)
    const noText = runDutyCli(["backlog", "decide", first.id], deps)

    // then
    expect(dropped.code).toBe(0)
    expect(dropped.lines.join("\n")).toContain("backlog drop: dropped")
    expect(getBacklog(doriRoot, second.id)?.status).toBe("dropped")
    expect(droppedAgain.code).toBe(1)
    expect(droppedAgain.lines.join("\n")).toContain("wrong_state")
    expect(missing.code).toBe(1)
    expect(missing.lines.join("\n")).toContain("not_found")
    expect(missing.lines.join("\n")).toContain("backlog_not_found")
    expect(noText.code).toBe(64)
  })

  test("#given a fake gh runner #when backlog import runs #then issues land in the store with placement extraction", () => {
    // given
    const dataDir = makeTempDir("omo-cli-backlog-import-")
    const doriRoot = join(dataDir, "dori")
    const ghCalls: string[][] = []
    const ghRunner = (argv: readonly string[]) => {
      ghCalls.push([...argv])
      return {
        status: 0,
        stdout: JSON.stringify([
          { number: 7, title: "Imported seven", body: "Placement: web\nbody text" },
          { number: 8, title: "Imported eight", body: "no placement line" },
        ]),
        stderr: "",
      }
    }

    // when
    const result = runDutyCli(["backlog", "import", "--limit", "5"], { dataDir, ghRunner, now: () => 1735689600000 })

    // then
    expect(result.code).toBe(0)
    expect(ghCalls).toEqual([["issue", "list", "--json", "number,title,body", "--limit", "5"]])
    const out = result.lines.join("\n")
    expect(out).toContain("backlog import: imported 2 item(s)")
    expect(out).toContain("backlog import needsPlacement: 1")
    const items = listBacklog(doriRoot).items
    expect(items).toHaveLength(2)
    const seven = items.find((item) => item.source?.type === "gh-issue" && item.source.number === 7)
    const eight = items.find((item) => item.source?.type === "gh-issue" && item.source.number === 8)
    expect(seven?.status).toBe("imported")
    expect(seven?.placement).toBe("web")
    expect(eight?.placement).toBe("none")
  })

  test("#given a failing gh runner #when backlog import runs #then refusal names gh and the failure code", () => {
    // given
    const dataDir = makeTempDir("omo-cli-backlog-import-fail-")
    const failing = () => ({ status: 1, stdout: "", stderr: "gh boom" })
    const unavailable = () => ({ status: null, stdout: "", stderr: "", error: new Error("spawn gh ENOENT") })

    // when
    const failed = runDutyCli(["backlog", "import"], { dataDir, ghRunner: failing })
    const absent = runDutyCli(["backlog", "import"], { dataDir, ghRunner: unavailable })

    // then
    expect(failed.code).toBe(1)
    expect(failed.lines.join("\n")).toContain("gh_failed")
    expect(failed.lines.join("\n")).toContain("gh boom")
    expect(absent.code).toBe(1)
    expect(absent.lines.join("\n")).toContain("gh_unavailable")
    expect(absent.lines.join("\n")).toContain("GitHub CLI (gh)")
  })
})

describe("loop CLI", () => {
  test("#given seeded lock and run files #when loop status runs #then holder, run count, and newest run summary print", () => {
    // given
    const dataDir = makeTempDir("omo-cli-loop-")
    const doriRoot = join(dataDir, "dori")
    mkdirSync(join(doriRoot, "loop", "runs"), { recursive: true })
    writeFileSync(
      join(doriRoot, "loop", "lock.json"),
      JSON.stringify({ pid: 777, hostname: "loophost", acquiredAt: 1735689000000, token: "tok-2" }),
      "utf8",
    )
    writeFileSync(join(doriRoot, "loop", "runs", "2026-01-01T00-00-00-000Z.json"), JSON.stringify({ startedAt: 1 }), "utf8")
    writeFileSync(
      join(doriRoot, "loop", "runs", "2026-01-02T00-00-00-000Z.json"),
      JSON.stringify({
        startedAt: 1735689600000,
        finishedAt: 1735689601000,
        stages: [
          { name: "sync", status: "ok", detail: "x", counts: {} },
          { name: "pull", status: "skipped", detail: "y", counts: {} },
        ],
        counts: { added: 2 },
        askDue: true,
        pruned: 3,
      }),
      "utf8",
    )

    // when
    const result = runDutyCli(["loop", "status"], { dataDir })

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("loop lock: present=true")
    expect(out).toContain("pid=777")
    expect(out).toContain("loop runs: 2 run record(s)")
    expect(out).toContain("2026-01-02T00-00-00-000Z.json")
    expect(out).toContain("sync=ok")
    expect(out).toContain("pull=skipped")
    expect(out).toContain("askDue=true")
  })

  test("#given an empty data dir #when loop status runs #then absent lock and zero runs print", () => {
    // given
    const dataDir = makeTempDir("omo-cli-loop-empty-")

    // when
    const result = runDutyCli(["loop", "status"], { dataDir })

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("loop lock: present=false")
    expect(out).toContain("loop runs: 0 run record(s)")
    expect(out).toContain("loop lastRun: none")
  })
})

describe("duty CLI usage and main wiring", () => {
  test("#given missing or unknown duty groups #when runDutyCli runs #then usage exit 64 prints duty usage", () => {
    // given / when / then
    for (const argv of [[], ["bogus"], ["duty"], ["duty", "bogus"], ["loop", "bogus"], ["backlog", "bogus"], ["backlog", "list", "--status", "bogus-status"]]) {
      const result = runDutyCli(argv, {})
      expect(result.code).toBe(64)
      expect(result.lines.join("\n")).toContain("usage: omo-port duty|backlog|loop")
    }
  })

  test("#given duty deps through runCli #when duty, backlog, and loop run #then all three groups dispatch synchronously", () => {
    // given
    const dataDir = makeTempDir("omo-cli-main-duty-")

    // when
    const fresh = runCli(["duty", "status"], { dutyDataDir: dataDir })
    const stopped = runCli(["duty", "stop", "--reason", "via main"], { dutyDataDir: dataDir })
    const duringStop = runCli(["duty", "status"], { dutyDataDir: dataDir })
    const backlog = runCli(["backlog", "list"], { dutyDataDir: dataDir })
    const loop = runCli(["loop", "status"], { dutyDataDir: dataDir })
    const resumed = runCli(["duty", "resume"], { dutyDataDir: dataDir })

    // then
    expect(fresh.code).toBe(0)
    expect(fresh.lines.join("\n")).toContain("duty stopPresent: false")
    expect(stopped.code).toBe(0)
    expect(duringStop.lines.join("\n")).toContain("duty status: stopped")
    expect(backlog.code).toBe(0)
    expect(backlog.lines.join("\n")).toContain("backlog list: 0 item(s)")
    expect(loop.code).toBe(0)
    expect(loop.lines.join("\n")).toContain("loop status: ok")
    expect(resumed.code).toBe(0)
    expect(resumed.lines.join("\n")).toContain("duty resume removed: true")
  })

  test("#given the top-level help #when runCli runs #then term, duty, backlog, and loop groups are listed", () => {
    // given / when
    const result = runCli(["--help"], {})

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("term list|run|read|send|wait|kill|remove")
    expect(out).toContain("duty status|stop|resume")
    expect(out).toContain("backlog list|decide|drop|import")
    expect(out).toContain("loop status")
  })
})
