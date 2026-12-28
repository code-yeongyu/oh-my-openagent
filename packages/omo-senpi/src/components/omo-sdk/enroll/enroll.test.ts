import { describe, expect, test } from "bun:test"
import type { UserCode } from "../account/types"
import { type EnrollPorts, type EnrollTarget, enrollDevice, READ_BACK_DEADLINE_MS } from "."
import { INSTALL_LINE, remoteCommand, SIGN_IN_EXITED } from "./remote"
import { TargetError } from "./target"

const ORIGIN = "https://accounts.example.test"
const code: UserCode = {
  verificationUri: "https://signin.example.test/device?code=BCDF-GHJK",
  userCode: "BCDF-GHJK",
  matchingCode: "482 913",
  expiresAt: "2030-01-01T00:05:00.000Z",
}
const SECRETS = ["dc.secret-device-code", "access-token-fixture", "refresh-token-fixture", "private-key-fixture"]
const WORK_DIR = "/tmp/omo-enroll.AbCd1234"

type Kind =
  | "preflight"
  | "install"
  | "sign_in_check"
  | "account_show"
  | "work_dir"
  | "options"
  | "sign_in"
  | "poll"
  | "clean_up"
  | "service_status"
type Script = { readonly lines: readonly string[]; readonly exit?: number; readonly fail?: TargetError }
/** The sign-in's event lines as successive polls see them; the last poll also sees the process ended. */
type SignInScript = readonly (readonly string[])[]
type Scripts = Partial<
  Record<Exclude<Kind, "sign_in" | "poll" | "work_dir" | "options" | "clean_up" | "service_status">, Script | Script[]>
> & {
  readonly sign_in?: SignInScript
  /** What every read_back probe of the target's device service answers; absent, an empty answer (an older omo). */
  readonly service_status?: Script
}

const ok = (lines: readonly string[]): Script => ({ lines, exit: 0 })
const json = (value: unknown) => JSON.stringify(value)
const preflightLinux = ok(["Linux", "x86_64", "omo:present", "Linger=yes"])
const ready = ok([json({ event: "ready" })])
const signedOut: Script = { lines: [json({ signedIn: false })], exit: 4 }
const signedIn = (deviceService = "on"): SignInScript => [
  [json({ event: "code", ...code })],
  [json({ event: "signed_in", device: { id: "dev-new", name: "device-b" }, deviceService })],
]

const kindOf = (command: string): Kind => {
  if (command.includes("remote status --json")) return "service_status"
  if (command.startsWith("uname -s")) return "preflight"
  if (command === INSTALL_LINE) return "install"
  if (command.includes("account sign-in --check")) return "sign_in_check"
  if (command.includes("account show")) return "account_show"
  if (command.includes("mktemp -d")) return "work_dir"
  if (command.includes("options.json") && command.startsWith("umask 077 && cat >")) return "options"
  if (command.includes("account sign-in --stdin")) return "sign_in"
  if (command.includes(SIGN_IN_EXITED)) return "poll"
  if (command.includes("rm -rf --")) return "clean_up"
  throw new Error(`unscripted command ${command}`)
}

