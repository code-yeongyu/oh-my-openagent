/// <reference types="bun-types" />

import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createSessionArming, createUltraworkComponent } from "./index"
import { createTestContext } from "./ultrawork.test-support"

const NOTICE_TYPE = "omo-ultrawork:notepad-notice"

type Entry = Record<string, unknown> & { readonly id: string; readonly parentId: string | null }

// A host session, as senpi keeps it: a tree of entries with a leaf. getFullBranch() walks the leaf's whole persisted
// path to the root, getBranch() answers only that path's latest compaction window (senpi#3519), and getEntries()
// returns every branch in append order.
function hostSession(
  id: string,
  methods: readonly ("getFullBranch" | "getBranch" | "getEntries")[] = ["getFullBranch", "getBranch", "getEntries"],
) {
  const entries: Entry[] = []
  let leaf: string | null = null
  const append = (body: Record<string, unknown>): string => {
    const entry: Entry = { ...body, id: `e${entries.length}`, parentId: leaf }
    entries.push(entry)
    leaf = entry.id
    return entry.id
  }
  const fullBranch = (): Entry[] => {
    const path: Entry[] = []
    for (let at = leaf; at !== null;) {
      const entry = entries.find((e) => e.id === at)
      if (entry === undefined) break
      path.unshift(entry)
      at = entry.parentId
    }
    return path
  }
  const toolTurn = (callId: string, name: string, args: Record<string, unknown>, output: string) => {
    append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }] },
    })
    append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: name,
        isError: false,
        content: [{ type: "text", text: output }],
      },
    })
  }
  const all = {
    getFullBranch: async () => fullBranch(),
    getBranch: async () => {
      const path = fullBranch()
      return path.slice(path.findLastIndex((e) => e["type"] === "compaction") + 1)
    },
    getEntries: async () => [...entries],
  }
  return {
    // The directive's notepad creation: mktemp run through eval -> tool.bash, printing the new path.
    printed(path: string): string {
      toolTurn(
        `call-${entries.length}`,
        "eval",
        { language: "js", code: 'await tool.bash({ command: "mktemp -t ulw-$(date +%Y%m%d-%H%M%S).XXXXXX.md" })' },
        `notepad: ${path}\n`,
      )
      return leaf as string
    },
    // Any other tool whose output happens to contain a notepad-shaped path (a bug report, a log, another session's file).
    readOutput(path: string) {
      toolTurn(
        `call-${entries.length}`,
        "read",
        { path: "/tmp/bug-report.md" },
        `See the stale notepad ${path} from that run.\n`,
      )
    },
    compacted() {
      append({ type: "compaction", summary: "Work in progress; no file paths kept." })
    },
    navigate(entryId: string | null) {
      leaf = entryId
    },
    ctx: {
      sessionManager: {
        getSessionId: () => id,
        ...Object.fromEntries(methods.map((name) => [name, all[name]])),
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

  it("#given the session created notepad A #when another tool's output later prints path B #then the notice still restores A", async () => {
    const session = hostSession("s-other-tool")
    const pi = await register()
    session.printed(pathA)
    session.readOutput(pathB)

    await compact(pi, session)

    const [notice] = notices(pi)
    expect(notice).toContain(`notepad is ${pathA} `)
    expect(notice).not.toContain(pathB)
  })

  it("#given a session that never created a notepad #when a tool's output prints a notepad path #then no notice is sent", async () => {
    const session = hostSession("s-read-only")
    const pi = await register()
    session.readOutput(pathB)

    await compact(pi, session)

    expect(notices(pi)).toHaveLength(0)
  })

  it("#given notepad B was created on a branch the session navigated away from #when the selected branch compacts #then only that branch's notepad is restored", async () => {
    const session = hostSession("s-tree")
    const pi = await register()
    const branchA = session.printed(pathA)
    session.navigate(null)
    session.printed(pathB)

    session.navigate(branchA)
    await compact(pi, session)
    session.navigate(null)
    await compact(pi, session)

    const sent = notices(pi)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(`notepad is ${pathA} `)
    expect(sent[0]).not.toContain(pathB)
  })

  it("#given a host without a branch reader #when it compacts #then the all-branch history is never read for a notepad", async () => {
    const session = hostSession("s-entries-only", ["getEntries"])
    const pi = await register()
    session.printed(pathB)

    await compact(pi, session)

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
