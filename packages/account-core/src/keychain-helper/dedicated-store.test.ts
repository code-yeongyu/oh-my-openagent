import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { storeOf } from "../calls/store"
import { deniedLookup, unreadableStore } from "./dedicated-permission.test-support"
import { dedicatedStoreRoot, dedicatedStoreState } from "./dedicated-store"

const homes: string[] = []

afterEach(() => {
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

describe("where the sign-in lives, read from OmO's keychain folder (#13116)", () => {
  test("#given no folder, a folder without the marker, and one with it #then absent, inactive and active", () => {
    expect(dedicatedStoreState(storeHome("absent").home)).toBe("absent")
    expect(dedicatedStoreState(storeHome("inactive").home)).toBe("inactive")
    expect(dedicatedStoreState(storeHome("active").home)).toBe("active")
  })

  test("#given an active store whose folder this user cannot search #then it is unreadable and still OmO's keychain, never inactive or the login keychain (#17315)", () => {
    const state = unreadableStore("store")
    expect(state()).toBe("unreadable")
    expect(storeOf(state())).toBe("omo")
  })

  test("#given a store whose parent folder this user cannot search #then it is unreadable, never absent (#17315)", () => {
    const state = unreadableStore("parent")
    expect(state()).toBe("unreadable")
  })

  test("#given EACCES at the folder or marker #when access returns #then the next check sees the original active store (#17315)", () => {
    const { home, root } = storeHome("active")
    expect(deniedLookup(home, root)).toBe("unreadable")
    expect(deniedLookup(home, join(root, "active"))).toBe("unreadable")
    expect(dedicatedStoreState(home)).toBe("active")
  })
})
