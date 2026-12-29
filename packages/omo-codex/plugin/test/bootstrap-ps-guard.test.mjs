import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import test from "node:test"

import { collectCommandHooks, readAggregateHookManifests, readJson, root } from "./aggregate-plugin-fixture.mjs"

const BOOTSTRAP_SCRIPT_RELATIVE_PATH = join("components", "bootstrap", "scripts", "bootstrap.ps1")
const BOOTSTRAP_AGGREGATE_HOOK_SOURCE = "hooks/session-start-checking-bootstrap-provisioning.json"
const HOOK_MANIFEST_SOURCES = [BOOTSTRAP_AGGREGATE_HOOK_SOURCE, "components/bootstrap/hooks/hooks.json"]
const BOOTSTRAP_PS1_COMMAND_WINDOWS_TARGET = "\\components\\bootstrap\\scripts\\bootstrap.ps1"
const TLS12_LINE_PATTERN =
  /\[Net\.ServicePointManager\]::SecurityProtocol\s*=\s*\[Net\.ServicePointManager\]::SecurityProtocol\s+-bor\s+\[Net\.SecurityProtocolType\]::Tls12/
const PWSH7_ONLY_TOKENS = [
  { token: "??", pattern: /\?\?/, reason: "null-coalescing operator requires pwsh 7" },
  { token: "?.", pattern: /\?\./, reason: "null-conditional member access requires pwsh 7" },
  { token: "-Parallel", pattern: /-Parallel\b/i, reason: "ForEach-Object -Parallel requires pwsh 7" },
]

async function readBootstrapScript() {
  return readFile(join(root, BOOTSTRAP_SCRIPT_RELATIVE_PATH), "utf8")
}

function numberedLines(content) {
  return content.split(/\r?\n/).map((text, index) => ({ line: index + 1, text }))
}

test("#given bootstrap.ps1 #when the download preamble is inspected #then it forces TLS 1.2 on ServicePointManager", async () => {
  // given
  const content = await readBootstrapScript()

  // then
  assert.match(
    content,
    TLS12_LINE_PATTERN,
    "bootstrap.ps1 must OR Tls12 into [Net.ServicePointManager]::SecurityProtocol before any Invoke-WebRequest",
  )
})

test("#given bootstrap.ps1 #when scanned for pwsh-7-only syntax #then Windows PowerShell 5.1 can parse every line", async () => {
  // given
  const content = await readBootstrapScript()

  // when
  const offenders = []
  for (const { token, pattern, reason } of PWSH7_ONLY_TOKENS) {
    for (const { line, text } of numberedLines(content)) {
      if (pattern.test(text)) {
        offenders.push(`pwsh-7-only token \`${token}\` (${reason}) at bootstrap.ps1:${line}: ${text.trim()}`)
      }
    }
  }

  // then
  assert.deepEqual(
    offenders,
    [],
    "bootstrap.ps1 runs under Windows PowerShell 5.1 (System32); pwsh-7-only syntax breaks it",
  )
})

test("#given bootstrap.ps1 #when environment writes are scanned #then no Machine-scope target appears", async () => {
  // given
  const content = await readBootstrapScript()

  // when
  const offenders = numberedLines(content)
    .filter(({ text }) => /\bmachine\b/i.test(text))
    .map(({ line, text }) => `Machine-scope token at bootstrap.ps1:${line}: ${text.trim()}`)

  // then
  assert.deepEqual(
    offenders,
    [],
    "bootstrap.ps1 must only touch User-scope environment values (Machine scope needs elevation)",
  )
})

test("#given bootstrap.ps1 #when dependency discovery misses #then it never invokes winget or mutates user PATH", async () => {
  // given
  const content = await readBootstrapScript()

  // then
  assert.doesNotMatch(
    content,
    /&\s*winget\s+install/i,
    "bootstrap.ps1 must not install system dependencies with winget",
  )
  assert.doesNotMatch(
    content,
    /SetEnvironmentVariable\("Path"/,
    "bootstrap.ps1 must not mutate the user PATH when Codex Desktop misses PATH entries",
  )
})

test("#given bootstrap.ps1 #when resolving Node #then Codex NODE_REPL_NODE_PATH is checked before PATH", async () => {
  // given
  const content = await readBootstrapScript()

  // then
  assert.match(content, /NODE_REPL_NODE_PATH/, "bootstrap.ps1 must know how to read the Codex bundled Node setting")
  assert(
    content.indexOf("NODE_REPL_NODE_PATH") < content.indexOf("Get-Command node"),
    "bootstrap.ps1 must prefer Codex bundled Node config before probing PATH",
  )
})

test("#given bootstrap.ps1 #when execution policy mutations are scanned #then Set-ExecutionPolicy is never invoked", async () => {
  // given
  const content = await readBootstrapScript()

  // when
  const offenders = numberedLines(content)
    .filter(({ text }) => /set-executionpolicy/i.test(text))
    .map(({ line, text }) => `Set-ExecutionPolicy at bootstrap.ps1:${line}: ${text.trim()}`)

  // then
  assert.deepEqual(
    offenders,
    [],
    "the hook line already passes -ExecutionPolicy Bypass; the script must not change policy",
  )
})

test("#given bootstrap.ps1 #when the final executable statement is located #then it is `exit 0` so sessions are never blocked", async () => {
  // given
  const content = await readBootstrapScript()

  // when
  const statements = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))

  // then
  assert.equal(statements.at(-1), "exit 0", "the terminal statement of bootstrap.ps1 must be `exit 0`")
})

