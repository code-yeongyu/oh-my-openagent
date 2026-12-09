import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { engineHostEnsure } from "./host-ensure"

// The name is a cross-package contract: omo-native's compiled entry exports it, this ensure reads it.
const INSTALLED_LAUNCHER_ENV = "OMO_INSTALLED_LAUNCHER"

// omo#15673: a session started before `omo update` keeps running its own binary-runtime. When it ensures the shared
// operator host, the host must come from the installed launcher (which hands off to the installed runtime), never from
// the session's older runtime directory.

const FAKE_CLI = join(import.meta.dir, "testing", "fake-engine-cli.ts")
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function fakeExecutable(path: string, role: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\nFAKE_ENGINE_CLI_ROLE=${role} exec "${process.execPath}" "${FAKE_CLI}" "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

async function control(root: string) {
  const path = join(root, "control.sock")
  const calls: { readonly argv: string[]; readonly env: Record<string, string | undefined> }[] = []
  const server: Server = createServer((socket) => {
    socket.once("data", (chunk) => {
      calls.push(JSON.parse(chunk.toString("utf8").trim()))
      socket.end(`${JSON.stringify({ line: { action: "start", reused: false }, exit: 0 })}\n`)
    })
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { path, calls }
}

test.skipIf(process.platform === "win32")(
  "#given a session on an older binary-runtime and a newer installed launcher #when it ensures the operator host #then the installed launcher runs the ensure",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "omo-installed-launcher-"))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const staleRuntime = fakeExecutable(join(home, ".omo", "binary-runtime", "5.1.84", "omo"), "stale-runtime")
    const installed = fakeExecutable(join(home, ".local", "bin", "omo"), "installed-launcher")
    mkdirSync(join(home, ".omo", "binary-runtime", "5.1.86"), { recursive: true })
    const cli = await control(home)
    const warnings: string[] = []
    const ensure = engineHostEnsure({
      env: {
        PATH: process.env.PATH,
        FAKE_ENGINE_CLI_CONTROL: cli.path,
        SENPI_BIN: staleRuntime,
        OMO_PACKAGE_DIR: dirname(staleRuntime),
        [INSTALLED_LAUNCHER_ENV]: installed,
      },
      socket: join(home, ".omo", "agent", "rpc", "rpc.sock"),
      agentDir: join(home, ".omo", "agent"),
      launchSpecPath: "/plugin/daemon-launch-spec.json",
      warn: (line) => warnings.push(line),
    })
    await ensure()
    expect(warnings).toEqual([])
    expect(cli.calls).toHaveLength(1)
    expect(cli.calls[0]?.env.FAKE_ENGINE_CLI_ROLE).toBe("installed-launcher")
    expect(cli.calls[0]?.argv.slice(0, 2)).toEqual(["host", "ensure"])
  },
)

test.skipIf(process.platform === "win32")(
  "#given an installed launcher path that no longer exists #when the operator host is ensured #then the running engine ensures it",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "omo-installed-launcher-"))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const runtime = fakeExecutable(join(home, ".omo", "binary-runtime", "5.1.86", "omo"), "running-runtime")
    const cli = await control(home)
    const ensure = engineHostEnsure({
      env: {
        PATH: process.env.PATH,
        FAKE_ENGINE_CLI_CONTROL: cli.path,
        SENPI_BIN: runtime,
        [INSTALLED_LAUNCHER_ENV]: join(home, ".local", "bin", "omo"),
      },
      socket: join(home, "rpc.sock"),
      agentDir: join(home, "agent"),
      launchSpecPath: "/plugin/daemon-launch-spec.json",
      warn: () => {},
    })
    await ensure()
    expect(cli.calls.map((call) => call.env.FAKE_ENGINE_CLI_ROLE)).toEqual(["running-runtime"])
  },
)
