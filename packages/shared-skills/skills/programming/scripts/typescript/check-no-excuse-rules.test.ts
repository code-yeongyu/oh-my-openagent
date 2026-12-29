import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

// Regression for lazycodex#111: the script must resolve `typescript` from the
// caller project (cwd), not from the script's own location, so it works when
// executed from an installed `~/.codex/...` skill cache.

const scriptSource = join(import.meta.dir, "check-no-excuse-rules.ts")
const repoRequire = createRequire(import.meta.url)
const typescriptPackageDir = dirname(repoRequire.resolve("typescript/package.json"))

let tempRoot = ""
let cachedScript = ""
let callerDir = ""
let callerWithoutTypescriptDir = ""
let sizeDir = ""

function runNoExcuse(cwd: string, target: string) {
  return spawnSync(process.execPath, ["--no-install", cachedScript, target], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  })
}

const standInCompilerSource = `import { spawn } from "node:child_process"
import fs from "node:fs"
const real = process.env.NO_EXCUSE_STANDIN_REAL, release = process.env.NO_EXCUSE_STANDIN_RELEASE, pidFile = process.env.NO_EXCUSE_STANDIN_PID
if (real === undefined || release === undefined || pidFile === undefined) { process.stderr.write("stand-in compiler needs NO_EXCUSE_STANDIN_REAL, NO_EXCUSE_STANDIN_RELEASE and NO_EXCUSE_STANDIN_PID\\n"); process.exit(2) }
fs.writeFileSync(pidFile, String(process.pid)); process.stderr.write("stand-in compiler started\\n")
const child = spawn(real, process.argv.slice(2), { stdio: "inherit", windowsHide: true })
child.on("error", (error) => { process.stderr.write(error.message + "\\n"); process.exit(1) })
child.on("exit", (code) => { setInterval(() => { if (fs.existsSync(release)) process.exit(code ?? 1) }, 10) })
`

// Bun on Windows ends non-detached children with their parent. Run the stand-in
// outside that job so it can answer the API call and still wait for our release.
// Inherit all three streams: the regression must still catch a leaked caller pipe.
const windowsCompilerSource = `import { spawn } from "node:child_process"
if (process.env.NO_EXCUSE_STANDIN_WORKER === "1") {
  await import("./stand-in-compiler.mjs")
} else {
  const worker = spawn(process.execPath, process.argv.slice(2), {
    detached: true, windowsHide: true, stdio: "inherit",
    env: { ...process.env, NO_EXCUSE_STANDIN_WORKER: "1" },
  })
  worker.on("error", (error) => { process.stderr.write(error.message + "\\n"); process.exit(1) })
  worker.on("exit", (code) => process.exit(code ?? 1))
}`

