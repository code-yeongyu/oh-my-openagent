import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GIT_TEST_TIMEOUT } from "../engine/engine-harness.test-support.ts"
import { removeWorldStateDirs } from "../recovery/testing/world.test-support.ts"
import { twoMembers } from "./testing/two-members.test-support.ts"

// Cross-OS memory sync (#11029): the batch format is the same bytes on every OS, so what differs between a Windows
// and a macOS device is how each file system holds the names a peer sends. These cases run the production engine
// on two devices; on the Windows and macOS CI legs the landing side is that OS's file system.

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
afterAll(removeWorldStateDirs)

const memory = (body: string) => `---\ndescription: cross-os\n---\n${body}\n`
const names = async (dir: string) =>
  (await readdir(dir)).filter((name) => name !== ".git" && name !== ".gitkeep").sort()

type Member = Awaited<ReturnType<typeof twoMembers>>[0]
const exchange = async (a: Member, b: Member) => {
  for (let round = 0; round < 2; round++) {
    await a.sync.engine.runCycle()
    await b.sync.engine.runCycle()
  }
}

async function caseSensitiveFileSystem(): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "omo-case-probe-"))
  try {
    await writeFile(join(dir, "Probe"), "")
    return await readFile(join(dir, "probe")).then(
      () => false,
      () => true,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// A case-insensitive file system (macOS, Windows) cannot hold both spellings in one directory; that pairing has its own
// defined outcome, tracked separately.
const holdsBothSpellings = await caseSensitiveFileSystem()

test(
  "#given a file named in NFD on either device (as macOS apps write it) #when the devices sync #then the peer holds it under its NFC spelling with the same bytes, and the writer keeps its own spelling",
  async () => {
    const [a, b] = await twoMembers("acct-cross-os-nfd", cleanup)
    const fromA = "cafe\u0301.md"
    const fromB = "re\u0301sume\u0301.md"
    await writeFile(join(a.repo, fromA), memory("written on a"))
    await writeFile(join(b.repo, fromB), memory("written on b"))

    await exchange(a, b)

    expect(await readFile(join(b.repo, fromA.normalize("NFC")), "utf8")).toBe(memory("written on a"))
    expect(await readFile(join(a.repo, fromB.normalize("NFC")), "utf8")).toBe(memory("written on b"))
    expect(await readFile(join(a.repo, fromA), "utf8")).toBe(memory("written on a"))
    expect(await readFile(join(b.repo, fromB), "utf8")).toBe(memory("written on b"))
    expect(await a.sync.status()).toMatchObject({ kind: "synced" })
    expect(await b.sync.status()).toMatchObject({ kind: "synced" })
  },
  GIT_TEST_TIMEOUT * 2,
)

test.skipIf(!holdsBothSpellings)(
  "#given two devices on case-sensitive file systems that each create one spelling of a name #when they sync #then both files reach both devices with their own bytes",
  async () => {
    const [a, b] = await twoMembers("acct-cross-os-case", cleanup)
    await writeFile(join(a.repo, "Plan.md"), memory("upper case, written on a"))
    await writeFile(join(b.repo, "plan.md"), memory("lower case, written on b"))

    await exchange(a, b)

    for (const device of [a, b]) {
      expect(await names(device.repo)).toEqual(["Plan.md", "plan.md"])
      expect(await readFile(join(device.repo, "Plan.md"), "utf8")).toBe(memory("upper case, written on a"))
      expect(await readFile(join(device.repo, "plan.md"), "utf8")).toBe(memory("lower case, written on b"))
    }
  },
  GIT_TEST_TIMEOUT * 2,
)
