import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pinVerifiedCopy } from "./pin"
import { createHarness, type Harness } from "../../../omo-native/test/keychain-helper.test-support"

const valid = async () => "valid" as const
const roots: string[] = []

describe.skipIf(process.platform !== "darwin")("real macOS keychain helper upgrade boundary (#17302/#17021)", () => {
  let harness: Harness
  let home: string
  let source: string

  beforeEach(async () => {
    harness = await createHarness()
    home = mkdtempSync(join(tmpdir(), "omo-account-macos-home-"))
    roots.push(home)
    source = join(harness.dir, "omo-keychain-source")
    writeFileSync(source, readFileSync(harness.helper))
  })

  afterEach(async () => {
    await harness.dispose()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  test("sign-in survives replacing the helper binary and account show reads the same item", async () => {
    const previousHome = process.env.HOME
    process.env.HOME = home
    try {
      const first = await pinVerifiedCopy(source, valid)
      expect(first.kind).toBe("pinned")
      if (first.kind !== "pinned") return
      const written = await harness.run(
        { v: 1, verb: "write", account: "a".repeat(64), value: "signed-in" },
        { binary: first.path },
      )
      expect(written.reply).toMatchObject({ ok: true })
      const replacement = await harness.buildFlavor("omo-keychain-replacement", { flavor: "test" })
      copyFileSync(replacement, source)
      const second = await pinVerifiedCopy(source, valid)
      expect(second.kind).toBe("pinned")
      if (second.kind !== "pinned") return
      const read = await harness.run({ v: 1, verb: "read", account: "a".repeat(64) }, { binary: second.path })
      expect(read.reply).toMatchObject({ ok: true, value: "signed-in" })
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })

  test("unset or shared TMPDIR never receives the pinned helper", async () => {
    const shared = mkdtempSync(join(tmpdir(), "omo-shared-tmp-"))
    roots.push(shared)
    const previousHome = process.env.HOME
    const previousTmp = process.env.TMPDIR
    process.env.HOME = home
    process.env.TMPDIR = shared
    try {
      const before = readdirSync(shared)
      const result = await pinVerifiedCopy(source, valid)
      expect(result.kind).toBe("pinned")
      expect(readdirSync(shared)).toEqual(before)
      if (result.kind === "pinned") {
        expect(result.path).toBe(join(home, "Library", "Application Support", "omo", "keychain-helper", "omo-keychain"))
        expect(existsSync(result.path)).toBe(true)
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
    }
  })

  test("an unset TMPDIR still uses the fixed helper path", async () => {
    const previousHome = process.env.HOME
    const previousTmp = process.env.TMPDIR
    process.env.HOME = home
    delete process.env.TMPDIR
    try {
      const result = await pinVerifiedCopy(source, valid)
      expect(result.kind).toBe("pinned")
      if (result.kind === "pinned")
        expect(result.path).toBe(join(home, "Library", "Application Support", "omo", "keychain-helper", "omo-keychain"))
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
    }
  })
})
