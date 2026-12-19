import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveHelperAccess } from "./access"
import { pinVerifiedCopy } from "./pin"
import { processSignatureChecker } from "./signature"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "helper-pin-"))
  roots.push(root)
  return root
}
const alwaysValid = async () => "valid" as const
// POSIX directory modes and TMPDIR are what these cases exercise; Windows has neither (a read-only directory stays
// writable and os.tmpdir() reads TEMP), and the pinned keychain helper only ever runs on macOS.
const posixPermissions = process.platform !== "win32"
describe("pinned helper copies (#11586 review LOWs)", () => {
  test("#given the same unchanged source #when it is pinned twice #then one copy is reused; a changed source atomically replaces it at the same path", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(source, "signed helper")
    const first = await pinVerifiedCopy(source, alwaysValid, pins)
    const second = await pinVerifiedCopy(source, alwaysValid, pins)
    expect(first.kind).toBe("pinned")
    expect(second).toEqual(first)
    expect(readdirSync(pins)).toHaveLength(1)
    const target = join(pins, "omo-keychain")
    expect(first).toEqual({ kind: "pinned", path: target })
    const original = lstatSync(target)
    if (posixPermissions) expect(original.mode & 0o777).toBe(0o500)
    else expect(original.mode & 0o200).toBe(0o200)
    writeFileSync(source, "signed helper, new build")
    const third = await pinVerifiedCopy(source, alwaysValid, pins)
    expect(third).toEqual(first)
    expect(readFileSync(target, "utf8")).toBe("signed helper, new build")
    expect(readdirSync(pins)).toEqual(["omo-keychain"])
    if (posixPermissions) expect(lstatSync(target).ino).not.toBe(original.ino)
  })

  test.skipIf(!posixPermissions)(
    "#given a pin directory that cannot be written #when pinning #then the copy failure is a typed unavailable",
    async () => {
      const root = tempRoot()
      const source = join(root, "omo-keychain")
      const pins = join(root, "pins")
      mkdirSync(pins, { mode: 0o500 })
      writeFileSync(source, "signed helper")
      const result = await pinVerifiedCopy(source, alwaysValid, pins)
      chmodSync(pins, 0o700)
      expect(result.kind).toBe("unavailable")
    },
  )

  test("#given a pinned copy whose bytes no longer verify #when pinning again #then that same path is replaced from the source", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(source, "signed helper")
    const first = await pinVerifiedCopy(source, alwaysValid, pins)
    if (first.kind !== "pinned") throw new Error(`expected pinned, got ${first.kind}`)
    const installedMode = lstatSync(first.path).mode & 0o777
    chmodSync(first.path, 0o700)
    writeFileSync(first.path, "tampered")
    chmodSync(first.path, installedMode)
    const matchesSource = async (path: string) =>
      readFileSync(path, "utf8") === "signed helper" ? ("valid" as const) : ("invalid" as const)
    const second = await pinVerifiedCopy(source, matchesSource, pins)
    expect(second).toEqual({ kind: "pinned", path: first.path })
    expect(readFileSync(first.path, "utf8")).toBe("signed helper")
  })

  test.skipIf(!posixPermissions)(
    "#given TMPDIR points at a shared directory #when pinning with no explicit directory #then the copy stays outside TMPDIR at a fixed path",
    async () => {
      // A real HOME is outside the OS temp directory, including on Linux runners where that is /tmp.
      const root = mkdtempSync(join(process.cwd(), ".omo-pin-home-"))
      roots.push(root)
      const source = join(root, "omo-keychain")
      writeFileSync(source, "signed helper, tmpdir case")
      const custom = join(root, "custom-tmp")
      mkdirSync(custom)
      const previous = process.env.TMPDIR
      const previousHome = process.env.HOME
      const previousOmoHome = process.env.OMO_HOME
      process.env.TMPDIR = custom
      process.env.HOME = root
      try {
        delete process.env.OMO_HOME
        const pinned = await pinVerifiedCopy(source, alwaysValid)
        const again = await pinVerifiedCopy(source, alwaysValid)
        expect(again).toEqual(pinned)
        if (pinned.kind !== "pinned") throw new Error(`expected pinned, got ${pinned.kind}`)
        expect(pinned.path).toBe(join(root, "Library", "Application Support", "omo", "keychain-helper", "omo-keychain"))
        expect(pinned.path.startsWith(custom)).toBe(false)
      } finally {
        if (previous === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previous
        if (previousHome === undefined) delete process.env.HOME
        else process.env.HOME = previousHome
        if (previousOmoHome === undefined) delete process.env.OMO_HOME
        else process.env.OMO_HOME = previousOmoHome
      }
    },
  )

  test.skipIf(!posixPermissions)("rejects a keychain-helper directory symlink", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const real = join(root, "real")
    const pins = join(root, "pins")
    mkdirSync(real, { mode: 0o700 })
    symlinkSync(real, pins)
    writeFileSync(source, "signed helper")
    const result = await pinVerifiedCopy(source, alwaysValid, pins)
    expect(result.kind).toBe("unavailable")
  })

  test.skipIf(!posixPermissions)("rejects an open or foreign-owned keychain-helper directory", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o755 })
    writeFileSync(source, "signed helper")
    expect((await pinVerifiedCopy(source, alwaysValid, pins)).kind).toBe("unavailable")
    if ((process.getuid?.() ?? 0) === 0) {
      chmodSync(pins, 0o700)
      chownSync(pins, 1, 1)
      expect((await pinVerifiedCopy(source, alwaysValid, pins)).kind).toBe("unavailable")
    } else {
      chmodSync(pins, 0o700)
      // chown is intentionally not used in the test; a non-root runner cannot manufacture a foreign owner safely.
      expect(lstatSync(pins).uid).toBe(process.getuid?.())
    }
  })

  test.skipIf(!posixPermissions)("rejects a helper directory whose parent is owned by another uid", async () => {
    const root = tempRoot()
    const parent = process.getuid?.() === 0 ? join(root, "foreign") : "/usr"
    if (parent !== "/usr") {
      mkdirSync(parent, { mode: 0o700 })
      chownSync(parent, 1, 1)
    }
    // A real foreign parent, not just a world-writable directory. Refusal precedes lookup of the nonexistent child.
    expect(lstatSync(parent).uid).not.toBe(process.getuid?.())
    expect(await pinVerifiedCopy(join(root, "source"), alwaysValid, join(parent, "no-helper-directory"))).toMatchObject(
      {
        kind: "unavailable",
        reason: expect.stringContaining("helper parent"),
      },
    )
  })

  test.skipIf(!posixPermissions)(
    "a home alias into temporary storage fails before creating any directory",
    async () => {
      const home = mkdtempSync(join(process.cwd(), ".omo-pin-alias-"))
      roots.push(home)
      const temp = tempRoot()
      const alias = join(home, "alias")
      symlinkSync(temp, alias)
      const previous = process.env.OMO_HOME
      const previousTemp = process.env.TMPDIR
      process.env.TMPDIR = realpathSync(temp)
      process.env.OMO_HOME = join(alias, "not-created")
      try {
        expect(await pinVerifiedCopy(join(home, "unused"), alwaysValid)).toMatchObject({
          kind: "unavailable",
          reason: expect.stringContaining("temporary directory"),
        })
        expect(existsSync(join(temp, "not-created"))).toBe(false)
      } finally {
        if (previous === undefined) delete process.env.OMO_HOME
        else process.env.OMO_HOME = previous
        if (previousTemp === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previousTemp
      }
    },
  )

  test.skipIf(!posixPermissions)("pinning rechecks permissions after installing the verified file", async () => {
    const root = tempRoot()
    const source = join(root, "source")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(source, "test helper")
    const result = await pinVerifiedCopy(
      source,
      async () => {
        chmodSync(pins, 0o755)
        return "valid"
      },
      pins,
    )
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("helper directory") })
  })

  test.skipIf(!posixPermissions)("refuses a target symlink without modifying its referent", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const pins = join(root, "pins")
    const other = join(root, "other")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(other, "do not replace")
    symlinkSync(other, join(pins, "omo-keychain"))
    writeFileSync(source, "signed helper")
    expect(await pinVerifiedCopy(source, alwaysValid, pins)).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("file"),
    })
    expect(readFileSync(other, "utf8")).toBe("do not replace")
  })

  test("a failed upgrade never removes the verified previous build", async () => {
    const root = tempRoot()
    const source = join(root, "source")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(source, "original")
    expect((await pinVerifiedCopy(source, alwaysValid, pins)).kind).toBe("pinned")
    writeFileSync(source, "invalid")
    expect(await pinVerifiedCopy(source, async () => "invalid", pins)).toEqual({ kind: "invalid" })
    expect(readdirSync(pins)).toEqual(["omo-keychain"])
    expect(readFileSync(join(pins, "omo-keychain"), "utf8")).toBe("original")
  })

  test.skipIf(!posixPermissions)("rejects OMO_HOME rooted in TMPDIR", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    writeFileSync(source, "signed helper")
    const previous = process.env.OMO_HOME
    process.env.OMO_HOME = join(tmpdir(), "omo-home-under-tmp")
    try {
      expect((await pinVerifiedCopy(source, alwaysValid)).kind).toBe("unavailable")
    } finally {
      if (previous === undefined) delete process.env.OMO_HOME
      else process.env.OMO_HOME = previous
    }
  })

  test.skipIf(!posixPermissions)("rejects OMO_HOME through macOS /private/tmp alias", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    writeFileSync(source, "signed helper")
    const previous = process.env.OMO_HOME
    process.env.OMO_HOME = join("/private/tmp", "omo-home-under-tmp")
    try {
      expect((await pinVerifiedCopy(source, alwaysValid)).kind).toBe("unavailable")
    } finally {
      if (previous === undefined) delete process.env.OMO_HOME
      else process.env.OMO_HOME = previous
    }
  })

  test("#given a signature check that throws #when pinning #then a typed unavailable, no copy left behind, and the next attempt runs again", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const pins = join(root, "pins")
    mkdirSync(pins, { mode: 0o700 })
    writeFileSync(source, "signed helper, throwing checker case")
    const throwing = async (): Promise<"valid"> => {
      throw new Error("checker crashed")
    }
    expect(await pinVerifiedCopy(source, throwing, pins)).toEqual({
      kind: "unavailable",
      reason: "checker crashed",
    })
    expect(readdirSync(pins)).toEqual([])
    expect((await pinVerifiedCopy(source, alwaysValid, pins)).kind).toBe("pinned")
  })

  test("#given a source that vanishes before the copy #when resolving #then a typed unavailable result, never a rejection", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    writeFileSync(source, "signed helper")
    const access = await resolveHelperAccess([source], {
      port: "a test port",
      verify: alwaysValid,
      spawn: () => {
        throw new Error("this test never spawns the helper")
      },
      pin: (from, verify) => {
        rmSync(from)
        return pinVerifiedCopy(from, verify, root)
      },
    })
    expect(access.kind).toBe("unavailable")
  })
})

describe.skipIf(process.platform !== "darwin")("the per-process signature checker (#11586 review LOW 1)", () => {
  test("#given two calls #when the checker is requested #then it is one shared instance", () => {
    expect(processSignatureChecker()).toBe(processSignatureChecker())
  })
})
