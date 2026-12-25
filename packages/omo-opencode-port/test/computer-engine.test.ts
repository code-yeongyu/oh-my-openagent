import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  LocalEngineLocator,
  NO_DOWNLOAD_URL_REASON,
  UNAVAILABLE_ENGINE_REASON,
  ensureEngine,
  type EngineVersionRunner,
} from "../src/features/computer-use.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeDummyBinary(path: string, content = "fake-engine\n"): string {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, content)
  chmodSync(path, 0o755)
  return path
}
function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}
function fakeFetchResponse(bytes: Uint8Array) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer,
  }
}
const runnerReturning = (version: string): EngineVersionRunner => () => version
const host = `${process.platform}-${process.arch}`

describe("LocalEngineLocator probe", () => {
  describe("#given a fake binary in a tmp destDir", () => {
    test("#when probe runs with an injected version runner #then it reports available with path and version 1.2.3", async () => {
      // given
      const destDir = makeTempDir("omo-engine-dest-")
      const binaryPath = writeDummyBinary(join(destDir, "omo-computer-engine"))
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir: makeTempDir("omo-engine-home-"),
        destDir,
        runner: runnerReturning("1.2.3"),
      })

      // when
      const probe = await locator.probe()

      // then
      expect(probe.available).toBe(true)
      expect(probe.path).toBe(binaryPath)
      expect(probe.version).toBe("1.2.3")
    })

    test("#when run runs against the located binary #then it delegates to the RPC engine and honestly reports an rpc error for a non-RPC binary", async () => {
      // given
      const destDir = makeTempDir("omo-engine-dest-")
      writeDummyBinary(join(destDir, "omo-computer-engine"))
      const locator = new LocalEngineLocator({ env: {}, destDir, runner: runnerReturning("1.2.3") })

      // when
      const result = await locator.run("screenshot")

      // then
      expect(result.ok).toBe(false)
      expect(result.error).not.toContain("RPC not wired")
      expect(result.error?.startsWith("engine rpc")).toBe(true)
    })

    test("#when run runs against a port-RPC binary #then it delegates hello+action and returns the action output", async () => {
      // given
      const destDir = makeTempDir("omo-engine-dest-")
      const script = [
        "#!/usr/bin/env node",
        "if (process.argv.includes('--version')) { console.log('1.2.3'); process.exit(0) }",
        "let buf = ''",
        "process.stdin.on('data', (chunk) => {",
        "  buf += chunk",
        "  let i",
        "  while ((i = buf.indexOf('\\n')) >= 0) {",
        "    const line = buf.slice(0, i); buf = buf.slice(i + 1)",
        "    if (!line.trim()) continue",
        "    const req = JSON.parse(line)",
        "    const result = req.method === 'hello' ? { ok: true, engine: 'fake-port' } : { ok: true, echoed: req.method, params: req.params }",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n')",
        "  }",
        "})",
        "",
      ].join("\n")
      writeDummyBinary(join(destDir, "omo-computer-engine"), script)
      const locator = new LocalEngineLocator({ env: {}, destDir, runner: runnerReturning("1.2.3") })

      // when
      const result = await locator.run("screenshot")

      // then
      expect(result.ok).toBe(true)
      expect((result.output as Record<string, unknown>)["echoed"]).toBe("action")
      expect((result.output as Record<string, unknown>)["params"]).toBe("screenshot")
    })
  })

  describe("#given binaries in several locations", () => {
    test("#when probe runs #then the OMO_PORT_COMPUTER_ENGINE env override wins", async () => {
      // given
      const envDir = makeTempDir("omo-engine-env-")
      const envBinary = writeDummyBinary(join(envDir, "omo-computer-engine"))
      const agentDir = makeTempDir("omo-engine-agent-")
      writeDummyBinary(join(agentDir, "computer-engine", host, "current", "omo-computer-engine"))
      const destDir = makeTempDir("omo-engine-dest-")
      writeDummyBinary(join(destDir, "omo-computer-engine"))
      const senpiFallback = writeDummyBinary(join(makeTempDir("omo-engine-senpi-"), "senpi-desktop-engine"))
      const locator = new LocalEngineLocator({
        env: { OMO_PORT_COMPUTER_ENGINE: envBinary, SENPI_DESKTOP_ENGINE: senpiFallback },
        agentDir,
        homeDir: makeTempDir("omo-engine-home-"),
        destDir,
        runner: runnerReturning("9.9.9"),
      })

      // when
      const probe = await locator.probe()

      // then
      expect(probe.available).toBe(true)
      expect(probe.path).toBe(envBinary)
      expect(probe.version).toBe("9.9.9")
    })

    test("#when only SENPI_DESKTOP_ENGINE is set #then it wins over the canonical agent dir", async () => {
      // given
      const senpiDir = makeTempDir("omo-engine-senpi-")
      const senpiBinary = writeDummyBinary(join(senpiDir, "senpi-desktop-engine"))
      const agentDir = makeTempDir("omo-engine-agent-")
      writeDummyBinary(join(agentDir, "computer-engine", host, "current", "omo-computer-engine"))
      const locator = new LocalEngineLocator({
        env: { SENPI_DESKTOP_ENGINE: senpiBinary },
        agentDir,
        homeDir: makeTempDir("omo-engine-home-"),
        runner: runnerReturning("8.8.8"),
      })

      // when
      const probe = await locator.probe()

      // then
      expect(probe.path).toBe(senpiBinary)
    })

    test("#when no env override exists #then the canonical agent dir current binary is found", async () => {
      // given
      const agentDir = makeTempDir("omo-engine-agent-")
      const binaryPath = writeDummyBinary(join(agentDir, "computer-engine", host, "current", "senpi-desktop-engine"))
      const locator = new LocalEngineLocator({
        env: {},
        agentDir,
        homeDir: makeTempDir("omo-engine-home-"),
        runner: runnerReturning("4.5.6"),
      })

      // when
      const probe = await locator.probe()

      // then
      expect(probe.available).toBe(true)
      expect(probe.path).toBe(binaryPath)
      expect(probe.version).toBe("4.5.6")
    })

    test("#when canonical locations are empty #then the homedir cache candidate is found", async () => {
      // given
      const homeDir = makeTempDir("omo-engine-home-")
      const binaryPath = writeDummyBinary(join(homeDir, ".cache", "omo-computer-engine", host, "current", "omo-computer-engine"))
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir,
        runner: runnerReturning("7.7.7"),
      })

      // when
      const probe = await locator.probe()

      // then
      expect(probe.available).toBe(true)
      expect(probe.path).toBe(binaryPath)
    })
  })

  describe("#given no engine binary anywhere", () => {
    test("#when probe and run run #then both report the exact D7 unavailable reason", async () => {
      // given
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir: makeTempDir("omo-engine-home-"),
        destDir: makeTempDir("omo-engine-dest-"),
        runner: runnerReturning("1.2.3"),
      })

      // when
      const probe = await locator.probe()
      const result = await locator.run("screenshot")

      // then
      expect(probe.available).toBe(false)
      expect(probe.reason).toBe(UNAVAILABLE_ENGINE_REASON)
      expect(probe.reason).toContain("D7")
      expect(result).toEqual({ ok: false, error: UNAVAILABLE_ENGINE_REASON })
    })
  })
})

