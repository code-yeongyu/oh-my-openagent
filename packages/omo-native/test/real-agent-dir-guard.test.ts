import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  canonicalAgentDir,
  RealAgentDirInTestError,
  TEST_AGENT_DIR_GUARD_ENV,
  TEST_USE_REAL_AGENT_DIR_ENV,
} from "../bin/lib/agent-dir.js"
import { teardownRoots } from "./teardown.test-support"

// #16911: a temp dir plays the account whose real agent dir a test run must never resolve.

const SOURCE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
// Imported as a real key: the product refuses fixed fixture markers (#16885), so each run draws its own.
const SENTINEL = `sk-${crypto.randomUUID()}`
const roots: string[] = []

afterEach(() => teardownRoots(roots))

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function fakeAccount() {
  const root = mkdtempSync(join(tmpdir(), "omo-guard-"))
  roots.push(root)
  const accountHome = join(root, "account")
  const realAgentDir = join(accountHome, ".omo", "agent")
  const realAuth = join(realAgentDir, "auth.json")
  write(realAuth, '{"google":{"type":"api_key","key":"REAL-ACCOUNT-KEY"}}\n')
  chmodSync(realAuth, 0o600)
  const app = join(root, "app")
  cpSync(join(SOURCE_ROOT, "bin"), join(app, "bin"), { recursive: true })
  write(join(app, "package.json"), JSON.stringify({ name: "omo-ai", version: "test", type: "module" }))
  const scratchHome = join(root, "scratch-home")
  mkdirSync(scratchHome, { recursive: true })
  const xdg = join(root, "xdg")
  write(join(xdg, "opencode", "auth.json"), JSON.stringify({ google: { type: "api", key: SENTINEL } }))
  const guardRoots = JSON.stringify([join(accountHome, ".omo"), join(accountHome, ".senpi"), join(accountHome, ".pi")])
  return {
    root,
    accountHome,
    guardRoots,
    realAgentDir,
    realAuth,
    launcher: join(app, "bin", "omo.js"),
    scratchHome,
    xdg,
  }
}

describe("real agent dir guard in test runs (#16911)", () => {
  test("#given the test preload #then the real account's agent dir is refused and the hermetic one is allowed", () => {
    expect(process.env[TEST_USE_REAL_AGENT_DIR_ENV]).toBeUndefined()
    const roots = JSON.parse(process.env[TEST_AGENT_DIR_GUARD_ENV] ?? "[]") as string[]
    expect(roots.length).toBeGreaterThan(0)
    const realAgentDir = join(roots[0], "agent")
    expect(() => canonicalAgentDir({ ...process.env, OMO_CODING_AGENT_DIR: realAgentDir })).toThrow(
      RealAgentDirInTestError,
    )
    expect(canonicalAgentDir()).toBe(join(process.env.HOME ?? "", ".omo", "agent"))
  })

  test("#given an override or the default naming the account's real agent dir #when resolved #then it is refused", () => {
    const account = fakeAccount()
    const guard = { [TEST_AGENT_DIR_GUARD_ENV]: account.guardRoots }

    for (const name of ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
      expect(() => canonicalAgentDir({ ...guard, [name]: account.realAgentDir })).toThrow(RealAgentDirInTestError)
    }
    expect(() =>
      canonicalAgentDir({ ...guard, OMO_CODING_AGENT_DIR: join(account.accountHome, ".senpi", "agent") }),
    ).toThrow(RealAgentDirInTestError)
    expect(() => canonicalAgentDir(guard, account.accountHome)).toThrow(RealAgentDirInTestError)
  })

  test("#given a scratch dir or the explicit opt-in #when resolved #then it is allowed", () => {
    const account = fakeAccount()
    const guard = { [TEST_AGENT_DIR_GUARD_ENV]: account.guardRoots }
    const scratch = join(account.scratchHome, ".omo", "agent")

    expect(canonicalAgentDir({ ...guard, OMO_CODING_AGENT_DIR: scratch })).toBe(scratch)
    expect(canonicalAgentDir(guard, account.scratchHome)).toBe(scratch)
    expect(
      canonicalAgentDir({ ...guard, [TEST_USE_REAL_AGENT_DIR_ENV]: "1", OMO_CODING_AGENT_DIR: account.realAgentDir }),
    ).toBe(account.realAgentDir)
  })

  test("#given a launched omo setup whose overrides name the real agent dir #when it imports #then it refuses before writing", () => {
    const account = fakeAccount()
    const before = readFileSync(account.realAuth)
    const modeBefore = statSync(account.realAuth).mode
    const filesBefore = readdirSync(account.realAgentDir)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: account.scratchHome,
      USERPROFILE: account.scratchHome,
      XDG_DATA_HOME: account.xdg,
      OMO_CODING_AGENT_DIR: account.realAgentDir,
      SENPI_CODING_AGENT_DIR: account.realAgentDir,
      [TEST_AGENT_DIR_GUARD_ENV]: account.guardRoots,
    }

    const refused = spawnSync(process.execPath, [account.launcher, "setup", "--yes"], { encoding: "utf8", env })

    if (refused.error) throw refused.error
    expect(refused.status).not.toBe(0)
    expect(`${refused.stdout}${refused.stderr}`).toContain("Refusing to use the real agent directory")
    expect(readFileSync(account.realAuth)).toEqual(before)
    expect(statSync(account.realAuth).mode).toBe(modeBefore)
    expect(readdirSync(account.realAgentDir)).toEqual(filesBefore)

    const scratchAgentDir = join(account.root, "scratch-agent")
    const allowed = spawnSync(process.execPath, [account.launcher, "setup", "--yes"], {
      encoding: "utf8",
      env: { ...env, OMO_CODING_AGENT_DIR: scratchAgentDir, SENPI_CODING_AGENT_DIR: scratchAgentDir },
    })

    if (allowed.error) throw allowed.error
    expect(allowed.status).toBe(0)
    expect(JSON.parse(readFileSync(join(scratchAgentDir, "auth.json"), "utf8"))).toEqual({
      google: { type: "api_key", key: SENTINEL },
    })
    expect(existsSync(join(account.realAgentDir, "auth.json"))).toBe(true)
    expect(readFileSync(account.realAuth)).toEqual(before)
  })
})
