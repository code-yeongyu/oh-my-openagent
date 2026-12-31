import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startFixtureServer, stopFixtureServer, type FixtureServer } from "./install-fixture-server"

/**
 * install.ps1 downloader executed under real PowerShell (#12344). The harness extracts the real
 * Invoke-OmoFetch and Get-OmoFileSize bodies from install.ps1 and runs them inside a pwsh whose
 * PATH has no curl.exe, so the .NET streaming fallback is the downloader under test; the fixtures
 * fault it with a stalled and a still-progressing transfer and a redirecting size lookup.
 *
 * pwsh is absent on this Linux CI lane (get-worker-ci.yml `worker` runs on ubuntu without pwsh on
 * PATH), so these skip here; they execute on any host that has pwsh (Windows runners, dev boxes)
 * and mirror the curl-side replay in install-ps1-fetch-stall.test.ts.
 */

const script = readFileSync(join(import.meta.dir, "..", "scripts", "install.ps1"), "utf8")

const PWSH_START_MS = 10_000
const pwshProbe = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
  encoding: "utf8",
  timeout: PWSH_START_MS,
})
const hasPwsh = pwshProbe.status === 0

/** Inactivity window substituted for the shipped 60 s so the test stays fast; same semantics. */
const TEST_IDLE_MS = "1000"
// Below bun's 5 s per-test default, so a hung child fails the assertion instead of the test runner's timeout.
const PWSH_CIRCUIT_BREAKER_MS = 4_500
// 15 chunks at 100 ms: the transfer outlasts the 1 s idle window, passes 1 MB for a progress note, and ends in ~1.5 s.
const SLOW_FIXTURE = { slowBytes: 1_572_864, slowChunkBytes: 104_858, slowIntervalMs: 100 }

function downloaderFunctions(): string {
  const start = script.indexOf("function Invoke-OmoFetch")
  const end = script.indexOf("function Resolve-OmoVersion", start)
  if (start < 0 || end < 0) throw new Error("install.ps1 has no Invoke-OmoFetch / Resolve-OmoVersion boundary")
  return script.slice(start, end).replace(/60000/g, TEST_IDLE_MS)
}

function writeHarness(root: string): { harness: string; isolatedPathDir: string } {
  const isolatedPathDir = join(root, "no-curl-on-path")
  mkdirSync(isolatedPathDir, { recursive: true })
  const harness = join(root, "harness.ps1")
  const program = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$UserAgent = 'omo-install-test'",
    "$GitHubDownload = 'http://127.0.0.1:1/unused'",
    'function Write-OmoSay([string]$Message) { Write-Output "SAY $Message" }',
    'function Stop-OmoInstall([string]$Message) { throw "STOP $Message" }',
    downloaderFunctions(),
    "$env:PATH = $env:HARNESS_PATH",
    // One request first, so that .NET's HTTP stack is loaded before the download that is timed.
    "try { [void][Net.WebRequest]::Create('http://127.0.0.1:1/').GetResponse() } catch { }",
    "Write-Output 'READY'",
    "$Mode, $Url, $OutFile = [Console]::In.ReadLine() -split '\t'",
    "try {",
    "  if ($Mode -eq 'size') { Write-Output (\"SIZE \" + (Get-OmoFileSize '1.0.0' 'asset' $Url)) }",
    "  else { Invoke-OmoFetch $Url $OutFile; Write-Output 'FETCH-OK' }",
    "} catch {",
    '  Write-Output ("FETCH-FAIL " + $_.Exception.Message)',
    "  exit 1",
    "}",
  ].join("\n")
  writeFileSync(harness, program)
  return { harness, isolatedPathDir }
}

type PwshRun = { code: number | null; breakerFired: boolean; output: string; elapsedMs: number }
type PwshHarness = { root: string; run: (mode: string, url: string, outFile?: string) => Promise<PwshRun> }

const roots: string[] = []