function world(scripts: Scripts, overrides: Partial<EnrollPorts> & { readonly onlineAfterMs?: number } = {}) {
  const calls: { kind: Kind; command: string; stdin?: string; spawned?: boolean }[] = []
  let now = 0
  const sleeps: number[] = []
  const queue = new Map<string, Script[]>(
    Object.entries(scripts)
      .filter(([kind]) => kind !== "sign_in" && kind !== "service_status")
      .map(([kind, script]) => [kind, Array.isArray(script) ? [...script] : [script as Script]]),
  )
  const polls = [...(scripts.sign_in ?? [])]
  const seenEvents: string[] = []
  const target: EnrollTarget = {
    name: "target.example.test",
    exec: async (command, options) => {
      const kind = kindOf(command)
      calls.push({ kind, command, ...(options?.stdin === undefined ? {} : { stdin: options.stdin }) })
      if (kind === "work_dir") return { exitCode: 0, stdout: `${WORK_DIR}\n`, timedOut: false }
      if (kind === "options" || kind === "clean_up") return { exitCode: 0, stdout: "", timedOut: false }
      if (kind === "service_status") {
        const probe = scripts.service_status ?? ok([])
        return { exitCode: probe.exit ?? 0, stdout: probe.lines.join("\n"), timedOut: false }
      }
      if (kind === "poll") {
        const next = polls.shift()
        if (next !== undefined) seenEvents.push(...next)
        const ended = polls.length === 0
        return { exitCode: 0, stdout: [...seenEvents, ...(ended ? [SIGN_IN_EXITED] : [])].join("\n"), timedOut: false }
      }
      const script = queue.get(kind)?.shift()
      if (script === undefined) throw new Error(`unscripted remote program ${kind}`)
      if (script.fail !== undefined) throw script.fail
      return { exitCode: script.exit ?? 0, stdout: script.lines.join("\n"), timedOut: false }
    },
    spawn: async (command) => {
      calls.push({ kind: kindOf(command), command, spawned: true })
      return {}
    },
  }
  const ports: EnrollPorts = {
    origin: ORIGIN,
    liveDeviceIds: async () => (now >= (overrides.onlineAfterMs ?? 0) ? ["dev-a", "dev-new"] : ["dev-a"]),
    isDeviceRevoked: async () => false,
    mintInvite: async () => {
      throw new Error("a device-code enrollment mints no invite")
    },
    spendGrant: async () => {
      throw new Error("a device-code enrollment spends no grant")
    },
    grantNamePrefix: async () => {
      throw new Error("a device-code enrollment reads no grant")
    },
    machines: async () => [
      { id: "dev-new", state: now >= (overrides.onlineAfterMs ?? 0) ? ("online" as const) : ("offline" as const) },
    ],
    clock: {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    },
    ...overrides,
  }
  const programs = () =>
    calls.map((call) => call.kind).filter((kind) => !["work_dir", "options", "poll", "clean_up"].includes(kind))
  return { ports, target, calls, sleeps, kinds: programs, sleepsOf: (ms: number) => sleeps.filter((s) => s === ms) }
}

const shown: UserCode[] = []
const request = (w: { readonly target: EnrollTarget }, extra: Record<string, unknown> = {}) => ({
  target: w.target,
  onUserCode: (value: UserCode) => {
    shown.push(value)
  },
  ...extra,
})

