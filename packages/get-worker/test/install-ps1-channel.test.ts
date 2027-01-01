import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A Windows checkout carries CRLF line endings; the function boundary below is matched on LF.
const script = readFileSync(join(import.meta.dir, "..", "scripts", "install.ps1"), "utf8").replaceAll("\r\n", "\n")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function functionOf(name: string): string {
  const start = script.indexOf(`  function ${name}`)
  const end = script.indexOf("\n  }\n", start)
  if (start < 0 || end < 0) throw new Error(`install.ps1 has no ${name} function`)
  return script.slice(start, end + "\n  }\n".length)
}

const shells = ["pwsh", ...(process.platform === "win32" ? ["powershell"] : [])].filter(
  (shell) => spawnSync(shell, ["-NoProfile", "-Command", "exit 0"], { timeout: 20_000 }).status === 0,
)

describe.each(shells)("install.ps1 channel lookup under %s", (shell) => {
  /** The real lookup, with a download that records each address and answers `answer`, or throws without one. */
  function resolve(answer: string | undefined) {
    const root = mkdtempSync(join(tmpdir(), "omo-installer-channel-"))
    roots.push(root)
    const harness = join(root, "harness.ps1")
    const lines = [
      "param([string]$Work, [string]$Answer)",
      "$ErrorActionPreference = 'Stop'",
      functionOf("Test-OmoVersion"),
      "function Write-OmoSay([string]$Text) {}",
      'function Stop-OmoInstall([string]$Text) { Write-Output "STOP $Text"; exit 1 }',
      "function Invoke-OmoFetch([string]$Url, [string]$OutFile) { Write-Output \"ASKED $Url\" | Out-Host; if (-not $Answer) { throw 'unreachable' }; Set-Content -LiteralPath $OutFile -Value $Answer }",
      functionOf("Resolve-OmoVersion"),
      "Write-Output (\"VERSION \" + (Resolve-OmoVersion 'latest' 'https://mirror.test' $Work))",
    ]
    writeFileSync(harness, lines.join("\n"))
    const args = ["-NoProfile", "-File", harness, "-Work", root, ...(answer === undefined ? [] : ["-Answer", answer])]
    const result = spawnSync(shell, args, { encoding: "utf8", timeout: 20_000 })
    return { status: result.status, lines: result.stdout.trim().split(/\r?\n/) }
  }

  test("the mirror's answer is the version", () => {
    expect(resolve("5.1.201")).toEqual({
      status: 0,
      lines: ["ASKED https://mirror.test/channels/latest", "VERSION 5.1.201"],
    })
  })

  test.each([undefined, "<html>"])("with the answer %p it stops and asks no other source", (answer) => {
    const { status, lines } = resolve(answer)
    expect(status).toBe(1)
    expect(lines[0]).toBe("ASKED https://mirror.test/channels/latest")
    expect(lines.slice(1).join(" ")).toContain("Nothing was installed. Try again later")
    expect(lines.filter((line) => line.startsWith("ASKED"))).toHaveLength(1)
  })
})
