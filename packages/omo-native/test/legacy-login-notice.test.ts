import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { INTERNAL_SUPERVISOR_ROUTE_FLAG } from "@code-yeongyu/senpi/supervisor-route"
import { legacyLoginNotice } from "../bin/lib/legacy-service-credentials.js"

const native = join(import.meta.dir, "..")
const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function legacyHome() {
  const home = mkdtempSync(join(tmpdir(), "omo-legacy-login-"))
  homes.push(home)
  const path = join(home, ".omo", "credentials.json")
  mkdirSync(join(home, ".omo"))
  writeFileSync(
    path,
    JSON.stringify({ signingPrivateKey: "synthetic-signing", sealingPrivateKey: "synthetic-sealing" }),
  )
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMO_RUNTIME: "bun" }
  return { home, path, env }
}

// Stop at trust validation before any provisioning, local keychain access or engine startup.
test.skipIf(process.platform === "win32")(
  "#given an interactive compiled launch #when trust refuses startup #then the removal notice survives the early return",
  () => {
    const { home, path, env } = legacyHome()
    const result = spawnSync(
      "python3",
      [join(import.meta.dir, "tty-driver.py"), "", "", process.execPath, join(native, "compile-entry.ts")],
      { encoding: "utf8", cwd: home, env: { ...env, OMO_EXTRA_CA_CERTIFICATES: "invalid-relative-path" } },
    )
    expect(result.status).toBe(78)
    expect(result.stdout).toContain("not starting with a trust set")
    expect(existsSync(path)).toBe(false)
    expect(result.stdout).not.toContain("synthetic-")
    expect(result.stdout.match(/omo login/g) ?? []).toHaveLength(1)
  },
)

const tty = { stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true } }

test("the login notice is for a terminal session, not redirected input or output", () => {
  for (const stream of ["stdin", "stdout", "stderr"]) {
    expect(legacyLoginNotice([], { ...tty, [stream]: { isTTY: false } })).toBeUndefined()
  }
  expect(legacyLoginNotice([], tty)).toContain("omo login")
  expect(legacyLoginNotice(["--resume", "--", "--mode", "rpc", "-p"], tty)).toContain("omo login")
  expect(legacyLoginNotice(["--", INTERNAL_SUPERVISOR_ROUTE_FLAG], tty)).toContain("omo login")
})

test("the login notice never accompanies machine output, metadata or a command", () => {
  for (const args of [
    ["--mode", "rpc"],
    ["--mode=json"],
    ["--json"],
    ["--json=true"],
    [INTERNAL_SUPERVISOR_ROUTE_FLAG, "--socket", "fixture.sock"],
    ["--extension", "fixture", INTERNAL_SUPERVISOR_ROUTE_FLAG],
    ["-p"],
    ["--print"],
    ["--hand"],
    ["--headless"],
    ["--help"],
    ["-h"],
    ["-v"],
    ["--version"],
    ["--export", "file"],
    ["--print-prompt-sizes"],
    ["--list-models"],
    ["--list-tips"],
    ["__device-service-bootstrap"],
    ["__kill-guard"],
    ["host", "status"],
    ["app-server"],
    ["loro-smoke"],
    ["ulw-loop"],
    ["daemon", "run"],
    ["thread", "list"],
    ["trust", "ensure"],
    ["account"],
    ["login"],
    ["logout"],
    ["whoami"],
    ["sync"],
    ["doctor"],
    ["remote", "attach"],
    ["setup"],
    ["update"],
    ["telemetry"],
    ["models", "discover"],
  ])
    expect(legacyLoginNotice(args, tty), args.join(" ")).toBeUndefined()
})