test("#given bootstrap.ps1 #when every character is inspected #then the script is ASCII-only for cp949-safe consoles", async () => {
  // given
  const content = await readBootstrapScript()

  // when
  const offenders = []
  for (const { line, text } of numberedLines(content)) {
    for (const character of text) {
      const codePoint = character.codePointAt(0)
      if (codePoint > 0x7f) {
        offenders.push(
          `non-ASCII U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} at bootstrap.ps1:${line}: ${text.trim()}`,
        )
      }
    }
  }

  // then
  assert.deepEqual(
    offenders,
    [],
    "bootstrap.ps1 output and source must be ASCII-only (cp949 consoles mangle anything else)",
  )
})

const WINDOWS = process.platform === "win32"
const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32")
const POWERSHELL = WINDOWS
  ? join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe")
  : (process.env.PATH ?? "")
      .split(delimiter)
      .map((directory) => join(directory, "pwsh"))
      .find((file) => existsSync(file))
const OVERRIDE = join("custom", "bash.exe")
const PROGRAM_FILES = join("pf", "Git", "bin", "bash.exe")
const PROGRAM_FILES_X86 = join("pf86", "Git", "bin", "bash.exe")
const ON_PATH = join("tools", "bash.exe")
// `override` is OMO_CODEX_GIT_BASH_PATH and `where` the bash that PATH leads to; `found` is the one the hook must log.
const GIT_BASH_CASES = [
  { name: "an override", files: [OVERRIDE, PROGRAM_FILES], override: OVERRIDE, found: OVERRIDE },
  { name: "an override that does not exist", files: [PROGRAM_FILES], override: OVERRIDE, found: null },
  { name: "Git in both Program Files", files: [PROGRAM_FILES, PROGRAM_FILES_X86], found: PROGRAM_FILES },
  { name: "Git in Program Files (x86)", files: [PROGRAM_FILES_X86], found: PROGRAM_FILES_X86 },
  { name: "the System32 launcher on PATH", where: join("windows", "system32", "bash.exe"), found: null },
  { name: "the WindowsApps launcher on PATH", where: join("microsoft", "windowsapps", "bash.exe"), found: null },
  { name: "Git Bash on PATH", where: ON_PATH, found: ON_PATH, saved: ON_PATH },
  { name: "Git Bash on PATH and a saved one", where: ON_PATH, found: ON_PATH, saved: OVERRIDE },
]
// The hook saves a bash found through PATH in the user environment. [Environment] is replaced before the script is
// loaded, so on Windows the real one is neither read nor written.
const RUN_WITH_FAKE_USER_ENVIRONMENT = `
class UserEnvironment {
  static [string] $File
  static [string] GetEnvironmentVariable([string] $Name, [string] $Target) {
    if (-not [System.IO.File]::Exists([UserEnvironment]::File)) { return $null }
    return [System.IO.File]::ReadAllText([UserEnvironment]::File)
  }
  static [void] SetEnvironmentVariable([string] $Name, [string] $Value, [string] $Target) {
    [System.IO.File]::WriteAllText([UserEnvironment]::File, "$Target $Name=$Value")
  }
}
[UserEnvironment]::File = $args[1]
[psobject].Assembly.GetType("System.Management.Automation.TypeAccelerators")::Add("Environment", [UserEnvironment])
& $args[0]
exit $LASTEXITCODE
`

