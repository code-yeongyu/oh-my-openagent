import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createRequire } from "node:module"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { NODELESS_SYSTEM_DIRS, NODELESS_UNAVAILABLE } from "./bun-bin-shim.fixture"

const packageRoot = join(import.meta.dir, "..")
// Each step's absolute cap, inside the test's 240 s: a step never overruns the test budget (#13974).
const STEP_BOUND_MS = 200_000
// A step with a progress probe fails once STEP_STALL_MS passes with no measurable progress anywhere in
// this file's run root: that is a hung install (a blackholed registry, a dead postinstall), not a slow
// one. Watching work instead of wall clock keeps a loaded runner's slower-but-progressing install from
// being a false red; the absolute cap above still bounds the test's budget and names the last progress.
const STEP_STALL_MS = 90_000
const PROBE_INTERVAL_MS = 15_000

/** A signature of all filesystem work under the run root: entry count and total bytes. */
function runRootProgress(rootDir: string): () => string {
  return () => {
    let entries = 0
    let bytes = 0
    const walk = (dir: string): void => {
      let listing
      try {
        listing = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of listing) {
        entries += 1
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else {
          try {
            bytes += statSync(path).size
          } catch {
            // A file replaced mid-walk reads as zero progress for one sample; never a crash.
          }
        }
      }
    }
    walk(rootDir)
    return "entries=" + entries + " bytes=" + bytes
  }
}

type Step = { readonly exitCode: number; readonly stdout: string; readonly stderr: string }

/** Fails with the command, its exit code and the tail of its output, so a red names its cause (#10075). */
function expectSuccess(command: string, result: Step) {
  const message = [
    `${command} exited ${result.exitCode}`,
    `stdout:\n${result.stdout.slice(-8192)}`,
    `stderr:\n${result.stderr.slice(-8192)}`,
  ].join("\n")
  expect(result.exitCode, message).toBe(0)
}

/**
 * Runs one command and awaits its exit. Without a probe it fails at the absolute cap. With one, it
 * also fails - sooner - once the probe shows no progress for STEP_STALL_MS, and every failure names
 * the last observed progress so a red under load carries its own evidence (#12246).
 */
async function step(
  cmd: readonly string[],
  options: { cwd: string; env?: Record<string, string | undefined>; progress?: () => string },
): Promise<Step> {
  const proc = Bun.spawn([...cmd], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const probe = options.progress
  let lastProgress = probe?.() ?? ""
  let lastProgressAt = Date.now()
  let stalledForMs = 0
  let probeTimer: ReturnType<typeof setInterval> | undefined
  if (probe !== undefined) {
    probeTimer = setInterval(() => {
      const current = probe()
      if (current !== lastProgress) {
        lastProgress = current
        lastProgressAt = Date.now()
        return
      }
      const quietForMs = Date.now() - lastProgressAt
      if (quietForMs >= STEP_STALL_MS) {
        stalledForMs = quietForMs
        proc.kill()
      }
    }, PROBE_INTERVAL_MS)
  }
  const progressNote = probe === undefined ? "" : "; last progress " + lastProgress
  let bound: ReturnType<typeof setTimeout> | undefined
  const overran = new Promise<never>((_, reject) => {
    bound = setTimeout(() => {
      proc.kill()
      reject(new Error(cmd.join(" ") + " did not exit within " + STEP_BOUND_MS + " ms" + progressNote))
    }, STEP_BOUND_MS)
  })
  try {
    const [exitCode, stdout, stderr] = await Promise.race([
      Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      overran,
    ])
    if (stalledForMs > 0) {
      throw new Error(
        cmd.join(" ") +
          " made no progress for " +
          stalledForMs +
          " ms (last progress " +
          lastProgress +
          "); stderr: " +
          stderr.slice(0, 2_000),
      )
    }
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(bound)
    if (probeTimer !== undefined) clearInterval(probeTimer)
  }
}

// Every `bun add` this file runs: the cache it used and how many top-level cache entries it added (#13974).
const installs: { readonly cache: string; readonly added: number }[] = []
const cacheEntries = (cache: string): number => (existsSync(cache) ? readdirSync(cache).length : 0)

let root = ""
let tarball = ""

/**
 * Runs `bun add` against this file's own install cache under its temp root, shared by both installs so the dependency
 * tree (~631 MB) is downloaded once (#13974). It is never the host's cache, and `--backend copyfile` copies files out of
 * it, so the engine preparation that rewrites engine files in place reaches neither cache (#13819).
 */
async function bunAddInIsolatedCache(
  consumer: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<Step> {
  const cache = join(root, "bun-install-cache")
  const before = cacheEntries(cache)
  // bun stages package extraction in TMPDIR. Pointed at the shared OS temp dir, a killed install
  // leaves an unowned staging directory behind (#9766); inside the run root, afterAll removes it on
  // every path, kill included.
  const staging = join(root, "staging", basename(consumer))
  mkdirSync(staging, { recursive: true })
  const result = await step(["bun", "add", "--backend", "copyfile", ...args, tarball], {
    cwd: consumer,
    env: {
      ...process.env,
      ...env,
      BUN_INSTALL_CACHE_DIR: cache,
      TMPDIR: staging,
      TMP: staging,
      TEMP: staging,
    },
    progress: runRootProgress(root),
  })
  installs.push({ cache, added: cacheEntries(cache) - before })
  return result
}

function newConsumer(name: string): string {
  const consumer = join(root, name)
  mkdirSync(consumer, { recursive: true })
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "omo-ai-consumer", private: true }))
  return consumer
}