describe("ensureEngine", () => {
  describe("#given an unavailable locator and no download URL", () => {
    test("#when ensureEngine runs #then it returns the D7 distribution-ownership reason without fetching", async () => {
      // given
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir: makeTempDir("omo-engine-home-"),
        destDir: makeTempDir("omo-engine-dest-"),
        runner: runnerReturning("1.2.3"),
      })
      let fetchCalls = 0
      const fetchImpl = (async () => {
        fetchCalls += 1
        return fakeFetchResponse(new TextEncoder().encode("unused"))
      }) as unknown as typeof fetch

      // when
      const result = await ensureEngine({ locator, fetchImpl, destDir: makeTempDir("omo-engine-install-") })

      // then
      expect(result.available).toBe(false)
      expect(result.reason).toBe(NO_DOWNLOAD_URL_REASON)
      expect(result.reason).toBe("no download URL configured (D7 distribution ownership: release pipeline)")
      expect(fetchCalls).toBe(0)
    })
  })

  describe("#given an already available locator", () => {
    test("#when ensureEngine runs #then it returns the probe without fetching", async () => {
      // given
      const destDir = makeTempDir("omo-engine-dest-")
      writeDummyBinary(join(destDir, "omo-computer-engine"))
      const locator = new LocalEngineLocator({ env: {}, destDir, runner: runnerReturning("5.5.5") })
      let fetchCalls = 0
      const fetchImpl = (async () => {
        fetchCalls += 1
        throw new Error("fetch must not run")
      }) as unknown as typeof fetch

      // when
      const result = await ensureEngine({ locator, fetchImpl, downloadUrl: "https://example.invalid/engine" })

      // then
      expect(result.available).toBe(true)
      expect(result.version).toBe("5.5.5")
      expect(fetchCalls).toBe(0)
    })
  })

  describe("#given a fake fetch with a matching sha256", () => {
    test("#when ensureEngine runs #then it installs an executable binary into destDir", async () => {
      // given
      const destDir = join(makeTempDir("omo-engine-install-"), "current")
      const bytes = new TextEncoder().encode("fake downloaded engine\n")
      const expectedSha256 = sha256Hex(bytes)
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir: makeTempDir("omo-engine-home-"),
        destDir,
        runner: runnerReturning("3.2.1"),
      })
      const seenUrls: string[] = []
      const fetchImpl = (async (input: string | URL | Request) => {
        seenUrls.push(String(input))
        return fakeFetchResponse(bytes)
      }) as unknown as typeof fetch

      // when
      const result = await ensureEngine({
        locator,
        fetchImpl,
        expectedSha256,
        destDir,
        downloadUrl: "https://example.invalid/omo-computer-engine",
      })

      // then
      const installedPath = join(destDir, "omo-computer-engine")
      expect(seenUrls).toEqual(["https://example.invalid/omo-computer-engine"])
      expect(result.available).toBe(true)
      expect(result.path).toBe(installedPath)
      expect(result.version).toBe("3.2.1")
      expect(existsSync(installedPath)).toBe(true)
      expect(readFileSync(installedPath, "utf8")).toBe("fake downloaded engine\n")
      expect(statSync(installedPath).mode & 0o111).not.toBe(0)
    })
  })

  describe("#given a fake fetch with a mismatching sha256", () => {
    test("#when ensureEngine runs #then it refuses and installs nothing", async () => {
      // given
      const destDir = join(makeTempDir("omo-engine-install-"), "current")
      const bytes = new TextEncoder().encode("tampered engine\n")
      const wrongSha256 = sha256Hex(new TextEncoder().encode("expected engine\n"))
      const locator = new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-engine-agent-"),
        homeDir: makeTempDir("omo-engine-home-"),
        destDir,
        runner: runnerReturning("3.2.1"),
      })
      const fetchImpl = (async () => fakeFetchResponse(bytes)) as unknown as typeof fetch

      // when
      const result = await ensureEngine({
        locator,
        fetchImpl,
        expectedSha256: wrongSha256,
        destDir,
        downloadUrl: "https://example.invalid/omo-computer-engine",
      })

      // then
      expect(result.available).toBe(false)
      expect(result.reason).toContain("sha256 mismatch")
      expect(existsSync(join(destDir, "omo-computer-engine"))).toBe(false)
      expect(existsSync(join(destDir, "senpi-desktop-engine"))).toBe(false)
    })
  })
})
