/// <reference types="bun-types" />

import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createSessionArming, createUltraworkComponent } from "./index"
import { createTestContext } from "./ultrawork.test-support"

const NOTICE_TYPE = "omo-ultrawork:notepad-notice"

// A host session, as senpi keeps it: getBranch() answers only the latest compaction window (senpi#3519), while
// getFullBranch() returns the whole persisted path.
function hostSession(id: string) {
  const entries: Record<string, unknown>[] = []
  return {
    entries,
    printed(path: string) {
      entries.push({
        type: "message",
        message: {
          role: "toolResult",
          toolName: "eval",
          isError: false,
          content: [{ type: "text", text: `notepad: ${path}\n` }],
        },
      })
    },
    compacted() {
      entries.push({ type: "compaction", summary: "Work in progress; no file paths kept." })
    },
    ctx: {
      sessionManager: {
        getSessionId: () => id,
        getBranch: async () => entries.slice(entries.findLastIndex((e) => e["type"] === "compaction") + 1),
        getFullBranch: async () => entries,
      },
    },
  }
}

async function register(): Promise<FakeExtensionAPI> {
  const pi = new FakeExtensionAPI()
  await createUltraworkComponent(createSessionArming()).register(pi, createTestContext(pi))
  return pi
}

async function compact(pi: FakeExtensionAPI, session: ReturnType<typeof hostSession>, accepted = true) {
  session.compacted()
  await pi.dispatch("session_compact", { type: "session_compact", accepted }, session.ctx)
}

function notices(pi: FakeExtensionAPI): string[] {
  return pi.messages.filter((m) => m.message["customType"] === NOTICE_TYPE).map((m) => String(m.message["content"]))
}

describe("omo-senpi ultrawork notepad path across compaction (senpi#8800)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ulw-notepad-test-"))
  const pathA = join(dir, "ulw-20261216-101500.Ab12Cd.md")
  const pathB = join(dir, "ulw-20261216-101501.Zz98Yy.md")
  writeFileSync(pathA, "# Ultrawork Notepad\n")
  writeFileSync(pathB, "# Ultrawork Notepad\n")
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("#given a notepad printed by mktemp #when the session compacts twice with no path in any summary #then each notice names that exact path", async () => {
    const session = hostSession("s-a")
    const pi = await register()
    session.printed(pathA)

    await compact(pi, session)
    await compact(pi, session)

    const sent = notices(pi)
    expect(sent).toHaveLength(2)
    for (const notice of sent) expect(notice).toContain(`notepad is ${pathA} `)
    for (const call of pi.messages) expect(call.message["display"]).toBe(false)
  })

  it("#given overlapping sessions in one process #when both compact #then each notice restores its own session's path", async () => {
    const a = hostSession("s-a")
    const b = hostSession("s-b")
    const pi = await register()
    a.printed(pathA)
    b.printed(pathB)

    await compact(pi, b)
    await compact(pi, a)

    const [first, second] = notices(pi)
    expect(first).toContain(pathB)
    expect(first).not.toContain(pathA)
    expect(second).toContain(pathA)
  })

  it("#given a component freshly loaded on a resumed session #when it compacts #then the branch still supplies the path", async () => {
    const session = hostSession("s-resume")
    session.printed(pathA)
    await compact(await register(), session)

    const reloaded = await register()
    await compact(reloaded, session)

    expect(notices(reloaded)).toEqual([expect.stringContaining(`notepad is ${pathA} `)])
  })

  it("#given the recorded notepad was deleted #when the session compacts #then the notice says it is stale and offers no other file", async () => {
    const gone = join(dir, "ulw-20261216-101502.Qq11Ww.md")
    const session = hostSession("s-gone")
    const pi = await register()
    session.printed(gone)

    await compact(pi, session)

    const [notice] = notices(pi)
    expect(notice).toContain(`notepad was ${gone}, but that file no longer exists`)
    expect(notice).not.toContain(pathA)
  })

  it("#given a rejected compaction or a session that never made a notepad #then no notice is sent", async () => {
    const session = hostSession("s-none")
    const pi = await register()
    await compact(pi, session)
    session.printed(pathA)
    await compact(pi, session, false)
    expect(notices(pi)).toHaveLength(0)
  })

  it("#given macOS mktemp output (template kept, suffix appended) or a Windows path #then the notice names the full path", async () => {
    for (const path of [
      "/var/folders/xy/T/ulw-20261216-101500.XXXXXX.md.k3J9aB2c",
      "C:\\Users\\me\\AppData\\Local\\Temp\\ulw-20261216-101500.Ab12Cd.md",
    ]) {
      const session = hostSession(`s-${path.length}`)
      const pi = await register()
      session.printed(path)
      await compact(pi, session)
      expect(notices(pi)).toEqual([expect.stringContaining(`notepad was ${path}, but`)])
    }
  })
})
