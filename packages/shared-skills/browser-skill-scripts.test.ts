/// <reference types="bun-types" />

import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The scripts only format omowright's reports, so a stub omowright (found through OMOWRIGHT_ROOT) that returns a
// fixed report drives every branch. The report shapes follow the omowright version pinned in the root package.json.
const scriptsDir = join(import.meta.dir, "skills", "browser", "scripts")
const stubRoot = mkdtempSync(join(tmpdir(), "omo-browser-scripts-"))
writeFileSync(
  join(stubRoot, "index.js"),
  [
    'import { readFileSync } from "node:fs"',
    'const report = () => JSON.parse(readFileSync(process.env.OMO_TEST_BSK_REPORT, "utf8"))',
    "export async function bskDoctor() { return report() }",
    "export async function bskOnboard() { return report() }",
  ].join("\n"),
)
afterAll(() => rmSync(stubRoot, { recursive: true, force: true }))

type Report = Record<string, unknown>
let reportCount = 0

function runScript(script: string, report: Report, args: string[] = []) {
  const reportFile = join(stubRoot, `report-${reportCount++}.json`)
  writeFileSync(reportFile, JSON.stringify(report))
  const env: Record<string, string | undefined> = {
    ...process.env,
    OMOWRIGHT_ROOT: stubRoot,
    OMO_TEST_BSK_REPORT: reportFile,
  }
  delete env.OMO_BROWSER_ENGINE
  const run = spawnSync(process.execPath, [join(scriptsDir, script), ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}

// The fields of the scripts' --json output that these tests read.
interface ScriptSummary {
  daemon: { startBlocked: boolean }
  humanStep?: string | null
  nextStep?: string | null
  remedy?: string
  state?: string
  sessions?: unknown[]
}

function runJson(script: string, report: Report) {
  const run = runScript(script, report, ["--json"])
  expect(run.stderr).toBe("")
  return JSON.parse(run.stdout) as ScriptSummary
}

const ENABLE_STEP = "In Google Chrome, open chrome://extensions and enable BrowserSkill."
const DAEMON_STEP = "omowright's step for a daemon that is down"

function identification() {
  return {
    confidence: "high",
    reason: "default browser",
    candidates: [{ id: "chrome", label: "Google Chrome", signals: ["default"] }],
    defaultBrowser: "chrome",
    registeredElsewhere: [],
    needsChoice: false,
  }
}

function report(daemon: Report): Report {
  return {
    cli: { installed: true, bskBin: "bsk", version: "0.7.1" },
    daemon: { browsers: [], sessions: [], ...daemon },
    browsers: [{ id: "chrome", userDataDir: "/profile", extensionRegistered: true }],
    primary: { id: "chrome", label: "Google Chrome" },
    identification: identification(),
    browsersConnected: [],
    ready: false,
    nextStep: daemon.running ? ENABLE_STEP : DAEMON_STEP,
  }
}

// The pinned omowright's bskOnboard: while the daemon is down it registers nothing and gives the user no step.
function onboardReport(daemon: Report): Report {
  return {
    ...report(daemon),
    install: null,
    needsChoice: false,
    registrations: daemon.running
      ? [{ browser: "chrome", registered: true, alreadyPresent: true, humanStep: ENABLE_STEP }]
      : [],
    humanStep: daemon.running ? ENABLE_STEP : null,
  }
}

describe("browser-install.mjs", () => {
  test("#given the daemon is down #when it runs #then it hands out omowright's daemon step, not a step for the user", () => {
    const summary = runJson("browser-install.mjs", onboardReport({ running: false, startBlocked: false }))

    expect(summary.daemon.startBlocked).toBe(false)
    expect(summary.humanStep).toBeNull()
    expect(summary.nextStep).toBe(DAEMON_STEP)

    const text = runScript("browser-install.mjs", onboardReport({ running: false, startBlocked: false }))
    expect(text.stderr).toBe("")
    expect(text.stdout).toContain(DAEMON_STEP)
    expect(text.stdout).not.toContain("null")
  })

  test("#given the host refuses to detach the daemon #when --json runs #then startBlocked is reported", () => {
    const summary = runJson("browser-install.mjs", onboardReport({ running: false, startBlocked: true }))

    expect(summary.daemon.startBlocked).toBe(true)
  })

  test("#given the daemon is running and the extension is not enabled #when --json runs #then the extension step is the next step", () => {
    const summary = runJson("browser-install.mjs", onboardReport({ running: true, version: "0.7.1" }))

    expect(summary.humanStep).toBe(ENABLE_STEP)
    expect(summary.nextStep).toBe(ENABLE_STEP)
  })
})

describe("browser-doctor.mjs", () => {
  test("#given a daemon that is down #when --json runs #then the state is no-daemon with no sessions", () => {
    const summary = runJson("browser-doctor.mjs", report({ running: false, startBlocked: false }))

    expect(summary.state).toBe("no-daemon")
    expect(summary.daemon.startBlocked).toBe(false)
    expect(summary.sessions).toEqual([])
  })

  test("#given a refused daemon start #when --json runs #then the remedy is omowright's step for it", () => {
    const summary = runJson("browser-doctor.mjs", report({ running: false, startBlocked: true }))

    expect(summary.daemon.startBlocked).toBe(true)
    expect(summary.remedy).toBe(DAEMON_STEP)
  })

  test("#given open sessions, some without a valid or in-range created_at_ms #when the doctor runs #then it lists them all and does not crash", () => {
    const createdAtMs = Date.UTC(2026, 9, 28, 12, 0, 0)
    const daemon = {
      running: true,
      version: "0.7.1",
      protocolVersion: "1.3",
      browsers: [],
      sessions: [
        { session_id: "s-valid", browser_instance_id: "b1", agent_window_id: 7, created_at_ms: createdAtMs },
        { session_id: "s-missing", browser_instance_id: "b1" },
        { session_id: "s-invalid", browser_instance_id: "b1", agent_window_id: 8, created_at_ms: "not a time" },
        { session_id: "s-out-of-range", browser_instance_id: "b1", created_at_ms: 1e20 },
      ],
    }

    const text = runScript("browser-doctor.mjs", report(daemon))
    expect(text.stderr).toBe("")
    expect(text.status).toBe(0)
    const listed = text.stdout.split("\n").find((line) => line.startsWith("sessions open: "))
    expect(listed).toContain(new Date(createdAtMs).toISOString())
    for (const id of ["s-valid", "s-missing", "s-invalid", "s-out-of-range"]) expect(listed).toContain(id)

    const summary = runJson("browser-doctor.mjs", report(daemon))
    expect(summary.sessions).toEqual([
      { sessionId: "s-valid", browserInstanceId: "b1", agentWindowId: 7, createdAtMs },
      { sessionId: "s-missing", browserInstanceId: "b1", agentWindowId: null, createdAtMs: null },
      { sessionId: "s-invalid", browserInstanceId: "b1", agentWindowId: 8, createdAtMs: null },
      { sessionId: "s-out-of-range", browserInstanceId: "b1", agentWindowId: null, createdAtMs: null },
    ])
  })
})