describe("enrollDevice", () => {
  test("#given a reachable signed-out target with omo #when enrolled #then every step is ok and the code is shown once", async () => {
    shown.length = 0
    const w = world(
      { preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: signedIn() },
      { onlineAfterMs: 10_000 },
    )
    const outcome = await enrollDevice(request(w, { deviceName: "device-b" }), w.ports)
    expect(outcome).toMatchObject({
      kind: "enrolled",
      api: ORIGIN,
      already: false,
      device: { id: "dev-new", name: "device-b", platform: "linux" },
    })
    expect(outcome.steps.map((step) => [step.step, step.outcome])).toEqual([
      ["request", "ok"],
      ["reach", "ok"],
      ["preflight", "ok"],
      ["install", "skipped"],
      ["account_state", "ok"],
      ["sign_in", "ok"],
      ["device_service", "ok"],
      ["read_back", "ok"],
    ])
    expect(shown).toEqual([code])
    expect(w.kinds()).toEqual(["preflight", "sign_in_check", "account_show", "sign_in"])
    expect(w.calls.find((call) => call.kind === "options")?.stdin).toBe(json({ deviceName: "device-b" }))
    expect(w.calls.find((call) => call.kind === "sign_in")?.spawned).toBe(true)
    expect(w.calls.at(-1)?.kind).toBe("clean_up")
    expect(w.sleepsOf(5000)).toEqual([5000, 5000])
  })

  test("#given a sign-in still waiting for approval #when its code appears #then onUserCode runs before the answer exists", async () => {
    const pollsAtCode: number[] = []
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: signedOut,
      sign_in: [
        [],
        [json({ event: "code", ...code })],
        [],
        [json({ event: "signed_in", device: { id: "dev-new", name: "b" }, deviceService: "on" })],
      ],
    })
    const outcome = await enrollDevice(
      {
        target: w.target,
        onUserCode: () => {
          pollsAtCode.push(w.calls.filter((call) => call.kind === "poll").length)
        },
      },
      w.ports,
    )
    expect(outcome.kind).toBe("enrolled")
    expect(pollsAtCode).toEqual([2])
    expect(w.calls.filter((call) => call.kind === "poll").length).toBe(4)
    expect(w.sleepsOf(1000)).toEqual([1000, 1000, 1000])
  })

  test("#given a target without omo #when enrolled #then the install line runs and the verb is checked again", async () => {
    const w = world({
      preflight: ok(["Linux", "aarch64", "omo:absent", "Linger=yes"]),
      install: ok([]),
      sign_in_check: ready,
      account_show: signedOut,
      sign_in: signedIn(),
    })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome.kind).toBe("enrolled")
    expect(w.kinds()).toEqual(["preflight", "install", "sign_in_check", "account_show", "sign_in"])
  })

  test("#given a target already enrolled on this account #when enrolled #then already: true with no install and no code", async () => {
    shown.length = 0
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: ok([json({ signedIn: true, device: { id: "dev-new", name: "device-b" } })]),
    })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({ kind: "enrolled", already: true, device: { id: "dev-new" } })
    expect(shown).toEqual([])
    expect(w.kinds()).not.toContain("sign_in")
    expect(w.kinds()).not.toContain("install")
  })

  test("#given a target signed in to another account #when enrolled #then signed_in_elsewhere and no sign-in", async () => {
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: ok([json({ signedIn: true, device: { id: "dev-foreign", name: "x" } })]),
    })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({ kind: "refused", step: "account_state", code: "signed_in_elsewhere" })
    expect(w.kinds()).not.toContain("sign_in")
  })

  test("#given a target holding a revoked device of this account #when enrolled #then device_revoked_here", async () => {
    const w = world(
      {
        preflight: preflightLinux,
        sign_in_check: ready,
        account_show: ok([json({ signedIn: true, device: { id: "dev-old", name: "x" } })]),
      },
      { isDeviceRevoked: async (id) => id === "dev-old" },
    )
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({ code: "device_revoked_here" })
  })

  test("#given a target with no credential store #when enrolled #then credential_store_unavailable and zero sign-in commands", async () => {
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: { lines: [json({ keychain: "unavailable" })], exit: 8 },
    })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({ kind: "refused", step: "account_state", code: "credential_store_unavailable" })
    expect(w.kinds().filter((kind) => kind === "sign_in")).toEqual([])
  })

  test("#given the device limit #when the target signs in #then device_limit carries the devices", async () => {
    const devices = [{ id: "dev-a", name: "device-a" }]
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: signedOut,
      sign_in: [
        [json({ event: "code", ...code }), json({ event: "refused", code: "device_limit", details: { devices } })],
      ],
    })
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({
      step: "sign_in",
      code: "device_limit",
      details: { devices },
    })
  })

  test("#given a device service kept off #when signed in #then device_service_off", async () => {
    const w = world({
      preflight: preflightLinux,
      sign_in_check: ready,
      account_show: signedOut,
      sign_in: signedIn("kept_off"),
    })
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({
      step: "device_service",
      code: "device_service_off",
    })
  })

  test("#given a device that never comes online #when read back #then not_online_before_deadline on the virtual clock", async () => {
    const w = world(
      {
        preflight: ok(["Linux", "x86_64", "omo:present", "Linger=no"]),
        sign_in_check: ready,
        account_show: signedOut,
        sign_in: signedIn(),
      },
      { onlineAfterMs: Number.POSITIVE_INFINITY },
    )
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({
      kind: "refused",
      step: "read_back",
      code: "not_online_before_deadline",
      details: { deviceId: "dev-new", listed: false, machine: "offline", sessionBound: true },
    })
    expect(w.sleepsOf(5000).reduce((sum, ms) => sum + ms, 0)).toBe(READ_BACK_DEADLINE_MS)
  })

  test("#given an aborted signal #when enrolled #then it stops at the current step and runs nothing more", async () => {
    const controller = new AbortController()
    const w = world({ preflight: preflightLinux, sign_in_check: ready, account_show: signedOut })
    controller.abort()
    const outcome = await enrollDevice(request(w, { signal: controller.signal }), w.ports)
    expect(outcome).toMatchObject({ kind: "refused", step: "reach", code: "cancelled" })
    expect(w.kinds()).toEqual([])
  })

  test("#given an unreachable target #when enrolled #then target_unreachable at reach and no later step", async () => {
    const w = world({ preflight: { lines: [], fail: new TargetError("unreachable", "ssh_unreachable") } })
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({ step: "reach", code: "target_unreachable" })
    expect(w.kinds()).toEqual(["preflight"])
  })

  test("#given a changed host key #when enrolled #then target_host_unverified and no later step", async () => {
    const w = world({ preflight: { lines: [], fail: new TargetError("auth", "host_unverified") } })
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({ step: "reach", code: "target_host_unverified" })
    expect(w.kinds()).toEqual(["preflight"])
  })

  test("#given a target without the dialect core's exec and spawn #when enrolled #then invalid_arguments before any call", async () => {
    const w = world({})
    const outcome = await enrollDevice({ ...request(w), target: { name: "x" } as unknown as EnrollTarget }, w.ports)
    expect(outcome).toMatchObject({
      step: "request",
      code: "invalid_arguments",
      details: { problem: "invalid_target" },
    })
    expect(w.calls).toEqual([])
  })

  test("#given an unsupported platform #when enrolled #then unsupported_platform and no install", async () => {
    const w = world({ preflight: ok(["FreeBSD", "x86_64", "omo:absent", "Linger=unknown"]) })
    expect(await enrollDevice(request(w), w.ports)).toMatchObject({ step: "preflight", code: "unsupported_platform" })
    expect(w.kinds()).toEqual(["preflight"])
  })

  test("#given a non-default origin #when enrolled #then the target's account commands run against that origin", async () => {
    const w = world({ preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: signedIn() })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome.api).toBe(ORIGIN)
    for (const call of w.calls.filter((entry) => ["sign_in_check", "account_show", "sign_in"].includes(entry.kind)))
      expect(call.command).toContain(`OMO_SERVICE_API_URL='${ORIGIN}'`)
  })

  test("#given secrets in remote output #when enrolled #then no argv, stdin or returned value carries them", async () => {
    const leaky: SignInScript = [
      [
        json({ event: "code", ...code, deviceCode: SECRETS[0] }),
        `noise ${SECRETS[1]} ${SECRETS[3]}`,
        json({
          event: "signed_in",
          device: { id: "dev-new", name: "device-b" },
          deviceService: "on",
          token: SECRETS[2],
        }),
      ],
    ]
    shown.length = 0
    const w = world({ preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: leaky })
    const outcome = await enrollDevice(request(w), w.ports)
    const seen = JSON.stringify({ outcome, commands: w.calls })
    expect(SECRETS.filter((secret) => seen.includes(secret))).toEqual([])
    expect([code.userCode, code.matchingCode].filter((value) => seen.includes(value))).toEqual([])
    expect(shown).toEqual([code])
  })

  test("#given the caller's own device service is not running #when read back #then refused at once on the caller's side", async () => {
    const w = world(
      { preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: signedIn() },
      { machines: async () => "unavailable" as const },
    )
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({ kind: "refused", step: "read_back", code: "device_service_unavailable" })
    expect(w.sleepsOf(5000)).toEqual([])
  })

  test.each([
    ["plan_required", "relay_requires_paid_plan"],
    ["signed_out", "signed_out"],
    ["keychain_locked", "credential_store_locked"],
    ["update_required", "device_service_unavailable"],
  ])(
    "#given the caller's own device service reports %s #when read back #then %s at once, with no wait",
    async (state, code) => {
      const w = world(
        { preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: signedIn() },
        { machines: async () => ({ stopped: state }) },
      )
      const outcome = await enrollDevice(request(w), w.ports)
      expect(outcome).toMatchObject({ kind: "refused", step: "read_back", code, details: { state } })
      expect(w.sleepsOf(5000)).toEqual([])
    },
  )

  describe("read_back probing the target's device service", () => {
    const notInstalled = json({
      kind: "error",
      code: "device_unavailable",
      details: { reason: "service_not_installed" },
    })
    const enrolledThen = (service_status: Script, onlineAfterMs: number) =>
      world(
        {
          preflight: preflightLinux,
          sign_in_check: ready,
          account_show: signedOut,
          sign_in: signedIn(),
          service_status,
        },
        { onlineAfterMs },
      )
    const probes = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.kind === "service_status").length

    test("#given a target whose install failed (not installed, no background enable) #when read back #then target_device_service_install_failed at the first probe, not after 300 s", async () => {
      const w = enrolledThen(ok([notInstalled, "omo-enroll:enable-idle"]), Number.POSITIVE_INFINITY)
      const outcome = await enrollDevice(request(w), w.ports)
      expect(outcome).toMatchObject({
        kind: "refused",
        step: "read_back",
        code: "target_device_service_install_failed",
        details: { deviceId: "dev-new", state: "not_installed" },
      })
      expect(w.sleepsOf(5000).length).toBe(3)
      expect(probes(w)).toBe(1)
    })

    test("#given a target whose service is held closed #when read back #then refused at the first probe with state fail_closed", async () => {
      const w = enrolledThen(ok([json({ state: "fail_closed" }), "omo-enroll:enable-idle"]), Number.POSITIVE_INFINITY)
      expect(await enrollDevice(request(w), w.ports)).toMatchObject({
        code: "target_device_service_install_failed",
        details: { state: "fail_closed" },
      })
    })

    test("#given a target still installing (not installed while a background enable runs) #when read back #then it keeps waiting and enrolls once online", async () => {
      const w = enrolledThen(ok([notInstalled, "omo-enroll:enabling"]), 40_000)
      expect(await enrollDevice(request(w), w.ports)).toMatchObject({ kind: "enrolled" })
      expect(probes(w)).toBe(2)
    })

    test.each([
      ["an older omo without remote status --json", ok(["usage: omo remote ..."])],
      ["a host without pgrep", ok([notInstalled, "omo-enroll:enable-unknown"])],
    ])(
      "#given %s #when read back #then it waits as before and answers not_online_before_deadline",
      async (_case, probe) => {
        const w = enrolledThen(probe, Number.POSITIVE_INFINITY)
        expect(await enrollDevice(request(w), w.ports)).toMatchObject({ code: "not_online_before_deadline" })
        expect(w.sleepsOf(5000).length).toBe(READ_BACK_DEADLINE_MS / 5000)
      },
    )
  })

  test("#given the target refuses with a code named like an object member #when signed in #then internal_error", async () => {
    const refused: SignInScript = [
      [json({ event: "code", ...code }), json({ event: "refused", code: "constructor", message: "x" })],
    ]
    const w = world({ preflight: preflightLinux, sign_in_check: ready, account_show: signedOut, sign_in: refused })
    const outcome = await enrollDevice(request(w), w.ports)
    expect(outcome).toMatchObject({ kind: "refused", step: "sign_in", code: "internal_error" })
  })
})

describe("remoteCommand", () => {
  test("#given an origin that is not a plain https origin #when a command is built #then it throws before any spawn", () => {
    expect(() => remoteCommand({ kind: "account_show", origin: "https://x.test/'; rm -rf ~; '" })).toThrow()
  })
})
