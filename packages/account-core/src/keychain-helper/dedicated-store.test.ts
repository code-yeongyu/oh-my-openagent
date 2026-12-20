import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { storeOf } from "../calls/store"
import { dedicatedStoreRoot, dedicatedStoreState } from "./dedicated-store"

// #17315: the store folder is read with the real file system. root can search a 0000 folder and Windows ignores the
// POSIX mode bits, so the permission rows prove nothing there and are skipped.
const noPermissionBits = process.getuid?.() === 0 || process.platform === "win32"
const homes: string[] = []
const locked: string[] = []

afterEach(() => {
  for (const path of locked.splice(0)) chmodSync(path, 0o700)
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function storeHome(state: "absent" | "inactive" | "active"): { home: string; root: string } {
  const home = mkdtempSync(join(tmpdir(), "omo-dedicated-state-"))
  homes.push(home)
  const root = dedicatedStoreRoot(home)
  if (state !== "absent") mkdirSync(root, { recursive: true, mode: 0o700 })
  if (state === "active") writeFileSync(join(root, "active"), "", { mode: 0o600 })
  return { home, root }
}

const lock = (path: string) => {
  chmodSync(path, 0o000)
  locked.push(path)
}

describe("where the sign-in lives, read from OmO's keychain folder (#13116)", () => {
  test("#given no folder, a folder without the marker, and one with it #then absent, inactive and active", () => {
    expect(dedicatedStoreState(storeHome("absent").home)).toBe("absent")
    expect(dedicatedStoreState(storeHome("inactive").home)).toBe("inactive")
    expect(dedicatedStoreState(storeHome("active").home)).toBe("active")
  })

  test.skipIf(noPermissionBits)(
    "#given an active store whose folder this user cannot search (chmod 000) #then it is unreadable and still OmO's keychain, never inactive or the login keychain (#17315)",
    () => {
      const { home, root } = storeHome("active")
      lock(root)
      expect(dedicatedStoreState(home)).toBe("unreadable")
      expect(storeOf(dedicatedStoreState(home))).toBe("omo")
    },
  )

  test.skipIf(noPermissionBits)(
    "#given a store whose parent folder this user cannot search #then it is unreadable, never absent (#17315)",
    () => {
      const { home, root } = storeHome("active")
      lock(dirname(root))
      expect(dedicatedStoreState(home)).toBe("unreadable")
    },
  )
})
