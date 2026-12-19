import { createHash } from "node:crypto"
import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  test("#given the same unchanged source #when it is pinned twice #then one copy is reused; a changed source gets a new one", async () => {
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
    if (first.kind === "pinned") {
      const digest = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 32)
      expect(first.path).toBe(join(pins, `${digest}-omo-keychain`))
    }

    writeFileSync(source, "signed helper, new build")
    const third = await pinVerifiedCopy(source, alwaysValid, pins)
    expect(third.kind === "pinned" && first.kind === "pinned" && third.path !== first.path).toBe(true)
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
    chmodSync(first.path, 0o700)
    writeFileSync(first.path, "tampered")
    chmodSync(first.path, 0o500)
    const matchesSource = async (path: string) =>
      readFileSync(path, "utf8") === "signed helper" ? ("valid" as const) : ("invalid" as const)
    const second = await pinVerifiedCopy(source, matchesSource, pins)
    expect(second).toEqual({ kind: "pinned", path: first.path })
    expect(readFileSync(first.path, "utf8")).toBe("signed helper")
  })

  test.skipIf(!posixPermissions)(
    "#given TMPDIR points at a shared directory #when pinning with no explicit directory #then the copy stays outside TMPDIR at a fixed path",
    async () => {
      const root = tempRoot()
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
        expect(pinned.path).toBe(join(root, ".omo", "keychain-helper", "omo-keychain"))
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
    const source = join(root, "omo-keychain")
    const pins = join("/tmp", `helper-pin-parent-owned-${process.pid}`)
    mkdirSync(pins, { mode: 0o700 })
    roots.push(pins)
    writeFileSync(source, "signed helper")
    // /tmp is intentionally root-owned on hosted and local POSIX runners. This is a genuine
    // foreign-parent case and does not require the test process itself to be root.
    expect((await pinVerifiedCopy(source, alwaysValid, pins)).kind).toBe("unavailable")
  })

  test.skipIf(!posixPermissions)("replaces a target symlink itself and leaves a regular private helper", async () => {
    const root = tempRoot()
    const source = join(root, "omo-keychain")
    const home = join(root, "home")
    const pins = join(home, ".omo", "keychain-helper")
    const other = join(root, "other")
    mkdirSync(pins, { recursive: true, mode: 0o700 })
    writeFileSync(other, "do not replace")
    symlinkSync(other, join(pins, "omo-keychain"))
    writeFileSync(source, "signed helper")
    const previous = process.env.HOME
    process.env.HOME = home
    try {
      const result = await pinVerifiedCopy(source, alwaysValid)
      expect(result.kind).toBe("pinned")
      expect(lstatSync(join(pins, "omo-keychain")).isFile()).toBe(true)
      expect(lstatSync(join(pins, "omo-keychain")).mode & 0o777).toBe(0o500)
      expect(readFileSync(other, "utf8")).toBe("do not replace")
    } finally {
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
    }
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
