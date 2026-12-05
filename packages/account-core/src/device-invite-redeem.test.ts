import { describe, expect, test } from "bun:test"
import { chmodSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { type OwnerOnlyEntry, platformSecure, type SecureFile } from "@oh-my-opencode/device-service-core/owner-only"
import { generateDeviceKeys } from "./device-keys"
import { pendingInviteKeysFile } from "./device-invite-redeem"
import { temporaryHome } from "./test-support"

// #15784: the pending invite keys are private device keys. Owner-only is the platform's protection (an exact DACL on
// Windows, where the 0600 mode bits restrict nothing), applied to the dir and the still-empty file before any key byte
// lands, so this security contract is pinned through the protection seam on every platform.
const API = "https://auth.example.test"

type Protected = { readonly entry: string; readonly kind: string; readonly bytes: number }

function recording(home: string, refuse?: "dir" | "file"): { readonly secure: SecureFile; readonly seen: Protected[] } {
  const seen: Protected[] = []
  const secure: SecureFile = async (path, kind) => {
    const entry = path.slice(home.length + 1).replaceAll("\\", "/")
    seen.push({ entry: entry.replace(/\.json\..+\.tmp$/, ".json.<tmp>"), kind, bytes: statSync(path).size })
    if (kind === refuse) throw new Error(`refused ${kind}`)
  }
  return { secure, seen }
}

describe("pending invite keys at rest (#15784)", () => {
  test("#given a key set #when it is written #then the dir and the empty file are protected first, and the keys read back", async () => {
    const home = await temporaryHome()
    const { secure, seen } = recording(home)
    const file = pendingInviteKeysFile(API, home, secure)
    const keys = generateDeviceKeys()

    await file.write(keys)

    const [dir, staged, ...others] = seen
    expect(dir).toMatchObject({ entry: ".omo/device-invite", kind: "dir" })
    expect(staged).toMatchObject({ kind: "file", bytes: 0 })
    expect(staged?.entry).toMatch(/^\.omo\/device-invite\/[0-9a-f]{32}\.json\.<tmp>$/)
    expect(others).toEqual([])
    expect(await file.read()).toEqual(keys)
  })

  test("#given a protection that refuses the file #when the keys are written #then the write fails and no file holds them", async () => {
    const home = await temporaryHome()
    const file = pendingInviteKeysFile(API, home, recording(home, "file").secure)

    await expect(file.write(generateDeviceKeys())).rejects.toThrow("refused file")

    expect(readdirSync(join(home, ".omo", "device-invite"))).toEqual([])
  })

  // A file as an older build left it: written with no protection step, so it holds only what it inherited (the
  // LEAD's condition on #15834). On POSIX the inherited state is modelled as group/world-readable modes.
  const olderBuildFile = async (home: string, keys: ReturnType<typeof generateDeviceKeys>): Promise<string> => {
    await pendingInviteKeysFile(API, home, async () => undefined).write(keys)
    const dir = join(home, ".omo", "device-invite")
    const [name = ""] = readdirSync(dir)
    if (process.platform !== "win32") {
      chmodSync(dir, 0o755)
      chmodSync(join(dir, name), 0o644)
    }
    return name
  }

  test("#given keys an older build left with a wider protection #when they are read #then the dir and file are re-secured in place and the keys still read", async () => {
    const home = await temporaryHome()
    const keys = generateDeviceKeys()
    const { secure, seen } = recording(home)
    const file = await olderBuildFile(home, keys)
    const both: SecureFile = async (path, kind, origin) => {
      await secure(path, kind, origin)
      if (process.platform !== "win32") await platformSecure(path, kind, origin)
    }

    expect(await pendingInviteKeysFile(API, home, both).read()).toEqual(keys)

    expect(seen.map(({ entry, kind }) => [entry, kind])).toEqual([
      [".omo/device-invite", "dir"],
      [`.omo/device-invite/${file}`, "file"],
    ])
    if (process.platform !== "win32")
      expect(statSync(join(home, ".omo", "device-invite", file)).mode & 0o777).toBe(0o600)
  })

  test("#given keys an older build left that cannot be secured #when they are read #then the file is removed and the keys step must run again", async () => {
    const home = await temporaryHome()
    await olderBuildFile(home, generateDeviceKeys())

    expect(await pendingInviteKeysFile(API, home, recording(home, "file").secure).read()).toBeNull()

    expect(readdirSync(join(home, ".omo", "device-invite"))).toEqual([])
  })

  // On Windows the protection is one verified pass per call, not one secure per entry (four PowerShell starts each): the
  // invite sign-in had slowed from ~155 ms to 22.7 s on windows-latest.
  const passing = (home: string, refuse = false) => {
    const passes: string[][] = []
    const pass = async (entries: readonly OwnerOnlyEntry[]) => {
      passes.push(
        entries.map(
          ({ path, kind }) =>
            `${kind}:${path
              .slice(home.length + 1)
              .replaceAll("\\", "/")
              .replace(/\.json\..+\.tmp$/, ".json.<tmp>")}`,
        ),
      )
      if (refuse) throw new Error("refused")
      return { sid: "S-1-5-21-1-2-3-1001", account: "HOST\\person" }
    }
    return { passes, pass }
  }
  const unused: SecureFile = async () => {
    throw new Error("the per-entry secure is not used beside a pass")
  }

  test("#given a verified pass #when the keys are written and read #then each takes one pass over the dir and its file, before any key byte lands", async () => {
    const home = await temporaryHome()
    const { passes, pass } = passing(home)
    const file = pendingInviteKeysFile(API, home, unused, pass)
    const keys = generateDeviceKeys()

    await file.write(keys)
    expect(await file.read()).toEqual(keys)

    expect(passes.map((entries) => entries.map((entry) => entry.replace(/[0-9a-f]{32}/, "<id>")))).toEqual([
      ["dir:.omo/device-invite", "file:.omo/device-invite/<id>.json.<tmp>"],
      ["dir:.omo/device-invite", "file:.omo/device-invite/<id>.json"],
    ])
  })

  test("#given keys an older build left and a pass that fails #when they are read #then the file is removed and the keys step must run again", async () => {
    const home = await temporaryHome()
    await olderBuildFile(home, generateDeviceKeys())

    expect(await pendingInviteKeysFile(API, home, unused, passing(home, true).pass).read()).toBeNull()

    expect(readdirSync(join(home, ".omo", "device-invite"))).toEqual([])
  })
})
