// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BUILD_LANE_ENV,
  HEAVY_LOAD_FACTOR,
  HEAVY_MIN_MEM_AVAILABLE_RATIO,
  runDoriExtCli,
  type DoriExtDeps,
  type HostRunner,
} from "../src/cli/dori-ext.ts"
import { appendCheckpoint, createLane, updateLane } from "../src/features/dori-lane-store.ts"

const NOW = 1_700_000_000_000
const ENV_SENTINEL = "env-sentinel-secret-value"
const PRESIGNED_SENTINEL = "https://example.invalid/build/presigned?sig=PRESIGNEDSENTINEL123"
const CRASH_SECRET = "crash-token-sentinel-value"
const RESUME_SECRET = "resume-token-sentinel-value"

interface CapturedCall {
  command: string
  args: string[]
}

function recordingRunner(calls: CapturedCall[], result: { status: number; stdout: string; stderr: string } = { status: 0, stdout: "", stderr: "" }): HostRunner {
  return (command, args) => {
    calls.push({ command, args: [...args] })
    return result
  }
}

describe("heavy CLI admission", () => {
  let dataDir = ""

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("#given loadavg above cpuCount times the load factor #when heavy start runs #then refusal naming the load probe and nothing queued", async () => {
    // given
    const deps: DoriExtDeps = {
      dataDir,
      now: () => NOW,
      env: { SECRET_ENV: ENV_SENTINEL },
      probes: { loadavg1m: 20, cpuCount: 4, memAvailableRatio: 0.9 },
    }

    // when
    const result = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("heavy start: refused")
    expect(out).toContain("loadavg1m")
    expect(out).not.toContain(ENV_SENTINEL)
    expect(existsSync(join(dataDir, "dori", "heavy", "queue.json"))).toBe(false)
    expect(HEAVY_LOAD_FACTOR).toBe(2)
  })

  test("#given memAvailableRatio below the minimum #when heavy start runs #then refusal naming the memory probe", async () => {
    // given
    const deps: DoriExtDeps = {
      dataDir,
      now: () => NOW,
      probes: { loadavg1m: 1, cpuCount: 4, memAvailableRatio: 0.1 },
    }

    // when
    const result = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps)

    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("heavy start: refused")
    expect(out).toContain("memAvailableRatio")
    expect(existsSync(join(dataDir, "dori", "heavy", "queue.json"))).toBe(false)
    expect(HEAVY_MIN_MEM_AVAILABLE_RATIO).toBe(0.15)
  })

  test("#given probes inside both thresholds #when heavy start runs #then admission queues one entry stamped by the injected clock", async () => {
    // given
    const deps: DoriExtDeps = {
      dataDir,
      now: () => NOW,
      probes: { loadavg1m: 1, cpuCount: 4, memAvailableRatio: 0.5 },
    }

    // when
    const result = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("heavy start: admitted")
    const queue = JSON.parse(readFileSync(join(dataDir, "dori", "heavy", "queue.json"), "utf8")) as Array<Record<string, unknown>>
    expect(queue).toHaveLength(1)
    expect(queue[0]?.["label"]).toBe("encode")
    expect(queue[0]?.["startedAt"]).toBe(NOW)
  })

  test("#given an explicitly empty probes record #when heavy start runs #then admission succeeds with unknown-labelled probes", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, probes: {} }

    // when
    const result = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("heavy start: admitted")
    expect(out).toContain("unknown")
    expect(out).toContain("loadavg1m=unknown")
    expect(out).toContain("memAvailableRatio=unknown")
  })
})

