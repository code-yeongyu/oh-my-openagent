// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { runCli, runDaemonServeCli, type CliDeps, type DaemonServeOptions, type DaemonServeResult } from "../src/cli/main.ts"
import { loadRegistry, upsertDevice } from "../src/daemon/registry.ts"
import { enqueueDelivery } from "../src/daemon/queue.ts"
import { daemonSocketPath } from "../src/features/device-bootstrap.ts"
import { deviceKeysPath } from "../src/features/sync-e2ee.ts"
import type { WakeDeviceOptions, WakeRunner } from "../src/daemon/wake.ts"

const TTY_REFUSAL = "TTY required; phrase ceremonies never run in tools"
const CLI_SECRET_REFUSAL = "secret refused in CLI args; use interactive prompt"
const ENROLLED_AT = "2026-01-01T00:00:00.000Z"
const PIN_RE = /^[0-9a-f]{16}$/

interface StoredKeys {
  deviceID: string
  signing: string
  sealing: string
  signingPrivatePkcs8: string
  sealingPrivatePkcs8: string
}

function pinFromPubkey(pubkey: { signing: string; sealing: string }): string {
  const bytes = Buffer.concat([Buffer.from(pubkey.signing, "base64url"), Buffer.from(pubkey.sealing, "base64url")])
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

describe("daemon CLI verbs", () => {
  let agentDir = ""

  function deps(overrides: Partial<CliDeps> = {}): CliDeps {
    return { daemonAgentDir: agentDir, ...overrides }
  }

  function readKeys(): StoredKeys {
    return JSON.parse(readFileSync(deviceKeysPath(agentDir), "utf8")) as StoredKeys
  }

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-cli-daemon-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given a sync fake daemonServe #when daemon serve --port 0 --status runs via runCli #then baseUrl and socket lines print and the fake receives agentDir/port/status", () => {
    // given
    const calls: DaemonServeOptions[] = []
    const fakeServe: CliDeps["daemonServe"] = (opts) => {
      calls.push(opts)
      return { baseUrl: "http://127.0.0.1:43123", port: 43123, socketPath: join(agentDir, "relay.sock") }
    }

    // when
    const result = runCli(["daemon", "serve", "--port", "0", "--status"], deps({ daemonServe: fakeServe }))

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ agentDir, port: 0, status: true }])
    const out = result.lines.join("\n")
    expect(out).toContain("daemon serve: listening")
    expect(out).toContain("daemon baseUrl: http://127.0.0.1:43123")
    expect(out).toContain("daemon port: 43123")
    expect(out).toContain(`daemon socket: ${daemonSocketPath(agentDir)}`)
    expect(out).toContain("daemon serve status: requested")
  })

  test("#given an async fake daemonServe #when runDaemonServeCli runs #then it awaits the fake and formats baseUrl/socket lines with a close handle", async () => {
    // given
    const calls: DaemonServeOptions[] = []
    let closed = false
    const fakeServe: CliDeps["daemonServe"] = async (opts) => {
      calls.push(opts)
      return {
        baseUrl: "http://127.0.0.1:43124",
        port: 43124,
        socketPath: join(agentDir, "relay.sock"),
        close: () => {
          closed = true
        },
      }
    }

    // when
    const outcome = await runDaemonServeCli(deps({ daemonServe: fakeServe }), ["--port=43124"])

    // then
    expect(outcome.code).toBe(0)
    expect(calls).toEqual([expect.objectContaining({ agentDir, port: 43124 })])
    const out = outcome.lines.join("\n")
    expect(out).toContain("daemon baseUrl: http://127.0.0.1:43124")
    expect(out).toContain(`daemon socket: ${daemonSocketPath(agentDir)}`)
    await outcome.close?.()
    expect(closed).toBe(true)
  })

  test("#given an async fake daemonServe #when sync runCli serve runs #then the hook is invoked and starting lines print without awaiting", async () => {
    // given
    const calls: DaemonServeOptions[] = []
    const fakeServe: CliDeps["daemonServe"] = async (opts) => {
      calls.push(opts)
      return { baseUrl: "http://127.0.0.1:43125", port: 43125 } satisfies DaemonServeResult
    }

    // when
    const result = runCli(["daemon", "serve"], deps({ daemonServe: fakeServe }))

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([expect.objectContaining({ agentDir })])
    expect(result.lines.join("\n")).toContain("daemon serve: starting")
    expect(result.lines.join("\n")).toContain(`daemon socket: ${daemonSocketPath(agentDir)}`)
  })

  test("#given an out-of-range port #when daemon serve runs #then it refuses and the fake is never called", () => {
    // given
    let called = false
    const fakeServe: CliDeps["daemonServe"] = () => {
      called = true
      return { baseUrl: "http://127.0.0.1:1", port: 1 }
    }

    // when
    const result = runCli(["daemon", "serve", "--port", "99999"], deps({ daemonServe: fakeServe }))

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("daemon serve: refused")
    expect(result.lines.join("\n")).toContain("port must be an integer in 0..65535")
    expect(called).toBe(false)
  })

  test("#given an empty registry and no TTY #when daemon devices runs #then no devices enrolled", () => {
    // given / when
    const result = runCli(["daemon", "devices"], deps())

    // then
    expect(result.code).toBe(0)
    expect(result.lines).toEqual(["no devices enrolled"])
  })

  test("#given enrolled devices and no TTY #when daemon devices runs #then one line per device with id/name/host/lastSeen", () => {
    // given
    upsertDevice(agentDir, {
      deviceID: "device-alpha-1234",
      enrolledAt: ENROLLED_AT,
      name: "Alpha",
      host: "alpha.local",
      lastSeenAt: "2026-01-02T00:00:00.000Z",
    })
    upsertDevice(agentDir, { deviceID: "device-beta-5678", enrolledAt: ENROLLED_AT })

    // when
    const result = runCli(["daemon", "devices"], deps())

    // then
    expect(result.code).toBe(0)
    expect(result.lines).toHaveLength(2)
    const out = result.lines.join("\n")
    expect(out).toContain("deviceID: device-alpha-1234")
    expect(out).toContain("name: Alpha")
    expect(out).toContain("host: alpha.local")
    expect(out).toContain("lastSeen: 2026-01-02T00:00:00.000Z")
    expect(out).toContain("deviceID: device-beta-5678")
    expect(out).toContain("name: -")
    expect(out).toContain("host: -")
    expect(out).toContain(`lastSeen: ${ENROLLED_AT}`)
  })

  test("#given no TTY #when daemon pair runs #then exact TTY refusal and nothing is created", () => {
    // given / when
    const result = runCli(["daemon", "pair", "--name", "Phone"], deps({ isTTY: false }))

    // then
    expect(result.code).toBe(1)
    expect(result.lines).toEqual([TTY_REFUSAL])
    expect(existsSync(deviceKeysPath(agentDir))).toBe(false)
    expect(loadRegistry(agentDir)).toEqual([])
  })

  test("#given a TTY #when daemon pair --name runs #then keys and registry are created with the pubkey fingerprint and no secret material in lines", () => {
    // given / when
    const result = runCli(["daemon", "pair", "--name", "Phone", "--host", "phone.local"], deps({ isTTY: true }))

    // then
    expect(result.code).toBe(0)
    expect(existsSync(deviceKeysPath(agentDir))).toBe(true)
    expect(statSync(deviceKeysPath(agentDir)).mode & 0o777).toBe(0o600)
    const keys = readKeys()
    const fingerprint = pinFromPubkey(keys)
    expect(fingerprint).toMatch(PIN_RE)
    expect(fingerprint).not.toBe(keys.signing)
    expect(fingerprint).not.toBe(keys.sealing)
    expect(fingerprint).not.toBe(keys.signingPrivatePkcs8)
    expect(fingerprint).not.toBe(keys.sealingPrivatePkcs8)
    const registry = loadRegistry(agentDir)
    expect(registry).toHaveLength(1)
    expect(registry[0]?.deviceID).toBe(keys.deviceID)
    expect(registry[0]?.name).toBe("Phone")
    expect(registry[0]?.host).toBe("phone.local")
    expect(registry[0]?.pubkey).toBe(fingerprint)
    expect(registry[0]?.lastSeenAt).toBeDefined()
    const out = result.lines.join("\n")
    expect(out).toContain("daemon pair: paired")
    expect(out).toContain(`deviceID: ${keys.deviceID}`)
    expect(out).toContain(fingerprint)
    expect(out).toContain("enrollment pin")
    expect(out).not.toContain(keys.signing)
    expect(out).not.toContain(keys.sealing)
    expect(out).not.toContain(keys.signingPrivatePkcs8)
    expect(out).not.toContain(keys.sealingPrivatePkcs8)
    expect(out).not.toContain("signingPrivatePkcs8")
    expect(out).not.toContain("sealingPrivatePkcs8")
  })

  test("#given secret-like argv flags on a TTY #when daemon pair runs #then secret refusal without echoing the value and nothing is created", () => {
    // given
    const secretValue = "argv-secret-value-9f3"

    // when / then
    for (const argv of [
      ["daemon", "pair", "--phrase", secretValue],
      ["daemon", "pair", `--token=${secretValue}`],
    ]) {
      const result = runCli(argv, deps({ isTTY: true }))
      expect(result.code).toBe(1)
      expect(result.lines).toEqual([CLI_SECRET_REFUSAL])
      expect(result.lines.join("\n")).not.toContain(secretValue)
    }
    expect(existsSync(deviceKeysPath(agentDir))).toBe(false)
    expect(loadRegistry(agentDir)).toEqual([])
  })

  test("#given no TTY #when daemon wake runs #then exact TTY refusal and wakeFn is never called", () => {
    // given
    upsertDevice(agentDir, { deviceID: "device-alpha-1234", enrolledAt: ENROLLED_AT, host: "alpha.local" })
    let called = false
    const wakeFn = () => {
      called = true
      return { ok: true, detail: "should not run" }
    }

    // when
    const result = runCli(["daemon", "wake", "device-alpha-1234"], deps({ isTTY: false, wakeFn }))

    // then
    expect(result.code).toBe(1)
    expect(result.lines).toEqual([TTY_REFUSAL])
    expect(called).toBe(false)
  })

  test("#given a TTY and an enrolled device with a host #when daemon wake by deviceID runs with a fake wakeFn #then systemd wake options for the session-host unit print the result", () => {
    // given
    upsertDevice(agentDir, { deviceID: "device-alpha-1234", enrolledAt: ENROLLED_AT, host: "alpha.local" })
    const calls: WakeDeviceOptions[] = []
    const wakeFn = (opts: WakeDeviceOptions) => {
      calls.push(opts)
      return { ok: true, detail: "systemd: systemctl --user start omo-port-session-host.service exited 0" }
    }

    // when
    const result = runCli(["daemon", "wake", "device-alpha-1234"], deps({ isTTY: true, wakeFn }))

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ via: "ssh", unit: "omo-port-session-host.service", host: "alpha.local" }])
    const out = result.lines.join("\n")
    expect(out).toContain("daemon wake: woken")
    expect(out).toContain("deviceID: device-alpha-1234")
    expect(out).toContain("daemon wake detail: systemd: systemctl --user start omo-port-session-host.service exited 0")
  })

  test("#given a TTY and a hostless enrolled device #when daemon wake runs with a fake runner #then systemctl argv uses the session-host unit", () => {
    // given
    upsertDevice(agentDir, { deviceID: "device-beta-5678", enrolledAt: ENROLLED_AT })
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: WakeRunner = (command, args) => {
      calls.push({ command, args })
      return { status: 0, stdout: "", stderr: "" }
    }

    // when
    const result = runCli(["daemon", "wake", "device-beta-5678"], deps({ isTTY: true, daemonWakeRunner: runner }))

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", "omo-port-session-host.service"] }])
    const out = result.lines.join("\n")
    expect(out).toContain("deviceID: device-beta-5678")
    expect(out).toContain("daemon wake unit: omo-port-session-host.service")
  })

  test("#given a TTY and an unenrolled host target #when daemon wake runs with a fake wakeFn #then the target is treated as an ssh host", () => {
    // given
    const calls: WakeDeviceOptions[] = []
    const wakeFn = (opts: WakeDeviceOptions) => {
      calls.push(opts)
      return { ok: true, detail: "ssh: systemctl exited 0" }
    }

    // when
    const result = runCli(["daemon", "wake", "wake-me.local"], deps({ isTTY: true, wakeFn }))

    // then
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ via: "ssh", unit: "omo-port-session-host.service", host: "wake-me.local" }])
    expect(result.lines.join("\n")).not.toContain("deviceID:")
  })

  test("#given no socket, devices, or queue and no TTY #when daemon status runs #then absent probe with zero counts", () => {
    // given / when
    const result = runCli(["daemon", "status"], deps())

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("daemonPresent: false")
    expect(out).toContain(`daemon socket: ${daemonSocketPath(agentDir)}`)
    expect(out).toContain("daemon devices: 0")
    expect(out).toContain("daemon queue pending: 0")
  })

  test("#given a socket file, one device, and one queued delivery and no TTY #when daemon status runs #then present probe with live counts", () => {
    // given
    writeFileSync(daemonSocketPath(agentDir), "", "utf8")
    upsertDevice(agentDir, { deviceID: "device-alpha-1234", enrolledAt: ENROLLED_AT })
    enqueueDelivery(agentDir, { toDevice: "device-alpha-1234", kind: "session.command" })

    // when
    const result = runCli(["daemon", "status"], deps())

    // then
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("daemonPresent: true")
    expect(out).toContain("daemon devices: 1")
    expect(out).toContain("daemon queue pending: 1")
  })

  test("#given an unknown daemon subcommand #when runCli runs #then usage refusal naming the daemon verbs", () => {
    // given / when
    const result = runCli(["daemon", "bogus"], deps({ isTTY: true }))

    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("unknown daemon subcommand: bogus")
    expect(result.lines.join("\n")).toContain("daemon serve|devices|pair|wake|status")
    expect(runCli(["--help"], deps()).lines.join("\n")).toContain("daemon serve|devices|pair|wake|status")
  })
})

