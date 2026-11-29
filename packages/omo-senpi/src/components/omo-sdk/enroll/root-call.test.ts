import { describe, expect, test } from "bun:test"
import { sshTarget } from ".."
import { assembleOmoSdk } from "../assembly"
import { RUNTIME_FILE_UNAVAILABLE } from "../root/runtime-file"
import { testOmoSdk } from "../sdk-root.test-support"
import type { UserCode } from "../contract/results/custody"
import type { EnrollPorts, TargetExecOptions, TargetExecResult } from "."
import { SIGN_IN_EXITED } from "./remote"

// The root's devices.enroll at its real boundary: the target object the caller passes is the one enroll drives (a box or
// a machine is a live object, never a copy), the codes reach the caller in the root's field names, and enroll's outcome
// becomes the root's answer. enroll.test.ts owns what each step does.

const ORIGIN = "https://accounts.example.test"
const ok = (lines: readonly string[], exitCode = 0): TargetExecResult => ({
  exitCode,
  stdout: lines.join("\n"),
  timedOut: false,
})

class Box {
  readonly name = "box.example.test"
  readonly drivenAs: unknown[] = []
  constructor(private readonly os: string) {}
  async exec(command: string, _options?: TargetExecOptions): Promise<TargetExecResult> {
    this.drivenAs.push(this)
    if (command.startsWith("uname -s")) return ok([this.os, "x86_64", "omo:present", "Linger=yes"])
    if (command.includes("account sign-in --check")) return ok([JSON.stringify({ event: "ready" })])
    if (command.includes("account show")) return ok([JSON.stringify({ signedIn: false })], 4)
    if (command.includes("mktemp -d")) return ok(["/tmp/omo-enroll.Root0001"])
    if (command.includes(SIGN_IN_EXITED))
      return ok([
        JSON.stringify({
          event: "code",
          verificationUri: "https://signin.example.test/device",
          userCode: "BCDF-GHJK",
          matchingCode: "482 913",
          expiresAt: "2030-01-01T00:05:00.000Z",
        }),
        JSON.stringify({ event: "signed_in", device: { id: "dev-box", name: "box" }, deviceService: "on" }),
        SIGN_IN_EXITED,
      ])
    return ok([])
  }
  async spawn(): Promise<unknown> {
    this.drivenAs.push(this)
    return {}
  }
}

const ports: Partial<Omit<EnrollPorts, "origin">> = {
  liveDeviceIds: async () => ["dev-box"],
  isDeviceRevoked: async () => false,
  machines: async () => [{ id: "dev-box", state: "online" }],
  clock: { now: () => 0, sleep: async () => undefined },
}
const sdk = () =>
  testOmoSdk({ env: { OMO_SERVICE_API_URL: ORIGIN }, ports: { desktopLaunch: () => false, enroll: ports } })