describe("heavy CLI queue round-trip", () => {
  let dataDir = ""
  let now = NOW

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
    now = NOW
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  function deps(): DoriExtDeps {
    return { dataDir, now: () => now, probes: { loadavg1m: 1, cpuCount: 4, memAvailableRatio: 0.5 } }
  }

  test("#given a started heavy entry #when status then finish then status run #then active listing follows the queue lifecycle", async () => {
    // given
    const started = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps())
    expect(started.code).toBe(0)
    const queuePath = join(dataDir, "dori", "heavy", "queue.json")
    const queued = JSON.parse(readFileSync(queuePath, "utf8")) as Array<Record<string, unknown>>
    const id = String(queued[0]?.["id"])

    // when
    const active = await runDoriExtCli(["heavy", "status"], deps())
    now = NOW + 60_000
    const finished = await runDoriExtCli(["heavy", "finish", "--id", id], deps())
    const after = await runDoriExtCli(["heavy", "status"], deps())

    // then
    expect(active.code).toBe(0)
    expect(active.lines.join("\n")).toContain("heavy status: 1 active")
    expect(active.lines.join("\n")).toContain(`heavy active: ${id} label: encode`)
    expect(active.lines.join("\n")).toContain("heavy probes:")
    expect(finished.code).toBe(0)
    expect(finished.lines.join("\n")).toContain(`heavy finish: finished ${id}`)
    expect(after.code).toBe(0)
    expect(after.lines.join("\n")).toContain("heavy status: 0 active")
    const finalQueue = JSON.parse(readFileSync(queuePath, "utf8")) as Array<Record<string, unknown>>
    expect(finalQueue[0]?.["finishedAt"]).toBe(NOW + 60_000)
  })

  test("#given an unknown finish id #when heavy finish runs #then refusal and the queued entry stays active", async () => {
    // given
    const started = await runDoriExtCli(["heavy", "start", "--label", "encode"], deps())
    expect(started.code).toBe(0)

    // when
    const result = await runDoriExtCli(["heavy", "finish", "--id", "no-such-entry"], deps())

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("heavy finish: refused")
    const status = await runDoriExtCli(["heavy", "status"], deps())
    expect(status.lines.join("\n")).toContain("heavy status: 1 active")
  })
})

describe("build CLI caller gate and receipts", () => {
  let dataDir = ""

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("#given no lane env var #when build pass runs #then refusal naming OMO_DORI_LANE and no receipt written", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, env: {} }

    // when
    const result = await runDoriExtCli(["build", "pass"], deps)

    // then
    expect(result.code).not.toBe(0)
    expect(result.lines.join("\n")).toContain("OMO_DORI_LANE")
    expect(result.lines.join("\n")).toContain(BUILD_LANE_ENV)
    expect(existsSync(join(dataDir, "dori", "build"))).toBe(false)
  })

  test("#given an invalid lane key in the lane env var #when build pass runs #then refusal naming the env var", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, env: { [BUILD_LANE_ENV]: "Bad_Key!" } }

    // when
    const result = await runDoriExtCli(["build", "pass"], deps)

    // then
    expect(result.code).not.toBe(0)
    expect(result.lines.join("\n")).toContain("OMO_DORI_LANE")
    expect(existsSync(join(dataDir, "dori", "build"))).toBe(false)
  })

  test("#given a valid lane env var #when build pass runs #then a pass receipt is written for that lane", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, env: { [BUILD_LANE_ENV]: "build-lane-1" } }

    // when
    const result = await runDoriExtCli(["build", "pass"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("build pass: recorded lane: build-lane-1")
    const receiptPath = join(dataDir, "dori", "build", "build-lane-1.json")
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>
    expect(receipt).toEqual({ lane: "build-lane-1", verdict: "pass", at: NOW })
  })

  test("#given a sentinel presigned URL #when build handoff --url runs #then only the withheld marker is stored and printed, never the URL", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, env: { [BUILD_LANE_ENV]: "build-lane-1" } }

    // when
    const result = await runDoriExtCli(["build", "handoff", "--url", PRESIGNED_SENTINEL], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("presigned:withheld")
    expect(out).not.toContain(PRESIGNED_SENTINEL)
    expect(out).not.toContain("PRESIGNEDSENTINEL123")
    const receiptText = readFileSync(join(dataDir, "dori", "build", "build-lane-1.json"), "utf8")
    expect(receiptText).not.toContain(PRESIGNED_SENTINEL)
    expect(receiptText).not.toContain("PRESIGNEDSENTINEL123")
    const receipt = JSON.parse(receiptText) as Record<string, unknown>
    expect(receipt["verdict"]).toBe("handoff")
    expect(receipt["urlRef"]).toBe("presigned:withheld")
  })

  test("#given a valid lane env var and no receipt on disk #when build status runs #then an honest no build receipt line at exit 0", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW, env: { [BUILD_LANE_ENV]: "build-lane-1" } }

    // when
    const result = await runDoriExtCli(["build", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("no build receipt")
  })
})

