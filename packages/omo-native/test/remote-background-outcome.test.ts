import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readBackgroundSetup, recordBackgroundSetup } from "../../device-service-core/src/index.ts"
import type { CredentialStore } from "../../account-core/src/keystore"
import { grant, privateKeys } from "../../account-core/src/test-support"
import { createDeviceServiceApi } from "../../omo-senpi/src/components/omo-sdk/device-service"
import { showAccount } from "../account-show"
import { REMOTE_EXIT } from "../remote-cli"
import { AFTER_LOGIN_FLAG } from "../remote-verbs"
import { owners, privateDir, run, SIGNED_IN, testBootstrap, useRemoteCliCleanup } from "./remote-cli-harness"
import { startFakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"

useRemoteCliCleanup()

// omo#15672: the enable `omo login` hands to a detached child records how it ended in the device-service state dir, and
// the status reads report a failed one as setup_failed with its code and the next step, never as merely not installed.
const RAW_OUTPUT = "install-service: register_failed: org.freedesktop.PolicyKit1 not provided by any .service files"

const failingInstall = testBootstrap({
  install: async () => ({
    ok: false,
    state: "service_degraded",
    reason: "register_failed",
    action: `The OmO device service could not be installed (${RAW_OUTPUT}). Try again; if it keeps failing, report it with /bug.`,
  }),
})

const recordFile = (stateDir: string) => join(stateDir, "background-setup.json")

const exitedPid = async (): Promise<number> => {
  const child = Bun.spawn(["true"])
  await child.exited
  return child.pid
}

async function accountShown(stateDir: string): Promise<Record<string, unknown>> {
  const store: CredentialStore = {
    read: async () => ({ ...grant, ...privateKeys }),
    readAuthoritative: async () => ({ ...grant, ...privateKeys }),
    write: async () => {},
    clear: async () => {},
  }
  const lines: string[] = []
  await showAccount(
    {
      api: "https://synthetic.example",
      store,
      pinDir: () => "",
      deviceServiceSetup: () => readBackgroundSetup(stateDir),
      output: (line) => lines.push(line),
      error: () => {},
    },
    [],
  )
  return JSON.parse(lines[0] ?? "null")
}

async function runningOwnerDir(): Promise<string> {
  const owner = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
  owners.push(owner)
  return owner.stateDir
}

describe("the background enable's outcome", () => {
  test("a failed background install reads back from omo remote status --json as setup_failed with its code and next step", async () => {
    const stateDir = privateDir()
    const enable = await run(["enable", AFTER_LOGIN_FLAG], stateDir, SIGNED_IN, failingInstall)
    expect(enable.code).toBe(REMOTE_EXIT.unavailable)

    const status = await run(["status", "--json"], stateDir)
    expect(status.code).toBe(REMOTE_EXIT.unavailable)
    expect(JSON.parse(status.out.join(""))).toMatchObject({
      kind: "error",
      code: "device_unavailable",
      next_action: "Run omo remote enable.",
      details: {
        reason: "service_setup_failed",
        setup: { state: "setup_failed", code: "service_degraded", reason: "register_failed" },
      },
    })
    expect(status.out.join("")).not.toContain("PolicyKit1")
  })

  test("the record is owner-only and holds the code and the fixed message, never the installer's output", async () => {
    const stateDir = privateDir()
    await run(["enable", AFTER_LOGIN_FLAG], stateDir, SIGNED_IN, failingInstall)
    const raw = readFileSync(recordFile(stateDir), "utf8")
    expect(JSON.parse(raw)).toEqual({
      v: 1,
      state: "failed",
      code: "service_degraded",
      reason: "register_failed",
      message: "The OmO device service could not be installed or started on this device.",
      at_ms: expect.any(Number),
    })
    expect(raw).not.toContain("PolicyKit1")
    if (process.platform !== "win32") expect(statSync(recordFile(stateDir)).mode & 0o777).toBe(0o600)
  })

  test("omo remote status --json, deviceService.status and omo account show report the same setup_failed from one record", async () => {
    const stateDir = privateDir()
    const failedAtMs = Date.UTC(2026, 10, 30, 1, 2, 3)
    recordBackgroundSetup(
      stateDir,
      { state: "failed", code: "service_degraded", reason: "register_failed" },
      failedAtMs,
    )
    const expected = {
      state: "setup_failed",
      code: "service_degraded",
      reason: "register_failed",
      message: "The OmO device service could not be installed or started on this device.",
      next: "Run omo remote enable.",
      failedAt: "2026-11-30T01:02:03.000Z",
    } as const

    const status = await run(["status", "--json"], stateDir)
    const sdk = await createDeviceServiceApi({ stateDir: () => stateDir }).status()
    const account = await accountShown(stateDir)
    expect(JSON.parse(status.out.join(""))["details"]).toEqual({ reason: "service_setup_failed", setup: expected })
    expect(sdk).toEqual({
      kind: "ok",
      value: { state: "setup_failed", connected: false, device: null, setup: expected },
    })
    expect(account["deviceServiceSetup"]).toEqual(expected)
  })

  const LEAKY = "open /home/someone/.omo/auth.json failed: token=sk-live-0123 at https://api.example/v1?key=s3cret"
  test.each([
    ["the install throws an error carrying them", { throws: LEAKY }, "internal_error", undefined],
    ["the installer's reason is raw text carrying them", { reason: LEAKY }, "service_degraded", "other"],
    ["the installer's reason is an unknown token", { reason: "brand_new_reason" }, "service_degraded", "other"],
  ] as const)(
    "#given %s #when the background enable records its failure #then the file holds only closed tokens and a timestamp",
    async (_case, install, code, reason) => {
      const stateDir = privateDir()
      const bootstrap = testBootstrap({
        install: async () => {
          if ("throws" in install) throw new Error(install.throws)
          return { ok: false, state: "service_degraded", reason: install.reason, action: `It failed: ${LEAKY}` }
        },
      })
      await run(["enable", AFTER_LOGIN_FLAG], stateDir, SIGNED_IN, bootstrap)
      const raw = readFileSync(recordFile(stateDir), "utf8")
      expect(Object.keys(JSON.parse(raw)).sort()).toEqual(
        ["v", "state", "code", "message", "at_ms", ...(reason === undefined ? [] : ["reason"])].sort(),
      )
      expect(JSON.parse(raw)).toMatchObject({ state: "failed", code, ...(reason === undefined ? {} : { reason }) })
      for (const leak of ["/home/someone", "auth.json", "sk-live", "https://", "key=", "brand_new_reason"])
        expect(raw).not.toContain(leak)
    },
  )

  // omo#13114: a newer verified release already installed is its own public code, kept with its reason, never unknown.
  test("an install refused because a newer release is installed reads back as newer_installed with its next step", () => {
    const stateDir = privateDir()
    recordBackgroundSetup(stateDir, { state: "failed", code: "newer_installed", reason: "newer_installed" }, 0)
    expect(readBackgroundSetup(stateDir)).toEqual({
      state: "setup_failed",
      code: "newer_installed",
      reason: "newer_installed",
      message:
        "A newer OmO device service than the one this omo pins is already installed on this device; it was left in place.",
      next: "Update omo, then run omo remote enable.",
      failedAt: "1970-01-01T00:00:00.000Z",
    })
  })

  test("a record whose code or reason is outside the closed sets reads as the generic unknown and other", () => {
    const stateDir = privateDir()
    writeFileSync(
      recordFile(stateDir),
      JSON.stringify({ v: 1, state: "failed", code: "/etc/passwd", reason: LEAKY, message: LEAKY, at_ms: 0 }),
    )
    expect(readBackgroundSetup(stateDir)).toEqual({
      state: "setup_failed",
      code: "unknown",
      reason: "other",
      message: "The setup failed for a reason this omo does not recognize.",
      next: "Run omo remote enable.",
      failedAt: "1970-01-01T00:00:00.000Z",
    })
  })

  test("the record says started, with this process's pid, while the background run is still installing", async () => {
    const stateDir = privateDir()
    let during: unknown
    const observing = testBootstrap({
      install: async () => {
        during = { file: JSON.parse(readFileSync(recordFile(stateDir), "utf8")), read: readBackgroundSetup(stateDir) }
        return { ok: false, state: "service_degraded", action: "" }
      },
    })
    await run(["enable", AFTER_LOGIN_FLAG], stateDir, SIGNED_IN, observing)
    expect(during).toMatchObject({
      file: { state: "started", pid: process.pid },
      read: { state: "in_progress" },
    })
  })

  test("a started record whose process is gone reads as interrupted, and the status reads stay not installed", async () => {
    const stateDir = privateDir()
    recordBackgroundSetup(stateDir, { state: "started", pid: await exitedPid() })
    expect(readBackgroundSetup(stateDir)).toMatchObject({ state: "interrupted", next: "Run omo remote enable." })

    const status = await run(["status", "--json"], stateDir)
    expect(JSON.parse(status.out.join(""))).toMatchObject({ details: { reason: "service_not_installed" } })
    const sdk = await createDeviceServiceApi({ stateDir: () => stateDir }).status()
    expect(sdk).toEqual({ kind: "ok", value: { state: "not_running", connected: false, device: null } })
  })

  test.each([
    ["the background enable", [AFTER_LOGIN_FLAG], true],
    ["an enable the user runs", ["--json"], false],
  ] as const)("a later successful run of %s clears a failed record", async (_who, flags, keepsRecord) => {
    const stateDir = await runningOwnerDir()
    recordBackgroundSetup(stateDir, { state: "failed", code: "service_degraded", reason: "register_failed" })
    const enable = await run(["enable", ...flags], stateDir)
    expect(enable.code).toBe(REMOTE_EXIT.ok)
    expect(readBackgroundSetup(stateDir)).toBeUndefined()
    expect(existsSync(recordFile(stateDir))).toBe(keepsRecord)
    if (keepsRecord)
      expect(JSON.parse(readFileSync(recordFile(stateDir), "utf8"))).toMatchObject({ state: "succeeded" })
  })

  test("a device whose service holds an identity has no setup to report, whatever the record says", () => {
    const stateDir = privateDir()
    recordBackgroundSetup(stateDir, { state: "failed", code: "service_degraded" })
    writeFileSync(join(stateDir, "device-identity.json"), "{}")
    expect(readBackgroundSetup(stateDir)).toBeUndefined()
  })
})
