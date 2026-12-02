import { describe, expect, test } from "bun:test"
import { exactDaclVerdict, parseSddl } from "../src/local-api/dacl.ts"
import { LocalApiError } from "../src/local-api/errors.ts"
import { chooseInProcessPass, ownerOnlyWithFallback } from "../src/owner-only.ts"
import { OWNER_ONLY_SID_SLOT, ownerOnlySddl } from "../src/release/owner-only-sddl.ts"
import { FfiCallError } from "../src/release/windows-dacl-ffi.ts"
import type { OwnerOnlyEntry, OwnerOnlyVerified } from "../src/release/windows-dacl.ts"

const SID = "S-1-5-21-1000-2000-3000-1001"
const ENTRIES: readonly OwnerOnlyEntry[] = [
  { path: "C:\\home\\.omo\\account-state", kind: "dir" },
  { path: "C:\\home\\.omo\\account-state\\custody.jsonl", kind: "file" },
]
const VERIFIED: OwnerOnlyVerified = { sid: SID, account: "HOST\\user" }

// #15784 (security contract): the one SDDL both owner-only paths write must be exactly what the verdict accepts, and
// the PowerShell pass's slot must expand to that same string.
describe("the shared owner-only SDDL", () => {
  test("for a directory and a file it is the exact owner-only DACL the verdict accepts, and the slot expands to it", () => {
    for (const kind of ["dir", "file"] as const) {
      const dacl = parseSddl(ownerOnlySddl(SID, kind))
      expect(dacl === undefined ? false : exactDaclVerdict(dacl, SID, kind)).toBe(true)
      expect(ownerOnlySddl(OWNER_ONLY_SID_SLOT, kind).replaceAll(OWNER_ONLY_SID_SLOT, SID)).toBe(
        ownerOnlySddl(SID, kind),
      )
    }
  })
})

const recordingPowerShell = () => {
  const calls: (readonly OwnerOnlyEntry[])[] = []
  const pass = async (entries: readonly OwnerOnlyEntry[]) => {
    calls.push(entries)
    return VERIFIED
  }
  return { calls, pass }
}

// #15784 (security contract): which path runs. A failed Win32 call redoes the whole pass in PowerShell; a DACL that is
// not exact fails closed and is never retried on the other path.
describe("the owner-only pass picks its path", () => {
  test("a working in-process pass answers alone", async () => {
    const powerShell = recordingPowerShell()
    const run = ownerOnlyWithFallback(
      Promise.resolve(() => VERIFIED),
      powerShell.pass,
    )
    expect(await run(ENTRIES)).toEqual(VERIFIED)
    expect(powerShell.calls).toEqual([])
  })

  test("a Win32 call failing mid-pass redoes the same entries in PowerShell", async () => {
    const powerShell = recordingPowerShell()
    const failing = () => {
      throw new FfiCallError("SetNamedSecurityInfoW (5) failed")
    }
    expect(await ownerOnlyWithFallback(Promise.resolve(failing), powerShell.pass)(ENTRIES)).toEqual(VERIFIED)
    expect(powerShell.calls).toEqual([ENTRIES])
  })

  test("a DACL that reads back other than exact fails closed, with no PowerShell retry", async () => {
    const powerShell = recordingPowerShell()
    const inexact = () => {
      throw new LocalApiError("insecure_state_dir", "the DACL is not exactly one ACE for the user")
    }
    await expect(ownerOnlyWithFallback(Promise.resolve(inexact), powerShell.pass)(ENTRIES)).rejects.toThrow(
      "the DACL is not exactly one ACE for the user",
    )
    expect(powerShell.calls).toEqual([])
  })

  test("without an in-process pass (no bun:ffi, or its self-test failed) PowerShell runs it", async () => {
    const powerShell = recordingPowerShell()
    expect(
      await ownerOnlyWithFallback(
        chooseInProcessPass(async () => undefined),
        powerShell.pass,
      )(ENTRIES),
    ).toEqual(VERIFIED)
    expect(powerShell.calls).toEqual([ENTRIES])
  })
})