describe("agents CLI status", () => {
  let dataDir = ""

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("#given a seeded waiting lane with a checkpoint #when agents status runs #then the waiting line carries last-report age and checkpoint count", async () => {
    // given
    const storeRoot = join(dataDir, "dori")
    createLane(storeRoot, { key: "wait-lane", placement: "web", status: "waiting" }, { now: NOW - 10_000 })
    updateLane(storeRoot, "wait-lane", { lastReportAt: NOW - 5_000 }, { now: NOW - 5_000 })
    appendCheckpoint(storeRoot, "wait-lane", { stepId: "step-1", at: NOW - 4_000 }, { now: NOW - 4_000 })
    const deps: DoriExtDeps = { dataDir, now: () => NOW }

    // when
    const result = await runDoriExtCli(["agents", "status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("agents status: 1 waiting of 1 lane(s)")
    expect(out).toContain("agent wait-lane: waiting")
    expect(out).toContain("age: 5000ms")
    expect(out).toContain("checkpoints: 1")
  })

  test("#given an empty data dir with no lanes directory #when agents status runs #then an honest empty line at exit 0", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, now: () => NOW }

    // when
    const result = await runDoriExtCli(["agents", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("no lanes found")
  })
})

describe("host CLI verify, update, install, and service", () => {
  let dataDir = ""

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  function fakeProbes(): Pick<DoriExtDeps, "which" | "binaryVersion"> {
    return {
      which: (name) => (name === "hc" ? "/fake/bin/hc" : name === "gh" ? "/fake/bin/gh" : null),
      binaryVersion: (name) => (name === "hc" ? "hc 1.2.3" : name === "gh" ? "gh 2.4.6" : null),
    }
  }

  test("#given fake binary probes #when host verify runs #then presence and version lines print for every probed binary", async () => {
    // given
    const deps: DoriExtDeps = { dataDir, ...fakeProbes() }

    // when
    const result = await runDoriExtCli(["host", "verify"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("hc: present at /fake/bin/hc (version 1.2.3)")
    expect(out).toContain("herdr: absent (not found on PATH)")
    expect(out).toContain("doriface-host: absent (not found on PATH)")
    expect(out).toContain("gh: present at /fake/bin/gh (version 2.4.6)")
  })

  test("#given a TTY and a recording runner #when host update runs #then print-only lines and the runner is never called", async () => {
    // given
    const calls: CapturedCall[] = []
    const deps: DoriExtDeps = { dataDir, isTTY: true, hostRunner: recordingRunner(calls) }

    // when
    const result = await runDoriExtCli(["host", "update", "hc"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("host update: print-only")
    expect(result.lines.join("\n")).toContain("host update plan: hc update via upstream installer driven as-is")
    expect(calls).toEqual([])
  })

  test("#given no TTY #when host install runs #then TTY-required refusal and the runner is never called", async () => {
    // given
    const calls: CapturedCall[] = []
    const deps: DoriExtDeps = { dataDir, isTTY: false, hostRunner: recordingRunner(calls) }

    // when
    const result = await runDoriExtCli(["host", "install", "hc"], deps)

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("TTY required")
    expect(result.lines.join("\n")).toContain("omo-port host install in a terminal")
    expect(calls).toEqual([])
  })

  test("#given a TTY and a fake runner #when host install hc runs #then the runner receives the hc install argv and a done line prints", async () => {
    // given
    const calls: CapturedCall[] = []
    const deps: DoriExtDeps = { dataDir, isTTY: true, hostRunner: recordingRunner(calls) }

    // when
    const result = await runDoriExtCli(["host", "install", "hc"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ command: "hc", args: ["install"] }])
    expect(result.lines.join("\n")).toContain("host install: hc done (upstream installer driven as-is)")
  })

  test("#given a fake runner answering active #when host service status runs #then the systemctl user probe argv runs and an active line prints", async () => {
    // given
    const calls: CapturedCall[] = []
    const deps: DoriExtDeps = {
      dataDir,
      hostRunner: recordingRunner(calls, { status: 0, stdout: "active\n", stderr: "" }),
    }

    // when
    const result = await runDoriExtCli(["host", "service", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "is-active", "omo-port"] }])
    expect(result.lines.join("\n")).toContain("host service: active (omo-port)")
  })
})

describe("crash and resume CLI status", () => {
  let dataDir = ""

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "omo-port-dori-ext-"))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  test("#given seeded crash reports carrying a secret-ish field #when crash status runs #then count and latest kind/at print without the secret field", async () => {
    // given
    const crashDir = join(dataDir, "crash")
    mkdirSync(crashDir, { recursive: true })
    writeFileSync(
      join(crashDir, "old.json"),
      JSON.stringify({ kind: "panic", at: "2026-01-01T00:00:00.000Z", token: CRASH_SECRET }),
      "utf8",
    )
    writeFileSync(
      join(crashDir, "new.json"),
      JSON.stringify({ kind: "oom", at: "2026-01-02T00:00:00.000Z", token: CRASH_SECRET }),
      "utf8",
    )
    const deps: DoriExtDeps = { dataDir }

    // when
    const result = await runDoriExtCli(["crash", "status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("crash status: 2 report(s)")
    expect(out).toContain("crash latest: at=2026-01-02T00:00:00.000Z kind=oom")
    expect(out).not.toContain(CRASH_SECRET)
  })

  test("#given a missing crash dir #when crash status runs #then a no crash reports line at exit 0", async () => {
    // given
    const deps: DoriExtDeps = { dataDir }

    // when
    const result = await runDoriExtCli(["crash", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("no crash reports")
  })

  test("#given a seeded resume token carrying sentinel content #when resume status runs #then presence lines print the name and mtime without the content", async () => {
    // given
    const resumeDir = join(dataDir, "resume")
    mkdirSync(resumeDir, { recursive: true })
    writeFileSync(join(resumeDir, "resume-1.token"), RESUME_SECRET, "utf8")
    const deps: DoriExtDeps = { dataDir }

    // when
    const result = await runDoriExtCli(["resume", "status"], deps)

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("resume status: 1 token(s)")
    expect(out).toContain("resume token: resume-1.token mtime:")
    expect(out).not.toContain(RESUME_SECRET)
  })

  test("#given a missing resume dir #when resume status runs #then a no resume tokens line at exit 0", async () => {
    // given
    const deps: DoriExtDeps = { dataDir }

    // when
    const result = await runDoriExtCli(["resume", "status"], deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("no resume tokens")
  })
})

describe("dori-ext CLI dispatch", () => {
  test("#given an unknown top-level subcommand #when runDoriExtCli runs #then usage lines at exit 64", async () => {
    // given / when
    const result = await runDoriExtCli(["bogus"], { dataDir: "/unused" })

    // then
    expect(result.code).toBe(64)
    const out = result.lines.join("\n")
    expect(out).toContain("unknown subcommand: bogus")
    expect(out).toContain("usage: omo-port heavy status|start|finish")
    expect(out).toContain("usage: omo-port host verify|update|install|uninstall")
  })

  test("#given an unknown nested subcommand #when runDoriExtCli runs #then usage lines at exit 64", async () => {
    // given / when
    const result = await runDoriExtCli(["heavy", "bogus"], { dataDir: "/unused" })

    // then
    expect(result.code).toBe(64)
    expect(result.lines.join("\n")).toContain("unknown heavy subcommand: bogus")
  })
})