describe("devices.enroll on the root", () => {
  test("#given a box object #when enrolled through the root #then enroll drives that same object, the code reaches onUserCode in the root's fields and the answer is the device with its receipts", async () => {
    const box = new Box("Linux")
    const shown: UserCode[] = []
    const answer = await sdk().devices.enroll({ target: box, onUserCode: (code) => void shown.push(code) })
    expect(box.drivenAs.length).toBeGreaterThan(0)
    expect(box.drivenAs.every((self) => self === box)).toBe(true)
    expect(shown).toEqual([
      {
        verification_uri: "https://signin.example.test/device",
        user_code: "BCDF-GHJK",
        matching_code: "482 913",
        expires_at: "2030-01-01T00:05:00.000Z",
      },
    ])
    expect(answer).toMatchObject({
      kind: "ok",
      value: { device: { id: "dev-box", name: "box", platform: "linux" }, already: false, api: ORIGIN },
    })
    if (answer.kind !== "ok") throw new Error("expected the enrolled device")
    expect(answer.value.steps.map((step) => step.step)).toEqual([
      "request",
      "reach",
      "preflight",
      "install",
      "account_state",
      "sign_in",
      "device_service",
      "read_back",
    ])
  })

  test("#given a box on a platform the device service does not run on #when enrolled through the root #then the refusal carries enroll's code, its message and next action, and the step and receipts in details", async () => {
    const answer = await sdk().devices.enroll({ target: new Box("Plan9"), onUserCode: () => undefined })
    expect(answer).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported_platform",
        message: "the device service does not run on the target's platform",
        next_action: "enroll a supported machine",
        details: { step: "preflight", os: "other", arch: "x64" },
      },
    })
    if (answer.kind !== "error") throw new Error("expected the refusal")
    expect(answer.error.details?.["steps"]).toEqual([
      { step: "request", outcome: "ok" },
      { step: "reach", outcome: "ok" },
      { step: "preflight", outcome: "refused", note: "unsupported_platform" },
    ])
  })

  test("#given an enroll runtime file that cannot load #when enrolled through the root #then it answers the loader's runtime_file_unavailable refusal for the enroll file and the box is never driven", async () => {
    const box = new Box("Linux")
    const root = assembleOmoSdk(
      { env: { OMO_SERVICE_API_URL: ORIGIN }, ports: { desktopLaunch: () => false, enroll: ports } },
      { loadEnrollRuntime: () => Promise.reject(new Error("ENOENT: runtime/omo-sdk/enroll.js")) },
    )
    const answer = await root.devices.enroll({ target: box, onUserCode: () => undefined })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "internal_error", details: { reason: RUNTIME_FILE_UNAVAILABLE, file: "enroll" } },
    })
    expect(box.drivenAs).toEqual([])
  })

  test("#given an enroll runtime file that cannot load #when a device is revoked through the root #then the same loader's runtime_file_unavailable refusal for the enroll file answers and nothing is read", async () => {
    let reads = 0
    const root = assembleOmoSdk(
      {
        env: { OMO_SERVICE_API_URL: ORIGIN },
        ports: {
          desktopLaunch: () => false,
          credentialStore: {
            read: async () => {
              reads += 1
              return null
            },
          },
        },
      },
      { loadEnrollRuntime: () => Promise.reject(new Error("ENOENT: runtime/omo-sdk/enroll.js")) },
    )
    const answer = await root.devices.revoke({ device: "dev-2", confirm_name: "desktop" })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "internal_error", details: { reason: RUNTIME_FILE_UNAVAILABLE, file: "enroll" } },
    })
    expect(reads).toBe(0)
  })
  test("#given no agent-session marker #when enrolled via invite #then the box is driven", async () => {
    const box = new Box("Linux")
    await sdk().devices.enroll({ target: box, via: "invite" })
    expect(box.drivenAs.length).toBeGreaterThan(0)
  })

  test("#given a box with a property whose getter throws (a unibox box's files) #when enrolled through the root #then enroll drives that same object and the getter is never read", async () => {
    // A unibox box handle is a plain object whose files accessor throws by design.
    const inner = new Box("Linux")
    let reads = 0
    const box = {
      name: inner.name,
      exec: (command: string, options?: TargetExecOptions) => inner.exec(command, options),
      spawn: () => inner.spawn(),
      get files(): never {
        reads += 1
        throw new Error("box.files is not readable here")
      },
    }
    const driven: unknown[] = []
    const answer = await sdk().devices.enroll({
      target: new Proxy(box, {
        get(object, key, receiver) {
          if (key === "exec" || key === "spawn") driven.push(receiver)
          return Reflect.get(object, key, receiver)
        },
      }),
      onUserCode: () => undefined,
    })
    expect(answer).toMatchObject({ kind: "ok", value: { device: { id: "dev-box" } } })
    expect(driven.length).toBeGreaterThan(0)
    expect(reads).toBe(0)
  })

  test("#given an ssh destination #when the package's sshTarget builds it #then the enroll runtime file answers a target named by its host", async () => {
    const answer = await sshTarget({ host: "target.example.test", user: "enroller" })
    if (answer.kind !== "ok") throw new Error(`expected a target, got ${JSON.stringify(answer)}`)
    expect({ name: answer.value.name, exec: typeof answer.value.exec, spawn: typeof answer.value.spawn }).toEqual({
      name: "target.example.test",
      exec: "function",
      spawn: "function",
    })
  })
})