function createStandInCompiler(root: string): string {
  const callerDir = join(root, "caller")
  const modulesDir = join(callerDir, "node_modules")
  mkdirSync(modulesDir, { recursive: true })
  cpSync(typescriptPackageDir, join(modulesDir, "typescript"), { recursive: true })
  const platformName = `typescript-${process.platform}-${process.arch}`
  const platformDir = join(modulesDir, "@typescript", platformName)
  const libDir = join(platformDir, "lib")
  mkdirSync(libDir, { recursive: true })
  writeFileSync(
    join(platformDir, "package.json"),
    JSON.stringify({ name: `@typescript/${platformName}`, version: "7.1.2" }),
  )
  writeFileSync(join(callerDir, "clean.ts"), "export const answer: number = 42\n")
  const sourcePath = join(root, "stand-in-compiler.mjs")
  writeFileSync(sourcePath, standInCompilerSource)
  if (process.platform === "win32") {
    const launcherPath = join(root, "compiler-launcher.mjs")
    writeFileSync(launcherPath, windowsCompilerSource)
    const exePath = join(libDir, "tsc.exe")
    const built = spawnSync(process.execPath, ["build", "--compile", `--outfile=${exePath}`, launcherPath], {
      encoding: "utf8",
    })
    if (built.status !== 0) throw new Error(`failed to build stand-in compiler: ${built.stderr || built.stdout}`)
    return callerDir
  }
  const exePath = join(libDir, "tsc")
  writeFileSync(exePath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sourcePath)} "$@"\n`)
  chmodSync(exePath, 0o755)
  return callerDir
}

function createCallerWithoutCompilerHelpers(root: string): string {
  const callerDir = join(root, "legacy-caller")
  const packageDir = join(callerDir, "node_modules", "typescript")
  mkdirSync(packageDir, { recursive: true })
  const asyncSource = pathToFileURL(join(typescriptPackageDir, "dist/api/async/api.js")).href
  const astSource = pathToFileURL(join(typescriptPackageDir, "dist/ast/index.js")).href
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "typescript",
      type: "module",
      exports: { "./package.json": "./package.json", "./async": "./async.mjs", "./ast": "./ast.mjs" },
    }),
  )
  writeFileSync(join(packageDir, "async.mjs"), `export * from ${JSON.stringify(asyncSource)}\n`)
  writeFileSync(join(packageDir, "ast.mjs"), `export * from ${JSON.stringify(astSource)}\n`)
  writeFileSync(join(callerDir, "clean.ts"), "export const answer: number = 42\n")
  writeFileSync(join(callerDir, "violating.ts"), "const x = foo as any\nexport default x\n")
  return callerDir
}

async function resolveRealCompilerExe(): Promise<string> {
  const modulePath = join(typescriptPackageDir, "dist/api/nodeProcess.js")
  const module: unknown = await import(pathToFileURL(modulePath).href)
  if (
    typeof module !== "object" ||
    module === null ||
    !("getDefaultExePath" in module) ||
    typeof module.getDefaultExePath !== "function"
  ) {
    throw new Error("cannot resolve the TypeScript compiler executable")
  }
  const exe: unknown = module.getDefaultExePath()
  if (typeof exe !== "string") throw new Error("cannot resolve the TypeScript compiler executable")
  return exe
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 500 && processIsAlive(pid); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("#given the no-excuse script is executed from an installed ~/.codex-style skill cache", () => {
  beforeAll(() => {
    // given a cache copy of the script outside any project, and two caller projects:
    // one providing node_modules/typescript, one without typescript at all
    tempRoot = mkdtempSync(join(tmpdir(), "no-excuse-cache-repro-"))
    const cacheDir = join(tempRoot, ".codex", "skills", "programming", "scripts", "typescript")
    mkdirSync(cacheDir, { recursive: true })
    cachedScript = join(cacheDir, "check-no-excuse-rules.ts")
    copyFileSync(scriptSource, cachedScript)

    callerDir = join(tempRoot, "caller-project")
    mkdirSync(join(callerDir, "node_modules"), { recursive: true })
    symlinkSync(typescriptPackageDir, join(callerDir, "node_modules", "typescript"), "junction")
    writeFileSync(join(callerDir, "clean.ts"), "export const answer: number = 42\n")
    writeFileSync(join(callerDir, "violating.ts"), "const x = foo as any\nexport default x\n")

    callerWithoutTypescriptDir = join(tempRoot, "caller-without-typescript")
    mkdirSync(callerWithoutTypescriptDir, { recursive: true })
    writeFileSync(join(callerWithoutTypescriptDir, "clean.ts"), "export const answer: number = 42\n")

    sizeDir = join(tempRoot, "size-project")
    mkdirSync(join(sizeDir, "node_modules"), { recursive: true })
    symlinkSync(typescriptPackageDir, join(sizeDir, "node_modules", "typescript"), "junction")
    writeFileSync(
      join(sizeDir, "250.ts"),
      Array.from({ length: 250 }, (_, index) => `export const line${index} = ${index}`).join("\n") + "\n",
    )
    writeFileSync(
      join(sizeDir, "251.ts"),
      Array.from({ length: 251 }, (_, index) => `export const line${index} = ${index}`).join("\n") + "\n",
    )
  })

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  // A generous timeout: the first run does a cold TypeScript program load in a
  // spawned subprocess, which can exceed bun test's 5s default on a cold cache
  // (matches the 60s spawnSync ceiling). This bounds the subprocess, it does not
  // wait on wall-clock time as behavior.
  test("#when the caller project provides typescript #then it resolves the caller's typescript and exits 0", () => {
    // when no-excuse runs from the cache copy against the caller project
    const result = runNoExcuse(callerDir, "clean.ts")

    // then the caller's own typescript is used and the clean file passes
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("No violations in 1 file(s).")
  }, 60_000)

  test("#when a checked file violates the rules #then violations are still reported with exit 1", () => {
    // when no-excuse runs against a file containing `as any`
    const result = runNoExcuse(callerDir, "violating.ts")

    // then the existing CLI behavior is unchanged
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("[no-any-assertion]")
  }, 60_000)

  test("#when the caller project genuinely lacks typescript #then it fails with a clear error and exit 2", () => {
    // when no-excuse runs from a caller project with no local typescript
    const result = runNoExcuse(callerWithoutTypescriptDir, "clean.ts")

    // then it reports the resolution problem instead of crashing mid-analysis
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('cannot resolve "typescript" from the caller project')
  }, 60_000)

  test("#when Bun may auto-install and the caller lacks typescript #then it fails with the same clear error", () => {
    // when no-excuse runs the way the skill documents it, without --no-install
    const result = spawnSync(process.execPath, ["run", cachedScript, "clean.ts"], {
      cwd: callerWithoutTypescriptDir,
      encoding: "utf8",
      env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(tempRoot, "bun-cache") },
      timeout: 60_000,
    })

    // then it reports the missing package instead of letting Bun fetch one into its cache
    expect(result.error).toBeUndefined()
    expect(result.stderr).toContain('cannot resolve "typescript" from the caller project')
    expect(result.status).toBe(2)
    expect(existsSync(join(tempRoot, "bun-cache"))).toBe(false)
  })

  test("#when pure LOC is at the ceiling #then 250 passes and 251 reports oversized-file", () => {
    const passing = runNoExcuse(sizeDir, "250.ts")
    expect(passing.status).toBe(0)
    expect(passing.stdout).toContain("No violations in 1 file(s).")

    const failing = runNoExcuse(sizeDir, "251.ts")
    expect(failing.status).toBe(1)
    expect(failing.stderr).toContain("[oversized-file]")
  })

  test("#when the compiler waits for a release file #then the caller returns while the compiler is still alive", async () => {
    const standInRoot = join(tempRoot, "stand-in")
    mkdirSync(standInRoot, { recursive: true })
    const callerDir = createStandInCompiler(standInRoot)
    const releaseFile = join(standInRoot, "release")
    const pidFile = join(standInRoot, "compiler.pid")
    const realCompiler = await resolveRealCompilerExe()
    const result = spawnSync(process.execPath, ["--no-install", cachedScript, "clean.ts"], {
      cwd: callerDir,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        NO_EXCUSE_STANDIN_REAL: realCompiler,
        NO_EXCUSE_STANDIN_RELEASE: releaseFile,
        NO_EXCUSE_STANDIN_PID: pidFile,
      },
    })
    try {
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("No violations in 1 file(s).")
      expect(result.stderr).toContain("stand-in compiler started")
      const pid = Number(readFileSync(pidFile, "utf8"))
      expect(Number.isInteger(pid) && pid > 0).toBe(true)
      expect(processIsAlive(pid)).toBe(true)
      expect(existsSync(releaseFile)).toBe(false)
    } finally {
      if (existsSync(pidFile)) {
        writeFileSync(releaseFile, "")
        await waitForProcessExit(Number(readFileSync(pidFile, "utf8")))
      }
    }
  })

  test("#when a caller's typescript has no compiler helpers #then the check still answers", () => {
    const legacyCallerDir = createCallerWithoutCompilerHelpers(join(tempRoot, "legacy"))
    const passing = runNoExcuse(legacyCallerDir, "clean.ts")
    expect(passing.error).toBeUndefined()
    expect(passing.status).toBe(0)
    expect(passing.stdout).toContain("No violations in 1 file(s).")

    const failing = runNoExcuse(legacyCallerDir, "violating.ts")
    expect(failing.error).toBeUndefined()
    expect(failing.status).toBe(1)
    expect(failing.stderr).toContain("[no-any-assertion]")
  })

  test("#when TMPDIR is too long for a Unix socket #then the check still answers", () => {
    const padding = Math.max(1, 120 - Buffer.byteLength(tempRoot) - 1)
    const longTmpdir = join(tempRoot, "t".repeat(padding))
    expect(Buffer.byteLength(longTmpdir)).toBeGreaterThan(103)
    mkdirSync(longTmpdir, { recursive: true })
    const result = spawnSync(process.execPath, ["--no-install", cachedScript, "clean.ts"], {
      cwd: callerDir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, TMPDIR: longTmpdir },
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("No violations in 1 file(s).")
  })
})
