import { afterAll, afterEach, expect, test } from "bun:test"
import { readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { KeptBackFile } from "../engine/kept-back-copy.ts"
import { removeWorldStateDirs } from "../recovery/testing/world.test-support.ts"
import { twoMembers } from "./testing/two-members.test-support.ts"

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
afterAll(removeWorldStateDirs)

const MEMORY = "---\ndescription: x\n---\nbody\n"
/** Names this device can hold but a Windows peer cannot, so capture keeps each one back (#15912). */
const KEPT: KeptBackFile[] = [
  { path: "CON.md", rule: "reserved-device-name" },
  { path: "colon:name.md", rule: "reserved-character" },
  { path: "trailing.md.", rule: "trailing-dot-or-space" },
]

// Windows cannot create these names at all, so there is nothing for capture to keep back there.
test.skipIf(process.platform === "win32")(
  "a file kept back by a name another device cannot hold shows in status until it is renamed, never as synced",
  async () => {
    const [a, b] = await twoMembers("acct-kept-back", cleanup)
    for (const { path } of KEPT) await writeFile(join(a.repo, path), MEMORY)
    await writeFile(join(a.repo, "note.md"), MEMORY)
    await a.sync.engine.runCycle()
    await b.sync.engine.runCycle()

    expect(await readFile(join(b.repo, "note.md"), "utf8")).toBe(MEMORY)
    const statusA = await a.sync.status()
    if (statusA.kind !== "kept_back") throw new Error(`device A shows ${statusA.kind}, not kept_back`)
    expect(statusA.files).toEqual(KEPT)
    expect(statusA.at).not.toBeNull()
    expect(statusA.since).toBeLessThanOrEqual(statusA.at ?? -1)
    expect(await b.sync.status()).toMatchObject({ kind: "synced" })

    const since = statusA.since
    await a.sync.engine.runCycle()
    expect(await a.sync.status()).toMatchObject({ kind: "kept_back", since })
    for (const [i, { path }] of KEPT.entries()) await rename(join(a.repo, path), join(a.repo, `renamed-${i}.md`))
    await a.sync.engine.runCycle()
    await b.sync.engine.runCycle()
    expect(await a.sync.status()).toMatchObject({ kind: "synced" })
    expect((await readdir(b.repo)).filter((name) => name.startsWith("renamed-")).sort()).toEqual([
      "renamed-0.md",
      "renamed-1.md",
      "renamed-2.md",
    ])
  },
)

// Windows and macOS file systems fold the two spellings to one file, so only a byte-preserving one can hold both.
test.skipIf(process.platform === "win32" || process.platform === "darwin")(
  "two files whose names normalize to one key are each listed by their own spelling, never as one entry",
  async () => {
    const [a] = await twoMembers("acct-kept-back-fold", cleanup)
    const composed = "caf\u00e9.md"
    const decomposed = "cafe\u0301.md"
    await writeFile(join(a.repo, composed), MEMORY)
    await writeFile(join(a.repo, decomposed), MEMORY)
    await a.sync.engine.runCycle()

    const status = await a.sync.status()
    if (status.kind !== "kept_back") throw new Error(`device A shows ${status.kind}, not kept_back`)
    expect(status.files.map(({ path }) => path).sort()).toEqual([composed, decomposed].sort())
    expect(status.files.every(({ rule }) => rule === "ambiguous-normalization")).toBe(true)
  },
)
