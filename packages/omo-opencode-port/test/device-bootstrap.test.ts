// given / when / then
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ACCOUNT_SERVICE_UNAVAILABLE_REASON,
  createDeviceBootstrapFeature,
  daemonEndpointPath,
  daemonSocketPath,
  DAEMON_REPROBE_DELAYS_MS,
  DEVICE_BOOTSTRAP_TTY_REFUSAL,
  probeDaemonPresence,
  type DeviceBootstrapFeatureDeps,
  type ExistsFn,
  type SleepFn,
} from "../src/features/device-bootstrap.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { MicroFeature, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

interface ToolDef {
  execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown>
}

function toolFrom(registration: Registration, name: string): ToolDef {
  const raw: unknown = registration.tools?.[name]
  if (typeof raw !== "object" || raw === null) throw new Error(`missing tool ${name}`)
  const execute = (raw as Record<string, unknown>)["execute"]
  if (typeof execute !== "function") throw new Error(`tool ${name} has no execute`)
  return { execute: execute as ToolDef["execute"] }
}

async function initFeature(
  feature: MicroFeature,
  opts: { services?: Map<string, unknown>; agentDir?: string } = {},
): Promise<{ registration: Registration; services: Map<string, unknown> }> {
  const services = opts.services ?? new Map<string, unknown>()
  const composed = createFeatureContext({
    client: createFakeHost(),
    directory: "/tmp",
    worktree: "/tmp",
    services,
    ...(opts.agentDir ? { env: { HOME: tmpdir(), OMO_CODING_AGENT_DIR: opts.agentDir } } : {}),
  })
  const registration = await feature.init(composed.forFeature(feature))
  return { registration, services }
}

function sleepRecorder(): { sleepFn: SleepFn; delays: number[] } {
  const delays: number[] = []
  const sleepFn: SleepFn = (ms) => {
    delays.push(ms)
  }
  return { sleepFn, delays }
}

function existsRecorder(fn: ExistsFn): { existsFn: ExistsFn; calls: string[] } {
  const calls: string[] = []
  const existsFn: ExistsFn = async (path) => {
    calls.push(path)
    return fn(path)
  }
  return {
    existsFn,
    calls,
  }
}

