import { afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * install.ps1's binary check executed under real PowerShell (#12344). The harness extracts the real
 * Invoke-OmoVersionCheck body and runs it against a child that exits 0 and one that exits non-zero.
 * Windows PowerShell 5.1 loses ExitCode for a -PassThru process waited on without -Wait unless its
 * handle was opened first (PowerShell #20400), so the success case is the regression there.
 *
 * Each case runs under every PowerShell found: `pwsh`, and `powershell` (Windows PowerShell 5.1) on
 * Windows. A shell that is absent skips its cases.
 */

// A Windows checkout carries CRLF line endings; the function boundary below is matched on LF.
const script = readFileSync(join(import.meta.dir, "..", "scripts", "install.ps1"), "utf8").replaceAll("\r\n", "\n")
const SHELL_BREAKER_MS = 4_500

function shellAvailable(shell: string): boolean {
  const probe = spawnSync(shell, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
    encoding: "utf8",
    timeout: 20_000,
  })
  return probe.status === 0
}

function versionCheckFunction(): string {
  const start = script.indexOf("  function Invoke-OmoVersionCheck")
  const end = script.indexOf("\n  }\n", start)
  if (start < 0 || end < 0) throw new Error("install.ps1 has no Invoke-OmoVersionCheck function")
  return script.slice(start, end + "\n  }\n".length)
}

function writeHarness(root: string): string {
  const harness = join(root, "harness.ps1")
  const program = [
    "param([string]$Exe, [string]$Code, [string]$OutFile)",
    "$ErrorActionPreference = 'Stop'",
    'function Stop-OmoInstall([string]$Message) { throw "STOP $Message" }',
    versionCheckFunction(),
    "try {",
    "  Invoke-OmoVersionCheck $Exe @('-e', \"process.exit($Code)\") $OutFile",
    "  Write-Output 'CHECK-OK'",
    "} catch {",
    '  Write-Output ("CHECK-FAIL " + $_.Exception.Message)',
    "  exit 1",
    "}",
  ].join("\n")
  writeFileSync(harness, program)
  return harness
}

type ShellRun = { code: number | null; breakerFired: boolean; output: string }

function runHarness(shell: string, harness: string, exitCode: number, outFile: string): Promise<ShellRun> {
  return new Promise((resolve) => {
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", harness]
    const child = spawn(shell, [...args, "-Exe", process.execPath, "-Code", String(exitCode), "-OutFile", outFile], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", (data) => {
      output += String(data)
    })
    child.stderr.on("data", (data) => {
      output += String(data)
    })
    let breakerFired = false
    const breaker = setTimeout(() => {
      breakerFired = true
      child.kill("SIGKILL")
    }, SHELL_BREAKER_MS)
    child.on("error", (error) => {
      clearTimeout(breaker)
      resolve({ code: null, breakerFired, output: `${output}${String(error)}` })
    })
    child.on("close", (code) => {
      clearTimeout(breaker)
      resolve({ code, breakerFired, output })
    })
  })
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.each(["pwsh", "powershell"])("install.ps1 Invoke-OmoVersionCheck under %s (#12344)", (shell) => {
  const available = shellAvailable(shell)

  test.skipIf(!available)(
    "#given a binary that exits 0 #when the version check waits on it #then the install continues",
    async () => {
      // given
      const root = mkdtempSync(join(tmpdir(), "omo-ps1-version-"))
      roots.push(root)
      const harness = writeHarness(root)

      // when
      const result = await runHarness(shell, harness, 0, join(root, "version.txt"))

      // then
      expect(result.breakerFired).toBe(false)
      expect(result.output).toContain("CHECK-OK")
      expect(result.code).toBe(0)
    },
  )

  test.skipIf(!available)(
    "#given a binary that exits non-zero #when the version check waits on it #then the install stops naming the exit code",
    async () => {
      // given
      const root = mkdtempSync(join(tmpdir(), "omo-ps1-version-"))
      roots.push(root)
      const harness = writeHarness(root)

      // when
      const result = await runHarness(shell, harness, 7, join(root, "version.txt"))

      // then
      expect(result.breakerFired).toBe(false)
      expect(result.output).toContain("CHECK-FAIL STOP")
      expect(result.output).toContain("exit code 7")
      expect(result.code).toBe(1)
    },
  )
})
