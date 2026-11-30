import { describe, expect, test } from "bun:test"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import type { SecureFile } from "@oh-my-opencode/device-service-core/owner-only"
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
})