/** A pwsh that has loaded the harness and waits for its one download. */
async function startHarness(): Promise<PwshHarness> {
  const root = mkdtempSync(join(tmpdir(), "omo-ps1-pwsh-"))
  roots.push(root)
  const { harness, isolatedPathDir } = writeHarness(root)
  const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File", harness], {
    env: { ...process.env, HARNESS_PATH: isolatedPathDir },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let output = ""
  const ready = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<number | null>()
  child.stdout.on("data", (data) => {
    output += String(data)
    if (/^READY\r?$/m.test(output)) ready.resolve()
  })
  child.stderr.on("data", (data) => {
    output += String(data)
  })
  const failed = (why: string) => {
    ready.reject(new Error(`pwsh did not get ready: ${why}\n${output}`))
    closed.resolve(null)
  }
  child.on("error", (error) => failed(String(error)))
  child.on("close", (code) => {
    closed.resolve(code)
    failed(`exit ${code}`)
  })
  const start = setTimeout(() => child.kill("SIGKILL"), PWSH_START_MS)
  await ready.promise.finally(() => clearTimeout(start))
  return {
    root,
    async run(mode, url, outFile = "") {
      const startedAt = Date.now()
      let breakerFired = false
      const breaker = setTimeout(() => {
        breakerFired = true
        child.kill("SIGKILL")
      }, PWSH_CIRCUIT_BREAKER_MS)
      child.stdin.end(`${mode}\t${url}\t${outFile}\n`)
      const code = await closed.promise
      clearTimeout(breaker)
      return { code, breakerFired, output, elapsedMs: Date.now() - startedAt }
    },
  }
}

// Started before the first test: pwsh's cold start takes seconds on a busy machine, and the breaker times the download.
const harnesses = hasPwsh ? await Promise.all([startHarness(), startHarness(), startHarness()]) : []

function nextHarness(): PwshHarness {
  const harness = harnesses.pop()
  if (!harness) throw new Error("one harness per test")
  return harness
}

let fixture: FixtureServer | undefined

afterEach(() => {
  stopFixtureServer(fixture)
  fixture = undefined
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe("install.ps1 Invoke-OmoFetch executed under pwsh (#12344)", () => {
  test.skipIf(!hasPwsh)(
    "the streaming fallback aborts a stalled transfer on inactivity with the stall message",
    async () => {
      fixture = await startFixtureServer(SLOW_FIXTURE)
      const { root, run } = nextHarness()
      const result = await run("fetch", `${fixture.origin}/stall`, join(root, "stalled.out"))
      expect(
        result.breakerFired,
        `the fallback downloader outlived ${PWSH_CIRCUIT_BREAKER_MS} ms against a stalled transfer:\n${result.output}`,
      ).toBe(false)
      expect(result.code).toBe(1)
      expect(result.output).toMatch(/FETCH-FAIL .*stalled/)
      expect(result.elapsedMs, "the idle window must actually elapse before the abort").toBeGreaterThan(
        Number(TEST_IDLE_MS) - 500,
      )
      expect(result.elapsedMs).toBeLessThan(PWSH_CIRCUIT_BREAKER_MS)
    },
  )

  test.skipIf(!hasPwsh)(
    "the streaming fallback completes a progressing transfer and emits byte-progress notes",
    async () => {
      fixture = await startFixtureServer(SLOW_FIXTURE)
      const { root, run } = nextHarness()
      const outFile = join(root, "slow.out")
      const result = await run("fetch", `${fixture.origin}/slow`, outFile)
      expect(result.breakerFired).toBe(false)
      expect(result.output).toContain("FETCH-OK")
      expect(result.output, "progress must be visible during the body transfer").toMatch(
        /SAY\s+\d+(\.\d+)? of \d+(\.\d+)? MB received/,
      )
      expect(readFileSync(outFile, "utf8").length).toBe(SLOW_FIXTURE.slowBytes)
    },
  )

  test.skipIf(!hasPwsh)("the size lookup follows the redirect to the final asset's length", async () => {
    fixture = await startFixtureServer(SLOW_FIXTURE)
    const { run } = nextHarness()
    const result = await run("size", `${fixture.origin}/r`)
    expect(result.breakerFired).toBe(false)
    expect(result.output).toContain("SIZE 123456")
  })
})
