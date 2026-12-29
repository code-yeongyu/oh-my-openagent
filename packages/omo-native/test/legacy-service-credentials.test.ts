import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { remainingTestTime } from "../../../test-support/test-deadline"
import { removeLegacyServiceCredentials } from "../bin/lib/legacy-service-credentials.js"

const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) removeTreeSync(home)
})

function homeWith(content?: string): { home: string; path: string } {
  const home = mkdtempSync(join(tmpdir(), "omo-legacy-creds-"))
  homes.push(home)
  mkdirSync(join(home, ".omo"), { recursive: true })
  const path = join(home, ".omo", "credentials.json")
  if (content !== undefined) writeFileSync(path, content, { mode: 0o644 })
  return { home, path }
}

const LEGACY = JSON.stringify({
  accessToken: "synthetic-access",
  accessTokenExpiresAt: "2026-10-10T00:00:00.000Z",
  device: { id: "synthetic-device", name: "synthetic" },
  offlineGrant: "synthetic-grant",
  refreshToken: "synthetic-refresh",
  sealingPrivateKey: "synthetic-sealing-private",
  signingPrivateKey: "synthetic-signing-private",
})

// The #10697 plaintext file holds a refresh token and both private keys: it must be gone after ANY first command
// after upgrading, including the hidden verbs a host or the desktop may call without ever doing a normal launch
// (#10658 delta review MEDIUM). Only side-effect-free invocations are spawned; login/logout would reach the real keychain.
const VERSION = /^omo \S+ \(engine: /
const FIRST_COMMANDS = [
  { args: ["sync", "--help"], output: /^usage: omo sync\b/i },
  { args: ["account", "--help"], output: /^usage: omo account\b/i },
  { args: ["--version"], output: VERSION },
  { args: ["-v"], output: VERSION },
]

function firstCommand(entry: string, args: string[], output: RegExp, extraCa?: string) {
  const { home, path } = homeWith(LEGACY)
  const run = spawnSync(process.execPath, [entry, ...args], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      OMO_RUNTIME: "bun",
      OMO_EXTRA_CA_CERTIFICATES: extraCa,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: Math.max(1, Math.floor(remainingTestTime())),
    killSignal: "SIGKILL",
  })
  expect({ error: run.error, signal: run.signal, status: run.status }, run.stderr?.slice(-1000)).toEqual({
    error: undefined,
    signal: null,
    status: 0,
  })
  expect(run.stdout).toMatch(output)
  expect(existsSync(path)).toBe(false)
  return run.stderr
}

describe("a first command after upgrading", () => {
  const native = join(import.meta.dir, "..")
  let dir: string

  // Run the real main in a new process per case, but resolve its module graph only once (#13374).
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "omo-first-command-"))
    const build = await Bun.build({
      entrypoints: [join(native, "compile-entry.ts")],
      outdir: dir,
      target: "bun",
      splitting: true,
      minify: { whitespace: true },
    })
    if (!build.success) throw new Error(build.logs.join("\n"))
    copyFileSync(join(native, "package.json"), join(dir, "package.json"))
  }, 60_000)
  afterAll(() => {
    if (dir) removeTreeSync(dir)
  })

  for (const { args, output } of FIRST_COMMANDS) {
    test(`#given the legacy file #when \`omo ${args.join(" ")}\` runs through bin/omo.js #then the file is removed`, () => {
      firstCommand(join(native, "bin", "omo.js"), args, output)
    })

    test(`#given the legacy file #when \`omo ${args.join(" ")}\` runs through the compiled entry's main #then the file is removed`, () => {
      firstCommand(join(dir, "compile-entry.js"), args, output)
    })
  }

  test("#given the legacy file and a refused extra-CA value #when the compiled entry's main answers --version #then the file is removed", () => {
    const stderr = firstCommand(
      join(dir, "compile-entry.js"),
      ["--version"],
      VERSION,
      "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
    )
    expect(stderr).toContain(
      "OMO_EXTRA_CA_CERTIFICATES contains a PRIVATE KEY block; every other command refuses to start",
    )
  })
})

describe("removeLegacyServiceCredentials", () => {
  test("#given the legacy credentials shape #when it runs #then the file is removed", () => {
    const { home, path } = homeWith(LEGACY)
    expect(removeLegacyServiceCredentials(home)).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  test("#given no file #when it runs #then it is a no-op", () => {
    const { home } = homeWith()
    expect(removeLegacyServiceCredentials(home)).toBe(false)
  })

  test("#given a file without both private keys #when it runs #then the file is kept", () => {
    const { home, path } = homeWith(JSON.stringify({ signingPrivateKey: "only-one", refreshToken: "x" }))
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  test("#given invalid JSON #when it runs #then the file is kept", () => {
    const { home, path } = homeWith("{not json")
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  test("#given a symlink to a legacy-shaped file #when it runs #then neither link nor target is removed", () => {
    const { home, path } = homeWith()
    const target = join(home, "elsewhere.json")
    writeFileSync(target, LEGACY)
    symlinkSync(target, path)
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(path)).toBe(true)
    expect(existsSync(target)).toBe(true)
  })

  test("#given a JSON array #when it runs #then the file is kept", () => {
    const { home, path } = homeWith(JSON.stringify(["signingPrivateKey", "sealingPrivateKey"]))
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  test("#given a directory at the credentials path #when it runs #then it is kept", () => {
    const { home, path } = homeWith()
    mkdirSync(path)
    writeFileSync(join(path, "inner.json"), LEGACY)
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(join(path, "inner.json"))).toBe(true)
  })

  test("#given a legacy-shaped file over 64 KiB #when it runs #then it is kept", () => {
    const padded = JSON.stringify({ ...JSON.parse(LEGACY), padding: "x".repeat(64 * 1024) })
    const { home, path } = homeWith(padded)
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  test("#given `.omo` is a file rather than a directory #when it runs #then it is a no-op", () => {
    const home = mkdtempSync(join(tmpdir(), "omo-legacy-creds-"))
    homes.push(home)
    writeFileSync(join(home, ".omo"), "not a directory")
    expect(removeLegacyServiceCredentials(home)).toBe(false)
    expect(existsSync(join(home, ".omo"))).toBe(true)
  })

  test.skipIf(process.platform === "win32")(
    "#given a FIFO at the credentials path #when it runs #then it is kept",
    () => {
      const { home, path } = homeWith()
      const made = spawnSync("mkfifo", [path])
      expect(made.status).toBe(0)
      expect(removeLegacyServiceCredentials(home)).toBe(false)
      expect(existsSync(path)).toBe(true)
    },
  )

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "#given a read-only `.omo` holding a legacy file #when unlink is refused #then it reports false and keeps the file",
    () => {
      const { home, path } = homeWith(LEGACY)
      const dir = join(home, ".omo")
      chmodSync(dir, 0o500)
      try {
        expect(removeLegacyServiceCredentials(home)).toBe(false)
        expect(existsSync(path)).toBe(true)
      } finally {
        chmodSync(dir, 0o700)
      }
    },
  )
})