function installedSenpiRoot(installedPackageRoot: string): string | undefined {
  const consumerRequire = createRequire(join(installedPackageRoot, "package.json"))
  return (consumerRequire.resolve.paths("@code-yeongyu/senpi") ?? [])
    .map((searchPath) => join(searchPath, "@code-yeongyu", "senpi"))
    .find((candidate) => existsSync(join(candidate, "package.json")))
}

describe("omo-ai packed install", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "omo-ai-packed-install-"))
    const pack = await step(["bun", "pm", "pack", "--ignore-scripts", "--destination", root], { cwd: packageRoot })
    expectSuccess("bun pm pack --ignore-scripts", pack)
    const packed = [...new Bun.Glob("*.tgz").scanSync(root)][0]
    expect(packed).toBeDefined()
    tarball = join(root, packed!)
  }, 60_000)

  // Removing two copied install trees and their shared cache (~2 GB) outlasts the 40 s default hook bound on Windows.
  afterAll(() => {
    if (root !== "") rmSync(root, { recursive: true, force: true })
  }, STEP_BOUND_MS)

  // The trusted install is the global one `omo update` and the documented install line run (`bun add -g --trust`).
  test("ships the Senpi patch installer and installs its Senpi", async () => {
    const listing = await step(["tar", "-tzf", tarball], { cwd: root })
    expectSuccess("tar -tzf", listing)
    const entries = listing.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((entry) => entry.replaceAll("/", sep))
    expect(entries).toContain(join("package", "bin", "senpi-patch.mjs"))

    const bunInstall = join(root, "bun-global")
    const install = await bunAddInIsolatedCache(newConsumer("consumer-trusted"), ["-g", "--trust"], {
      BUN_INSTALL: bunInstall,
    })
    expectSuccess("bun add -g --backend copyfile --trust", install)
    const globalModules = join(bunInstall, "install", "global", "node_modules")
    const installedPackageRoot = join(globalModules, "omo-ai")
    const senpiRoot = installedSenpiRoot(installedPackageRoot)
    expect(senpiRoot).toBeDefined()

    // omo#8247: the ~255 MiB checker npm payload is deliberately absent from a native install. The
    // extension resolves it from plugin/extensions/omo.js, and that lookup walks the same node_modules
    // chain as the package root, so the miss is proven here without the staged plugin payload (which
    // build:omo-native produces; package-shape.test.ts pins the downloader in the source bundle).
    const extensionRequire = createRequire(join(installedPackageRoot, "plugin", "extensions", "omo.js"))
    expect(existsSync(join(installedPackageRoot, "node_modules", "@code-yeongyu", "comment-checker"))).toBe(false)
    expect(existsSync(join(globalModules, "@code-yeongyu", "comment-checker"))).toBe(false)
    expect(() => extensionRequire.resolve("@code-yeongyu/comment-checker")).toThrow()

    // #15865: that install starts where node is not on PATH, and with no runtime at all it names the
    // fix instead of `env: node: No such file or directory`. Windows runs bun's own shim instead.
    if (NODELESS_UNAVAILABLE) return
    const home = join(root, "home-global")
    const bunOnly = join(root, "bun-only-path")
    mkdirSync(home, { recursive: true })
    mkdirSync(bunOnly, { recursive: true })
    symlinkSync(process.execPath, join(bunOnly, "bun"))
    const omo = join(bunInstall, "bin", "omo")
    const version = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version
    const nodeless = await step([omo, "--version"], {
      cwd: root,
      env: { HOME: home, BUN_INSTALL: bunInstall, PATH: `${bunOnly}:${NODELESS_SYSTEM_DIRS}` },
    })
    expect(nodeless.stderr).toBe("")
    expect(nodeless.exitCode).toBe(0)
    expect(nodeless.stdout).toStartWith(`omo ${version} `)
    const noRuntime = await step([omo, "--version"], { cwd: root, env: { HOME: home, PATH: NODELESS_SYSTEM_DIRS } })
    expect(noRuntime.exitCode).toBe(127)
    expect(noRuntime.stdout).toBe("")
    expect(noRuntime.stderr).toContain("https://get.omo.dev/install.sh")
    expect(noRuntime.stderr.trim().split("\n")).toHaveLength(1)
  }, 240_000)

  // #8713: with install scripts blocked (ignore-scripts=true, Bun's untrusted-postinstall default)
  // the first engine launch has to prepare the engine itself.
  test("prepares the engine on the first launch when install scripts never ran", async () => {
    const consumer = newConsumer("consumer-ignore-scripts")
    const home = join(root, "home")
    mkdirSync(home, { recursive: true })
    const install = await bunAddInIsolatedCache(consumer, ["--ignore-scripts"])
    expectSuccess("bun add --backend copyfile --ignore-scripts", install)
    const installedPackageRoot = join(consumer, "node_modules", "omo-ai")
    const senpiRoot = installedSenpiRoot(installedPackageRoot)
    expect(senpiRoot).toBeDefined()
    const stamp = join(senpiRoot!, ".omo-engine-prepared")
    // The stamp is the precondition: a hardlinked Bun cache can already carry rewritten engine files.
    expect(existsSync(stamp)).toBe(false)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMO_RUNTIME: "node",
      OMO_CODING_AGENT_DIR: join(home, ".omo", "agent"),
    }
    delete env.SENPI_RPC_INTERNAL_KEY_STDIN
    const launch = await step(["node", join(installedPackageRoot, "bin", "omo.js"), "--help"], {
      cwd: consumer,
      env,
      progress: runRootProgress(root),
    })
    expect(launch.stderr).not.toContain("could not prepare the installed engine")
    expectSuccess("node omo.js --help", launch)
    const omoVersion = JSON.parse(readFileSync(join(installedPackageRoot, "package.json"), "utf8")).version
    expect(readFileSync(stamp, "utf8").trim()).toBe(omoVersion)
  }, 240_000)

  // #13974: the dependency tree (~631 MB) is downloaded once per file; the second install reads the warm cache.
  test("downloads the dependency tree once for both installs", () => {
    expect(installs.length).toBe(2)
    expect(new Set(installs.map((install) => install.cache)).size).toBe(1)
    expect(installs[0]!.added).toBeGreaterThan(0)
    expect(installs[1]!.added).toBe(0)
  })
})