for (const { name, files = [], override, where, found, saved } of GIT_BASH_CASES) {
  const title = `#given no Node and ${name} #when bootstrap.ps1 runs #then it resolves ${found ?? "no Git Bash"}`
  test(title, { skip: POWERSHELL === undefined && !process.env.CI && "pwsh is not installed" }, async () => {
    assert.ok(POWERSHELL, "CI must run these cases, and pwsh is not on PATH")
    // where.exe answers with long names, and the temp folder of a Windows runner has a short one (RUNNER~1).
    const host = await realpath(await mkdtemp(join(tmpdir(), "omo-bootstrap-ps-")))
    try {
      for (const file of where === undefined ? files : [where]) {
        await mkdir(dirname(join(host, file)), { recursive: true })
        await writeFile(join(host, file), "")
      }
      if (!WINDOWS) {
        const answer = where === undefined ? "exit 1" : `echo '${join(host, where)}'`
        await writeFile(join(host, "where.exe"), `#!/bin/sh\n${answer}\n`, { mode: 0o755 })
      }

      const userEnvironment = join(host, "user-environment")
      const savedLine = (file) => `User OMO_CODEX_GIT_BASH_PATH=${join(host, file)}`
      if (saved !== undefined && saved !== found) await writeFile(userEnvironment, savedLine(saved))
      const runner = join(host, "run.ps1")
      await writeFile(runner, RUN_WITH_FAKE_USER_ENVIRONMENT)
      const script = join(root, BOOTSTRAP_SCRIPT_RELATIVE_PATH)
      const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", runner, script, userEnvironment]
      const run = spawnSync(POWERSHELL, args, {
        // where.exe on Windows searches the working directory first.
        cwd: host,
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
        env: {
          SystemRoot: dirname(SYSTEM32),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          PATH: [WINDOWS ? SYSTEM32 : host, ...(where === undefined ? [] : [dirname(join(host, where))])].join(
            delimiter,
          ),
          HOME: host,
          USERPROFILE: host,
          CODEX_HOME: host,
          PLUGIN_ROOT: host,
          PLUGIN_DATA: host,
          ProgramFiles: join(host, "pf"),
          "ProgramFiles(x86)": join(host, "pf86"),
          DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1",
          ...(override === undefined ? {} : { OMO_CODEX_GIT_BASH_PATH: join(host, override) }),
        },
      })

      assert.equal(run.status, 0, `${run.error}\n${run.stderr}`)
      const log = await readFile(join(host, "bootstrap", "ps-bootstrap.log"), "utf8")
      const resolved = /git bash resolved at (.+) source=/.exec(log)?.[1] ?? null
      assert.equal(resolved, found === null ? null : join(host, found), log)
      assert.equal(log.includes("component=git_bash reason=not-found"), found === null, log)
      const stored = existsSync(userEnvironment) ? await readFile(userEnvironment, "utf8") : null
      assert.equal(stored, saved === undefined ? null : savedLine(saved), log)
    } finally {
      await rm(host, { recursive: true, force: true })
    }
  })
}

test(
  "#given a module path of the person's own #when bootstrap.ps1 starts the node hook #then the hook gets that path",
  { skip: POWERSHELL === undefined && !process.env.CI && "pwsh is not installed" },
  async () => {
    assert.ok(POWERSHELL, "CI must run this case, and pwsh is not on PATH")
    // given
    const host = await mkdtemp(join(tmpdir(), "omo-bootstrap-ps-"))
    try {
      const own = join(host, "own-modules")
      const seen = join(host, "seen")
      const hook = join(host, "components", "bootstrap", "dist", "cli.js")
      await mkdir(dirname(hook), { recursive: true })
      await writeFile(hook, `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.PSModulePath ?? "")`)

      // when
      const script = join(root, BOOTSTRAP_SCRIPT_RELATIVE_PATH)
      const run = spawnSync(POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], {
        cwd: host,
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
        env: {
          ...process.env,
          CODEX_HOME: host,
          PLUGIN_ROOT: host,
          PLUGIN_DATA: host,
          NODE_REPL_NODE_PATH: process.execPath,
          PSModulePath: own,
        },
      })

      // then
      assert.equal(run.status, 0, `${run.error}\n${run.stderr}`)
      assert.ok((await readFile(seen, "utf8")).split(delimiter).includes(own))
    } finally {
      await rm(host, { recursive: true, force: true })
    }
  },
)

test("#given the aggregate and bootstrap component hook manifests #when commandWindows entries are read #then the bootstrap SessionStart hook launches bootstrap.ps1", async () => {
  const aggregateHooks = await readAggregateHookManifests()
  for (const source of HOOK_MANIFEST_SOURCES) {
    // given
    const hooks = aggregateHooks.find((manifest) => manifest.source === source)?.hooks ?? (await readJson(source))

    // when
    const launchers = collectCommandHooks(hooks, source)
      .map(({ handler }) => handler.commandWindows)
      .filter((command) => typeof command === "string" && command.includes(BOOTSTRAP_PS1_COMMAND_WINDOWS_TARGET))

    // then
    assert.equal(launchers.length, 1, `${source} must register exactly one commandWindows pointing at bootstrap.ps1`)
    assert.match(
      launchers[0],
      /^C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe -NoProfile -ExecutionPolicy Bypass -File /,
      `${source} must launch bootstrap.ps1 with -NoProfile and -File`,
    )
  }
})
