import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { CACHE_FILENAME, CACHE_VERSION, setupDetectInputStats } from "../bin/lib/setup-detect-cache.js"
import { FAKE_ENGINE_MODULE } from "./fake-engine.fixture"

const SOURCE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const TTY_DRIVER = resolve(fileURLToPath(new URL("tty-driver.py", import.meta.url)))
const ANSI_RED = "\u001b[31m"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A copied launcher over a fake engine that records its spawn and exits 0. */
function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-banner-color-"))
  roots.push(root)
  const packageRoot = join(root, "app")
  cpSync(join(SOURCE_ROOT, "bin"), join(packageRoot, "bin"), { recursive: true })
  write(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "omo-ai",
      version: "1.2.3-test.0",
      type: "module",
      dependencies: { "@code-yeongyu/senpi": "2026.8.9" },
    }),
  )
  const senpiRoot = join(packageRoot, "node_modules", "@code-yeongyu", "senpi")
  write(
    join(senpiRoot, "package.json"),
    JSON.stringify({
      name: "@code-yeongyu/senpi",
      version: "2026.8.9",
      type: "module",
      exports: { ".": "./dist/index.js", "./runtime-manifest.json": "./dist/bundle/runtime-manifest.json" },
    }),
  )
  write(join(senpiRoot, "dist", "index.js"), FAKE_ENGINE_MODULE)
  write(
    join(senpiRoot, "dist", "bundle", "cli.js"),
    `
import { writeFileSync } from "node:fs"
writeFileSync(process.env.CAPTURE_FILE, "spawned")
process.exit(0)
`,
  )
  write(join(senpiRoot, "dist", "bundle", "runtime-manifest.json"), "{}\n")
  for (const artifact of [
    "plugin/package.json",
    "plugin/extensions/omo.js",
    "plugin/runtime/lsp-daemon/dist/cli.js",
    "plugin/runtime/agent-toolkit/cli.js",
  ])
    write(join(packageRoot, artifact), "fixture\n")
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  const agentDir = join(root, "senpi-agent")
  return {
    home,
    launcher: join(packageRoot, "bin", "omo.js"),
    captureFile: join(root, "capture.txt"),
    cachePath: join(agentDir, CACHE_FILENAME),
    env: { HOME: home, SENPI_CODING_AGENT_DIR: agentDir, XDG_DATA_HOME: join(root, "xdg") },
  }
}

/**
 * A stale or missing setup-suggestion cache makes an interactive launch spawn a detached, unref'd
 * refresh child that writes into the agent dir under the fixture root. Nothing can await it, so it
 * could recreate the root after afterEach removed it (#10398). A fresh cache means no child at all.
 */
function seedFreshSetupCache(cachePath: string, env: NodeJS.ProcessEnv, home: string): string {
  const entry = `${JSON.stringify({
    version: CACHE_VERSION,
    writtenAt: Date.now(),
    inputs: setupDetectInputStats(env, home),
    suggestion: false,
  })}\n`
  write(cachePath, entry)
  return entry
}

describe("interactive launch banner styling (#8442)", () => {
  test.skipIf(process.platform === "win32")(
    "#given a color-enabled terminal #when an interactive launch prints the version banner #then the banner carries no error coloring",
    () => {
      // given
      const fixture = createFixture()
      const inherited: NodeJS.ProcessEnv = { ...process.env, CAPTURE_FILE: fixture.captureFile, FORCE_COLOR: "1" }
      delete inherited.OMO_CODING_AGENT_DIR
      delete inherited.PI_CODING_AGENT_DIR
      delete inherited.NO_COLOR
      const env = { ...inherited, ...fixture.env }
      const cache = seedFreshSetupCache(fixture.cachePath, env, fixture.home)

      // when
      const result = spawnSync("python3", [TTY_DRIVER, "", "", process.execPath, fixture.launcher], {
        encoding: "utf8",
        env,
      })

      // then
      expect(result.status).toBe(0)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain("omo (omo-ai beta 1.2.3-test.0)")
      expect(output).not.toContain(ANSI_RED)
      expect(readFileSync(fixture.captureFile, "utf8")).toBe("spawned")
      // The launch read the cache as fresh: no detached refresh child was spawned to rewrite it.
      expect(readFileSync(fixture.cachePath, "utf8")).toBe(cache)
    },
  )
})

test.skipIf(process.platform === "win32")(
  "#given a legacy sign-in #when the npm launcher runs twice on a terminal #then only the removal launch suggests login",
  () => {
    const fixture = createFixture()
    const env = {
      ...fixture.env,
      PATH: process.env.PATH,
      OMO_RUNTIME: "bun",
      CAPTURE_FILE: fixture.captureFile,
    }
    const cache = seedFreshSetupCache(fixture.cachePath, env, fixture.home)
    const selected = join(fixture.home, "selected")
    const path = join(selected, "credentials.json")
    const original = join(fixture.home, ".omo", "credentials.json")
    const legacy = JSON.stringify({ signingPrivateKey: "synthetic-signing", sealingPrivateKey: "synthetic-sealing" })
    write(original, legacy)
    write(path, legacy)
    const run = () => {
      const result = spawnSync(
        "python3",
        [TTY_DRIVER, "", "", process.execPath, fixture.launcher, "--omo-home", selected],
        { encoding: "utf8", env },
      )
      expect(result.status).toBe(0)
      expect(result.stdout).not.toContain("synthetic-")
      return result.stdout
    }

    const first = run()
    expect(existsSync(path)).toBe(false)
    expect(first.match(/omo login/g) ?? []).toHaveLength(1)
    expect(run()).not.toContain("omo login")
    write(path, JSON.stringify({ signingPrivateKey: "synthetic-only" }))
    expect(run()).not.toContain("omo login")
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(original, "utf8")).toBe(legacy)
    expect(readFileSync(fixture.captureFile, "utf8")).toBe("spawned")
    expect(readFileSync(fixture.cachePath, "utf8")).toBe(cache)
  },
)