describe("daemon serve dataDir resolution", () => {
  let serveAgentDir = ""
  let sandboxHome = ""

  beforeEach(() => {
    serveAgentDir = mkdtempSync(join(tmpdir(), "omo-port-cli-daemon-serve-"))
    sandboxHome = mkdtempSync(join(tmpdir(), "omo-port-cli-daemon-home-"))
  })

  afterEach(() => {
    rmSync(serveAgentDir, { recursive: true, force: true })
    rmSync(sandboxHome, { recursive: true, force: true })
  })

  test("#given the agent dir trio env #when the real daemon serve runs #then the timers lock lands under agentDir/opencode-port", async () => {
    // given
    const env = { HOME: sandboxHome, OMO_CODING_AGENT_DIR: serveAgentDir }

    // when
    const outcome = await runDaemonServeCli({ daemonAgentDir: serveAgentDir, env, homeDir: sandboxHome }, ["--port", "0"])
    try {
      // then
      expect(outcome.code).toBe(0)
      expect(outcome.lines.join("\n")).toContain("dori timers: running")
      expect(existsSync(join(serveAgentDir, "opencode-port", "dori", "loop.lock"))).toBe(true)
    } finally {
      await outcome.close?.()
    }
  })

  test("#given no trio env but an XDG data home #when the real daemon serve runs #then the timers lock lands under the XDG omo-port dir", async () => {
    // given
    const xdgDataHome = join(sandboxHome, "xdg-data")
    const env = { HOME: sandboxHome, XDG_DATA_HOME: xdgDataHome }

    // when
    const outcome = await runDaemonServeCli({ daemonAgentDir: serveAgentDir, env, homeDir: sandboxHome }, ["--port", "0"])
    try {
      // then
      expect(outcome.code).toBe(0)
      expect(existsSync(join(xdgDataHome, "opencode", "omo-port", "dori", "loop.lock"))).toBe(true)
      expect(existsSync(join(serveAgentDir, "opencode-port", "dori", "loop.lock"))).toBe(false)
    } finally {
      await outcome.close?.()
    }
  })

  test("#given a seeded legacy tree and an XDG data home #when the real daemon serve runs #then migration copies it to the new dataDir and the timers lock lands under the new root", async () => {
    // given
    const xdgDataHome = join(sandboxHome, "xdg-data")
    const legacyLedger = join(serveAgentDir, "opencode-port", "term", "ledger.json")
    mkdirSync(dirname(legacyLedger), { recursive: true })
    writeFileSync(legacyLedger, '{"terminals":[]}\n')
    const env = { HOME: sandboxHome, XDG_DATA_HOME: xdgDataHome }

    // when
    const outcome = await runDaemonServeCli({ daemonAgentDir: serveAgentDir, env, homeDir: sandboxHome }, ["--port", "0"])
    try {
      // then
      const newDataDir = join(xdgDataHome, "opencode", "omo-port")
      expect(outcome.code).toBe(0)
      expect(existsSync(join(newDataDir, ".migrated-from-omo-v1"))).toBe(true)
      expect(readFileSync(join(newDataDir, "term", "ledger.json"), "utf8")).toBe('{"terminals":[]}\n')
      expect(existsSync(join(newDataDir, "dori", "loop.lock"))).toBe(true)
      expect(existsSync(join(serveAgentDir, "opencode-port", "dori", "loop.lock"))).toBe(false)
    } finally {
      await outcome.close?.()
    }
  })

  test("#given an explicit daemonDataDir #when the real daemon serve runs #then it wins over the XDG derivation", async () => {
    // given
    const customDataDir = join(sandboxHome, "custom-data")
    const env = { HOME: sandboxHome, XDG_DATA_HOME: join(sandboxHome, "xdg-data") }

    // when
    const outcome = await runDaemonServeCli(
      { daemonAgentDir: serveAgentDir, daemonDataDir: customDataDir, env, homeDir: sandboxHome },
      ["--port", "0"],
    )
    try {
      // then
      expect(outcome.code).toBe(0)
      expect(existsSync(join(customDataDir, "dori", "loop.lock"))).toBe(true)
    } finally {
      await outcome.close?.()
    }
  })

  test("#given an explicit homeDir and a conflicting env #when daemon status runs #then the agent dir derives from homeDir", () => {
    // given / when
    const result = runCli(["daemon", "status"], {
      homeDir: sandboxHome,
      env: { HOME: "/nonexistent-home", OMO_CODING_AGENT_DIR: "/nonexistent-agent" },
    })

    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain(`daemon socket: ${daemonSocketPath(join(sandboxHome, ".omo", "agent"))}`)
  })
})