describe("device-bootstrap microlith", () => {
  test("#given the factory #when inspected #then name, requires, provides, and tool claims are exact", () => {
    // given
    const feature = createDeviceBootstrapFeature()
    // when / then
    expect(feature.name).toBe("device-bootstrap")
    expect(feature.requires).toEqual(["device-relay-protocol", "account"])
    expect(feature.provides).toEqual(["device-bootstrap"])
    expect(feature.claims?.tools).toEqual(["device_bootstrap_status", "device_bootstrap"])
    expect(DAEMON_REPROBE_DELAYS_MS).toEqual([500, 1000, 2000])
  })

  test("#given an agent dir #when paths are derived #then socket and endpoint file names are exact", () => {
    // given
    const agentDir = join(tmpdir(), "omo-port-device-bootstrap-paths")
    // when / then
    expect(daemonSocketPath(agentDir)).toBe(join(agentDir, "relay.sock"))
    expect(daemonEndpointPath(agentDir)).toBe(join(agentDir, "endpoint.json"))
  })

  test("#given no endpoint files #when probeDaemonPresence #then absent only after 500/1000/2000 re-probes", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      const exists = existsRecorder(() => false)
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, { existsFn: exists.existsFn, sleepFn: sleep.sleepFn })
      // then
      expect(out).toEqual({ daemonPresent: false, proof: "absent" })
      expect(sleep.delays).toEqual([500, 1000, 2000])
      const socket = daemonSocketPath(agentDir)
      const endpoint = daemonEndpointPath(agentDir)
      expect(exists.calls).toEqual([socket, endpoint, socket, endpoint, socket, endpoint, socket, endpoint])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given a socket file #when probeDaemonPresence #then present at once with no re-probe sleeps", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      const exists = existsRecorder((path) => path === daemonSocketPath(agentDir))
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, { existsFn: exists.existsFn, sleepFn: sleep.sleepFn })
      // then
      expect(out).toEqual({ daemonPresent: true, proof: "present" })
      expect(exists.calls).toEqual([daemonSocketPath(agentDir)])
      expect(sleep.delays).toEqual([])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given only an endpoint file #when probeDaemonPresence #then present via the endpoint check", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      const exists = existsRecorder((path) => path === daemonEndpointPath(agentDir))
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, { existsFn: exists.existsFn, sleepFn: sleep.sleepFn })
      // then
      expect(out).toEqual({ daemonPresent: true, proof: "present" })
      expect(exists.calls).toEqual([daemonSocketPath(agentDir), daemonEndpointPath(agentDir)])
      expect(sleep.delays).toEqual([])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given the daemon appears during re-probes #when probeDaemonPresence #then present after the first delay", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      let calls = 0
      const exists = existsRecorder(() => {
        calls += 1
        return calls > 2
      })
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, { existsFn: exists.existsFn, sleepFn: sleep.sleepFn })
      // then
      expect(out).toEqual({ daemonPresent: true, proof: "present" })
      expect(sleep.delays).toEqual([500])
      expect(calls).toBe(3)
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given a throwing probe #when probeDaemonPresence #then proof unknown, never a false absent", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, {
        existsFn: () => {
          throw new Error("probe exploded")
        },
        sleepFn: sleep.sleepFn,
      })
      // then
      expect(out).toEqual({ daemonPresent: false, proof: "unknown" })
      expect(sleep.delays).toEqual([])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given a real relay.sock in a tmp agent dir #when probeDaemonPresence with default exists #then present", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      writeFileSync(join(agentDir, "relay.sock"), "", "utf8")
      const sleep = sleepRecorder()
      // when
      const out = await probeDaemonPresence(agentDir, { sleepFn: sleep.sleepFn })
      // then
      expect(out).toEqual({ daemonPresent: true, proof: "present" })
      expect(sleep.delays).toEqual([])
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given an empty tmp agent dir #when device_bootstrap_status and no account service #then signed-in false with honest unavailable reason", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      const exists = existsRecorder(() => false)
      const sleep = sleepRecorder()
      const deps: DeviceBootstrapFeatureDeps = { existsFn: exists.existsFn, sleepFn: sleep.sleepFn }
      const { registration } = await initFeature(createDeviceBootstrapFeature(deps), { agentDir })
      // when
      const out = await toolFrom(registration, "device_bootstrap_status").execute({}, { sessionID: "s1" })
      // then
      expect(ACCOUNT_SERVICE_UNAVAILABLE_REASON).toBe("account service unavailable")
      expect(out).toEqual({
        accountSignedIn: false,
        daemonPresent: false,
        proof: "absent",
        reason: "account service unavailable",
      })
      expect(sleep.delays).toEqual([500, 1000, 2000])
      expect(exists.calls.length).toBeGreaterThan(0)
      expect(exists.calls.every((path) => path.startsWith(agentDir))).toBe(true)
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given an account port registered in services after init #when device_bootstrap_status #then signed-in and daemon present at runtime", async () => {
    // given
    const fakeAgentDir = join(tmpdir(), "omo-port-device-bootstrap-runtime")
    const exists = existsRecorder((path) => path === daemonSocketPath(fakeAgentDir))
    const sleep = sleepRecorder()
    const { registration, services } = await initFeature(
      createDeviceBootstrapFeature({ agentDir: fakeAgentDir, existsFn: exists.existsFn, sleepFn: sleep.sleepFn }),
    )
    services.set("account.port", {
      async status() {
        return { signedIn: true, provider: "omo", deviceID: "device-acct-1" }
      },
    })
    // when
    const out = await toolFrom(registration, "device_bootstrap_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({
      accountSignedIn: true,
      daemonPresent: true,
      deviceID: "device-acct-1",
      proof: "present",
    })
    expect(sleep.delays).toEqual([])
  })

  test("#given sync state with a deviceID and an endpoint-only daemon #when device_bootstrap_status #then deviceID and presence surface", async () => {
    // given
    const agentDir = mkdtempSync(join(tmpdir(), "omo-port-device-bootstrap-"))
    try {
      writeFileSync(
        join(agentDir, "sync-state.json"),
        `${JSON.stringify({
          enabled: true,
          phase: "approved",
          deviceID: "device-sync-1",
          createdAt: "2026-12-13T00:00:00.000Z",
        })}\n`,
        "utf8",
      )
      const sleep = sleepRecorder()
      const { registration, services } = await initFeature(
        createDeviceBootstrapFeature({
          agentDir,
          existsFn: (path) => path === daemonEndpointPath(agentDir),
          sleepFn: sleep.sleepFn,
        }),
      )
      services.set("account.port", {
        async status() {
          return { signedIn: true }
        },
      })
      // when
      const out = await toolFrom(registration, "device_bootstrap_status").execute({}, { sessionID: "s1" })
      // then
      expect(out).toEqual({
        accountSignedIn: true,
        daemonPresent: true,
        deviceID: "device-sync-1",
        proof: "present",
      })
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test("#given an account port reporting signed-out with a reason #when device_bootstrap_status #then that reason propagates", async () => {
    // given
    const fakeAgentDir = join(tmpdir(), "omo-port-device-bootstrap-signedout")
    const sleep = sleepRecorder()
    const { registration, services } = await initFeature(
      createDeviceBootstrapFeature({
        agentDir: fakeAgentDir,
        existsFn: (path) => path === daemonSocketPath(fakeAgentDir),
        sleepFn: sleep.sleepFn,
      }),
    )
    services.set("account.port", {
      async status() {
        return { signedIn: false, reason: "keychain locked" }
      },
    })
    // when
    const out = await toolFrom(registration, "device_bootstrap_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({
      accountSignedIn: false,
      daemonPresent: true,
      proof: "present",
      reason: "keychain locked",
    })
  })

  test("#given an account port that throws #when device_bootstrap_status #then signed-in false with the unavailable reason", async () => {
    // given
    const fakeAgentDir = join(tmpdir(), "omo-port-device-bootstrap-throws")
    const sleep = sleepRecorder()
    const { registration, services } = await initFeature(
      createDeviceBootstrapFeature({
        agentDir: fakeAgentDir,
        existsFn: () => false,
        sleepFn: sleep.sleepFn,
      }),
    )
    services.set("account.port", {
      async status(): Promise<never> {
        throw new Error("account exploded")
      },
    })
    // when
    const out = await toolFrom(registration, "device_bootstrap_status").execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({
      accountSignedIn: false,
      daemonPresent: false,
      proof: "absent",
      reason: "account service unavailable",
    })
  })

  test("#given any state #when device_bootstrap #then the exact TTY refusal, always, and secret args are never echoed", async () => {
    // given
    const sleep = sleepRecorder()
    const { registration, services } = await initFeature(
      createDeviceBootstrapFeature({
        agentDir: join(tmpdir(), "omo-port-device-bootstrap-tty"),
        existsFn: () => true,
        sleepFn: sleep.sleepFn,
      }),
    )
    services.set("account.port", {
      async status() {
        return { signedIn: true }
      },
    })
    const secretValue = "pairing-secret-value-123"
    // when
    const bare = await toolFrom(registration, "device_bootstrap").execute({}, { sessionID: "s1" })
    const withSecret = await toolFrom(registration, "device_bootstrap").execute(
      { token: secretValue, phrase: secretValue },
      { sessionID: "s1" },
    )
    // then
    expect(DEVICE_BOOTSTRAP_TTY_REFUSAL).toBe("TTY required; run omo-port daemon pair in a terminal")
    expect(bare).toEqual({ error: "TTY required; run omo-port daemon pair in a terminal" })
    expect(withSecret).toEqual({ error: "TTY required; run omo-port daemon pair in a terminal" })
    expect(JSON.stringify(withSecret)).not.toContain(secretValue)
  })
})
