/// <reference types="bun-types" />

import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createSessionArming, createUltraworkComponent } from "./index"
import { createTestContext } from "./ultrawork.test-support"

const NOTICE_TYPE = "omo-ultrawork:notepad-notice"

// A host session: appendEntry writes custom entries onto the branch that getBranch reads back, like senpi's session file.
function hostSession(id: string, entries: Record<string, unknown>[] = []) {
  return {
    entries,
    ctx: { sessionManager: { getSessionId: () => id, getBranch: async () => entries } },
  }
}

async function registerWithHost(entries: Record<string, unknown>[]): Promise<FakeExtensionAPI> {
  const pi = new FakeExtensionAPI()
  Object.assign(pi, {
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  })
  await createUltraworkComponent(createSessionArming()).register(pi, createTestContext(pi))
  return pi
}

function mktempOutput(path: string) {
  return { type: "tool_result", toolName: "bash", isError: false, content: [{ type: "text", text: `NOTE=${path}\n` }] }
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
    const pi = await registerWithHost(session.entries)
    await pi.dispatch("tool_result", mktempOutput(pathA), session.ctx)

    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, session.ctx)
    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, session.ctx)

    const sent = notices(pi)
    expect(sent).toHaveLength(2)
    for (const notice of sent) expect(notice).toContain(`notepad is ${pathA} `)
    for (const call of pi.messages) expect(call.message["display"]).toBe(false)
  })

  it("#given overlapping sessions in one process #when both compact #then each notice restores its own session's path", async () => {
    const a = hostSession("s-a")
    const b = hostSession("s-b")
    const pi = await registerWithHost([])
    await pi.dispatch("tool_result", mktempOutput(pathA), a.ctx)
    await pi.dispatch("tool_result", mktempOutput(pathB), b.ctx)

    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, b.ctx)
    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, a.ctx)

    expect(notices(pi)).toEqual([expect.stringContaining(pathB), expect.stringContaining(pathA)])
    expect(notices(pi)[0]).not.toContain(pathA)
  })

  it("#given a resumed session whose component never saw the tool result #when it compacts #then the persisted entry supplies the path", async () => {
    const session = hostSession("s-resume")
    const first = await registerWithHost(session.entries)
    await first.dispatch("tool_result", mktempOutput(pathA), session.ctx)

    const reloaded = await registerWithHost(session.entries)
    await reloaded.dispatch("session_compact", { type: "session_compact", accepted: true }, session.ctx)

    expect(notices(reloaded)).toEqual([expect.stringContaining(`notepad is ${pathA} `)])
  })

  it("#given the recorded notepad was deleted #when the session compacts #then the notice says it is stale and offers no other file", async () => {
    const gone = join(dir, "ulw-20261216-101502.Qq11Ww.md")
    const session = hostSession("s-gone")
    const pi = await registerWithHost(session.entries)
    await pi.dispatch("tool_result", mktempOutput(gone), session.ctx)

    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, session.ctx)

    const [notice] = notices(pi)
    expect(notice).toContain(`notepad was ${gone}, but that file no longer exists`)
    expect(notice).not.toContain(pathA)
  })

  it("#given a rejected compaction or a session that never made a notepad #then no notice is sent", async () => {
    const session = hostSession("s-none")
    const pi = await registerWithHost(session.entries)
    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, session.ctx)
    await pi.dispatch("tool_result", mktempOutput(pathA), session.ctx)
    await pi.dispatch("session_compact", { type: "session_compact", accepted: false }, session.ctx)
    expect(notices(pi)).toHaveLength(0)
  })

  it("#given macOS mktemp output (template kept, suffix appended) or a Windows path #then the full path is recorded", async () => {
    for (const path of [
      "/var/folders/xy/T/ulw-20261216-101500.XXXXXX.md.k3J9aB2c",
      "C:\\Users\\me\\AppData\\Local\\Temp\\ulw-20261216-101500.Ab12Cd.md",
    ]) {
      const session = hostSession(`s-${path.length}`)
      const pi = await registerWithHost(session.entries)
      await pi.dispatch("tool_result", mktempOutput(path), session.ctx)
      expect(session.entries).toEqual([
        { type: "custom", customType: "omo-ultrawork:notepad", data: { version: 1, path } },
      ])
    }
  })
})
