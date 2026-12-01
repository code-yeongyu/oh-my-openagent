import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

/**
 * #15984 at the JS launcher's process boundary: `omo daemon run` is done once the engine's ensure answer is printed.
 * The real `bin/omo.js` runs against a fake engine that answers the ensure with a line larger than a pipe buffer, and a
 * fake thread SDK whose warm leaves a referenced handle behind (a warm's socket that never closes). The process must
 * still exit with ensure's code, and the answer must reach the pipe whole.
 */

const SOURCE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const roots: string[] = []

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function createFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-launcher-daemon-run-")))
  roots.push(root)
  const packageRoot = join(root, "app")
  cpSync(join(SOURCE_ROOT, "bin"), join(packageRoot, "bin"), { recursive: true })
  writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "omo-ai",
      version: "1.2.3-test.0",
      type: "module",
      dependencies: { "@code-yeongyu/senpi": "2026.8.9" },
    }),
  )
  const senpiRoot = join(packageRoot, "node_modules", "@code-yeongyu", "senpi")
  writeFile(
    join(senpiRoot, "package.json"),
    JSON.stringify({
      name: "@code-yeongyu/senpi",
      version: "2026.8.9",
      type: "module",
      exports: { ".": "./dist/index.js", "./runtime-manifest.json": "./dist/bundle/runtime-manifest.json" },
    }),
  )
  writeFile(join(senpiRoot, "dist", "index.js"), "export const fixture = true\n")
  writeFile(join(senpiRoot, "dist", "bundle", "runtime-manifest.json"), "{}\n")
  // The engine's `host ensure --json`: one JSON line, larger than a pipe buffer (and under the engine call's 1 MiB capture), then exit 0.
  writeFile(
    join(senpiRoot, "dist", "bundle", "cli.js"),
    `
if (process.argv[2] !== "host" || process.argv[3] !== "ensure") process.exit(9)
process.stdout.write(JSON.stringify({ action: "start", pid: 4242, detail: "x".repeat(1 << 18) }) + "\\n")
`,
  )
  writeFile(
    join(packageRoot, "plugin", "daemon-launch-spec.json"),
    JSON.stringify({ schemaVersion: 1, argv: ["--mode", "rpc"], env: {} }),
  )
  // The thread client sidecar a real install ships; this one offers no remote surface, so reads stay local.
  writeFile(join(packageRoot, "plugin", "extensions", "omo-thread-client.js"), "export {}\n")
  writeFile(
    join(packageRoot, "plugin", "runtime", "thread-sdk", "sdk.js"),
    `
export const processAccountId = () => 501
export function createThreadSdk() {
  return {
    // The warm answers, but its connection stays open: a referenced handle nothing ever closes.
    warmDaemon: async () => {
      setInterval(() => {}, 60_000)
      return { kind: "warm", state: "warmed" }
    },
    dispose: async () => undefined,
  }
}
`,
  )
  return { root, packageRoot }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("omo daemon run through the JS launcher", () => {
  test("#given a warm that leaves a handle open #when daemon run answers #then the process exits with ensure's code and its whole answer on the pipe", () => {
    // given
    const fixture = createFixture()
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/usr/bin:/bin", HOME: fixture.root }
    delete env.OMO_CODING_AGENT_DIR
    delete env.SENPI_CODING_AGENT_DIR
    delete env.PI_CODING_AGENT_DIR
    // when
    const result = spawnSync(
      process.execPath,
      [join(fixture.packageRoot, "bin", "omo.js"), "daemon", "run", "--json"],
      {
        cwd: fixture.root,
        encoding: "utf8",
        env,
        maxBuffer: 8 << 20,
        // A circuit breaker for the pre-fix hang, far beyond a healthy run; the run itself never waits on it.
        timeout: 20_000,
      },
    )
    // then
    if (process.platform === "win32") {
      // win32 has no unix socket for a task host: `omo daemon` answers unsupported (exit 4) and still exits
      expect({ status: result.status, refusedForWin32: result.stderr.includes("win32") }).toEqual({
        status: 4,
        refusedForWin32: true,
      })
      return
    }
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 0,
      signal: null,
      stderr: "",
    })
    expect(result.stdout).toBe(`${JSON.stringify({ action: "start", pid: 4242, detail: "x".repeat(1 << 18) })}\n`)
  }, 30_000)
})
