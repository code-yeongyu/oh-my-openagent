// given / when / then
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SideFooterStatus,
  boundaryMessageIdOf,
  buildBtwSideCreateBody,
  footerSideLine,
  isSideSession,
  listSideSessionsForParent,
  parseBtwSideMeta,
  parseSideMeta,
  pickerOptionsForSideSessions,
  sessionIDOf,
  sessionUpdatedAtOf,
  shortSessionID,
  sideTitleFor,
  type BtwSideMeta,
} from "../src/tui/btw.tsx"

const META: BtwSideMeta = {
  version: 1,
  parent_session_id: "ses_parent123456789",
  boundary_message_id: "msg-boundary-1",
}

function sideSession(id: string, parentSessionID: string, updated: number, title?: string): Record<string, unknown> {
  return {
    id,
    ...(title !== undefined ? { title } : {}),
    time: { created: updated - 10, updated },
    metadata: {
      omo_btw_side: { version: 1, parent_session_id: parentSessionID, boundary_message_id: "msg-b" },
    },
  }
}

describe("parseSideMeta", () => {
  test("#given a session with canonical metadata #when parsed #then the v1 meta returns", () => {
    const session = { id: "ses_side1", metadata: { omo_btw_side: META } }
    expect(parseSideMeta(session)).toEqual(META)
    expect(parseBtwSideMeta(session)).toEqual(META)
    expect(isSideSession(session)).toBe(true)
  })

  test("#given tolerant shapes (direct meta, camelCase, JSON string, wrapped) #when parsed #then canonical meta returns", () => {
    expect(parseSideMeta({ ...META })).toEqual(META)
    expect(
      parseSideMeta({
        metadata: {
          omo_btw_side: {
            version: 1,
            parentSessionID: "ses_parent123456789",
            boundaryMessageID: "msg-boundary-1",
          },
        },
      }),
    ).toEqual(META)
    expect(parseSideMeta({ metadata: { omo_btw_side: JSON.stringify(META) } })).toEqual(META)
    expect(parseSideMeta({ data: { metadata: { omo_btw_side: META } } })).toEqual(META)
    expect(parseSideMeta({ info: { metadata: { omo_btw_side: META } } })).toEqual(META)
  })

  test("#given absent or malformed markers #when parsed #then undefined and not a side session", () => {
    const cases: unknown[] = [
      null,
      undefined,
      "ses_side1",
      [],
      {},
      { id: "ses_main", metadata: {} },
      { metadata: { omo_btw_side: { version: 2, parent_session_id: "ses_p", boundary_message_id: "m" } } },
      { metadata: { omo_btw_side: { version: "1", parent_session_id: "ses_p", boundary_message_id: "m" } } },
      { metadata: { omo_btw_side: { parent_session_id: "ses_p", boundary_message_id: "m" } } },
      { metadata: { omo_btw_side: { version: 1, boundary_message_id: "m" } } },
      { metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_p", boundary_message_id: 42 } } },
      { metadata: { omo_btw_side: "{not json" } },
      { metadata: { omo_btw_side: null } },
    ]
    for (const value of cases) {
      expect(parseSideMeta(value)).toBeUndefined()
      expect(isSideSession(value)).toBe(false)
    }
  })

  test("#given a marker without a boundary id #when parsed #then the parent still identifies the side", () => {
    const session = {
      metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_parent123456789" } },
    }
    expect(parseSideMeta(session)).toEqual({
      version: 1,
      parent_session_id: "ses_parent123456789",
      boundary_message_id: null,
    })
  })
})

describe("sideTitleFor", () => {
  test("#given a parent title #when titled #then the BTW prefix carries a collapsed 64-char summary", () => {
    expect(sideTitleFor("  My   big\n session  ")).toBe("BTW · My big session")
    const long = sideTitleFor("x".repeat(100))
    expect(long).toBe(`BTW · ${"x".repeat(64)}`)
    expect(long.length).toBe("BTW · ".length + 64)
  })

  test("#given no usable parent title #when titled #then the generic new-side title returns", () => {
    expect(sideTitleFor()).toBe("BTW · New side")
    expect(sideTitleFor("   ")).toBe("BTW · New side")
    expect(sideTitleFor(42)).toBe("BTW · New side")
    expect(sideTitleFor(null)).toBe("BTW · New side")
  })
})

describe("listSideSessionsForParent", () => {
  test("#given mixed sessions #when listed for a parent #then only its sides return, newest update first", () => {
    const sessions: unknown[] = [
      sideSession("ses_side-old", "ses_parentA", 100),
      { id: "ses_main", metadata: {} },
      sideSession("ses_other-parent", "ses_parentB", 999),
      sideSession("ses_side-new", "ses_parentA", 300, "BTW · Newest"),
      "junk",
      null,
      sideSession("ses_side-mid", "ses_parentA", 200),
      { id: "ses_side-no-time", metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_parentA", boundary_message_id: "m" } } },
    ]
    const sides = listSideSessionsForParent<Record<string, unknown>>(sessions, "ses_parentA")
    expect(sides.map((session) => session["id"])).toEqual([
      "ses_side-new",
      "ses_side-mid",
      "ses_side-old",
      "ses_side-no-time",
    ])
  })

  test("#given updatedAt shapes #when listed #then ordering reads tolerant timestamps and ties break by id", () => {
    const sessions = [
      { id: "ses_b", updatedAt: 50, metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_p", boundary_message_id: "m" } } },
      { id: "ses_a", updatedAt: 50, metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_p", boundary_message_id: "m" } } },
      { id: "ses_c", updated_at: 60, metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_p", boundary_message_id: "m" } } },
    ]
    const sides = listSideSessionsForParent<Record<string, unknown>>(sessions, "ses_p")
    expect(sides.map((session) => session["id"])).toEqual(["ses_c", "ses_a", "ses_b"])
  })

  test("#given junk inputs #when listed #then empty list and no throw", () => {
    expect(listSideSessionsForParent(null, "ses_p")).toEqual([])
    expect(listSideSessionsForParent(undefined, "ses_p")).toEqual([])
    expect(listSideSessionsForParent("sessions", "ses_p")).toEqual([])
    expect(listSideSessionsForParent([], "")).toEqual([])
    expect(listSideSessionsForParent([], null)).toEqual([])
  })

  test("#given sides #when picker options build #then values are session ids with footer descriptions", () => {
    const parent = "ses_parent123456789"
    const sessions = [
      sideSession("ses_side1-abcdef", parent, 10),
      sideSession("ses_side2-abcdef", parent, 20, "BTW · Second"),
    ]
    const options = pickerOptionsForSideSessions(sessions, parent)
    expect(options.map((option) => option.value)).toEqual(["ses_side2-abcdef", "ses_side1-abcdef"])
    expect(options[0]?.title).toBe("BTW · Second")
    expect(options[1]?.title).toContain("ses_side1-ab")
    expect(options[0]?.description).toBe("side of ses_parent12...")
  })
})

describe("boundaryMessageIdOf", () => {
  test("#given direct and info id shapes #when scanned #then the last message id wins", () => {
    expect(boundaryMessageIdOf([{ id: "msg-1" }, { id: "msg-2" }])).toBe("msg-2")
    expect(boundaryMessageIdOf([{ info: { id: "msg-1" } }, { id: "msg-2", info: { id: "msg-other" } }])).toBe("msg-2")
    expect(boundaryMessageIdOf([{ id: "msg-1" }, { info: { id: "msg-9" } }])).toBe("msg-9")
    expect(boundaryMessageIdOf([{ id: "msg-1" }, { messageID: "msg-7" }])).toBe("msg-7")
  })

  test("#given junk or empty shapes #when scanned #then empty string and no throw", () => {
    expect(boundaryMessageIdOf([])).toBe("")
    expect(boundaryMessageIdOf(null)).toBe("")
    expect(boundaryMessageIdOf(undefined)).toBe("")
    expect(boundaryMessageIdOf("messages")).toBe("")
    expect(boundaryMessageIdOf([null, {}, { id: "  " }, "junk"])).toBe("")
    expect(boundaryMessageIdOf([null, { id: "msg-1" }, {}])).toBe("msg-1")
  })
})

describe("footerSideLine and shortSessionID", () => {
  test("#given a side meta #when the footer line builds #then the short parent form renders", () => {
    expect(footerSideLine(META)).toBe("side of ses_parent12...")
    expect(footerSideLine({ metadata: { omo_btw_side: META } })).toBe("side of ses_parent12...")
    expect(footerSideLine({ version: 1, parent_session_id: "ses_short", boundary_message_id: "m" })).toBe("side of ses_short")
  })

  test("#given a non-side input #when the footer line builds #then empty string renders nothing", () => {
    expect(footerSideLine(null)).toBe("")
    expect(footerSideLine(undefined)).toBe("")
    expect(footerSideLine({ id: "ses_main" })).toBe("")
    expect(footerSideLine("side of x")).toBe("")
  })

  test("#given session ids #when shortened #then long ids truncate at 12 chars plus ellipsis", () => {
    expect(shortSessionID("ses_12345678")).toBe("ses_12345678")
    expect(shortSessionID("ses_parent123456789")).toBe("ses_parent12...")
    expect(shortSessionID("")).toBe("")
    expect(shortSessionID(undefined)).toBe("")
  })

  test("#given session likes #when ids and times read #then tolerant shapes win", () => {
    expect(sessionIDOf({ id: "ses_1" })).toBe("ses_1")
    expect(sessionIDOf({ sessionID: "ses_2" })).toBe("ses_2")
    expect(sessionIDOf({ data: { id: "ses_3" } })).toBe("ses_3")
    expect(sessionIDOf(null)).toBe("")
    expect(sessionUpdatedAtOf({ time: { updated: 42 } })).toBe(42)
    expect(sessionUpdatedAtOf({ updatedAt: 7 })).toBe(7)
    expect(sessionUpdatedAtOf({})).toBe(0)
  })
})

describe("buildBtwSideCreateBody", () => {
  test("#given parent, boundary, title, agent, and model #when built #then the create body carries metadata and inherits cleanly", () => {
    const body = buildBtwSideCreateBody({
      parentSessionID: "ses_parent123456789",
      boundaryMessageID: "msg-boundary-1",
      parentTitle: "Main work",
      agent: "build",
      model: { id: "model-1", providerID: "provider-1", variant: "high" },
    })
    expect(body).toEqual({
      title: "BTW · Main work",
      agent: "build",
      model: { id: "model-1", providerID: "provider-1", variant: "high" },
      metadata: {
        omo_btw_side: {
          version: 1,
          parent_session_id: "ses_parent123456789",
          boundary_message_id: "msg-boundary-1",
        },
      },
    })
    // Host parentID is dropped on purpose: a child session renders without
    // a prompt composer on host 2.5.1 (live smoke), so the side stays a
    // root session linked only by metadata.
    expect("parentID" in body).toBe(false)
  })

  test("#given malformed agent and model #when built #then inherited fields are omitted, never invented", () => {
    const body = buildBtwSideCreateBody({
      parentSessionID: "ses_parent123456789",
      boundaryMessageID: null,
      agent: "   ",
      model: { id: "model-1" },
    })
    expect(body.agent).toBeUndefined()
    expect(body.model).toBeUndefined()
    expect(body.title).toBe("BTW · New side")
    expect(body.metadata.omo_btw_side.boundary_message_id).toBeNull()
  })

  test("#given an explicit title #when built #then it wins over the parent-derived title", () => {
    const body = buildBtwSideCreateBody({
      parentSessionID: "ses_p",
      title: "  BTW · Custom  ",
      parentTitle: "Ignored",
    })
    expect(body.title).toBe("BTW · Custom")
  })
})

describe("SideFooterStatus component", () => {
  test("#given the btw module #when imported #then the footer component is a function (not invoked: needs a renderer)", () => {
    expect(typeof SideFooterStatus).toBe("function")
  })
})

interface FakeCapture {
  navigated: unknown[]
  toasts: Array<Record<string, unknown>>
  createdBodies: Array<Record<string, unknown>>
  removed: unknown[]
  interrupted: unknown[]
  dialogOptions: Array<Record<string, unknown>>
  currentRoute: unknown
  sessionsByID: Map<string, Record<string, unknown>>
  allSessions: unknown[]
  messagesByID: Map<string, unknown[]>
  nextSelectValue: unknown
  withRemove: boolean
}

function makeSideSessionRecord(sessionID: string, parentSessionID: string, updated = 10): Record<string, unknown> {
  return {
    id: sessionID,
    title: `BTW · side ${sessionID}`,
    time: { created: updated, updated },
    metadata: {
      omo_btw_side: { version: 1, parent_session_id: parentSessionID, boundary_message_id: "msg-boundary-1" },
    },
  }
}

function makeFakeCtx(capture: FakeCapture): Record<string, unknown> {
  const clientSession: Record<string, unknown> = {
    create: async (body: Record<string, unknown>) => {
      capture.createdBodies.push(body)
      return { id: "ses_side-created1", title: body["title"] }
    },
    get: async (input: Record<string, unknown>) => capture.sessionsByID.get(String(input["sessionID"])),
    list: async () => ({ data: capture.allSessions }),
    interrupt: async (input: Record<string, unknown>) => {
      capture.interrupted.push(input)
    },
  }
  if (capture.withRemove) {
    clientSession["remove"] = async (input: Record<string, unknown>) => {
      capture.removed.push(input)
    }
  }
  return {
    ui: {
      slot: () => () => undefined,
      router: {
        register: () => () => undefined,
        navigate: (destination: unknown) => {
          capture.navigated.push(destination)
        },
        current: () => capture.currentRoute,
      },
      panel: { open: () => true, close: () => undefined, current: () => undefined },
      toast: {
        show: (input: Record<string, unknown>) => {
          capture.toasts.push(input)
        },
      },
      dialog: {
        select: async (options: Record<string, unknown>) => {
          capture.dialogOptions.push(options)
          return capture.nextSelectValue
        },
      },
    },
    keymap: { layer: (_factory: () => Record<string, unknown>) => undefined },
    lifecycle: { onDispose: () => () => undefined },
    client: { session: clientSession },
    data: {
      session: {
        get: (sessionID: string) => capture.sessionsByID.get(sessionID),
        list: () => capture.allSessions,
        message: { list: (sessionID: string) => capture.messagesByID.get(sessionID) ?? [] },
      },
    },
  }
}

async function setupBtwV2(capture: FakeCapture, pagesDir: string): Promise<{
  commands: Map<string, Record<string, unknown>>
  cleanup: () => void
}> {
  const mod = await import("../src/tui/index.tsx")
  let layerFactory: (() => Record<string, unknown>) | undefined
  const ctx = makeFakeCtx(capture)
  ctx["keymap"] = {
    layer: (factory: () => Record<string, unknown>) => {
      layerFactory = factory
    },
  }
  ctx["options"] = { pagesDir }
  const handle = mod.registerTuiWidgetV2(ctx, { pagesDir })
  const layer = layerFactory!()
  const list = layer["commands"] as Array<Record<string, unknown>>
  return {
    commands: new Map(list.map((command) => [String(command["id"]), command])),
    cleanup: () => handle.close(),
  }
}

function freshCapture(): FakeCapture {
  return {
    navigated: [],
    toasts: [],
    createdBodies: [],
    removed: [],
    interrupted: [],
    dialogOptions: [],
    currentRoute: { type: "session", sessionID: "ses_parent123456789" },
    sessionsByID: new Map(),
    allSessions: [],
    messagesByID: new Map(),
    nextSelectValue: undefined,
    withRemove: true,
  }
}

describe("v2 btw wiring (fake ctx)", () => {
  test("#given a parent session #when the open command runs #then a side is created with boundary metadata and navigated to", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-open-"))
    const capture = freshCapture()
    capture.sessionsByID.set("ses_parent123456789", {
      id: "ses_parent123456789",
      title: "Main work",
      agent: "build",
      model: { id: "model-1", providerID: "provider-1", variant: "high" },
    })
    capture.messagesByID.set("ses_parent123456789", [{ id: "msg-1" }, { info: { id: "msg-boundary-1" } }])
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      const open = commands.get("omo.btw.open")
      expect(open).toBeDefined()
      expect(open?.["title"]).toBe("OMO: open side session")
      expect(open?.["palette"]).toBe(true)
      expect(open?.["slash"]).toBeUndefined()
      await (open?.["run"] as () => Promise<void>)()
      expect(capture.createdBodies).toHaveLength(1)
      expect("parentID" in (capture.createdBodies[0] ?? {})).toBe(false)
      expect(capture.createdBodies[0]).toMatchObject({
        agent: "build",
        model: { id: "model-1", providerID: "provider-1", variant: "high" },
        metadata: {
          omo_btw_side: {
            version: 1,
            parent_session_id: "ses_parent123456789",
            boundary_message_id: "msg-boundary-1",
          },
        },
      })
      expect(capture.navigated).toEqual([{ type: "session", sessionID: "ses_side-created1" }])
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the current session is a side #when the open command runs #then it navigates back to the parent and creates nothing", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-toggle-"))
    const capture = freshCapture()
    capture.currentRoute = { type: "session", sessionID: "ses_side1" }
    capture.sessionsByID.set("ses_side1", makeSideSessionRecord("ses_side1", "ses_parent123456789"))
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      await (commands.get("omo.btw.open")?.["run"] as () => Promise<void>)()
      expect(capture.createdBodies).toEqual([])
      expect(capture.navigated).toEqual([{ type: "session", sessionID: "ses_parent123456789" }])
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given no side sessions for the parent #when the picker command runs #then the empty toast shows and no dialog opens", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-picker-empty-"))
    const capture = freshCapture()
    capture.sessionsByID.set("ses_parent123456789", { id: "ses_parent123456789", title: "Main" })
    capture.allSessions = [{ id: "ses_parent123456789" }]
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      const picker = commands.get("omo.btw.toggle")
      expect(picker?.["title"]).toBe("OMO: side sessions")
      await (picker?.["run"] as () => Promise<void>)()
      expect(capture.dialogOptions).toEqual([])
      expect(capture.toasts.map((toast) => toast["message"])).toContain("no side sessions for this session")
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given retained sides #when the picker command runs #then the chosen side navigates", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-picker-"))
    const capture = freshCapture()
    capture.sessionsByID.set("ses_parent123456789", { id: "ses_parent123456789", title: "Main" })
    capture.allSessions = [
      makeSideSessionRecord("ses_side-old", "ses_parent123456789", 10),
      makeSideSessionRecord("ses_side-new", "ses_parent123456789", 20),
      makeSideSessionRecord("ses_side-other", "ses_other-parent", 30),
    ]
    capture.nextSelectValue = "ses_side-new"
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      await (commands.get("omo.btw.toggle")?.["run"] as () => Promise<void>)()
      expect(capture.dialogOptions).toHaveLength(1)
      const options = capture.dialogOptions[0]?.["options"] as Array<Record<string, unknown>>
      expect(options.map((option) => option["value"])).toEqual(["ses_side-new", "ses_side-old"])
      expect(capture.navigated).toEqual([{ type: "session", sessionID: "ses_side-new" }])
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the current session is a side #when the close command runs #then it is removed and the parent route opens", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-close-"))
    const capture = freshCapture()
    capture.currentRoute = { type: "session", sessionID: "ses_side1" }
    capture.sessionsByID.set("ses_side1", makeSideSessionRecord("ses_side1", "ses_parent123456789"))
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      const close = commands.get("omo.btw.close")
      expect(close?.["title"]).toBe("OMO: close side session")
      await (close?.["run"] as () => Promise<void>)()
      expect(capture.removed).toEqual([{ sessionID: "ses_side1" }])
      expect(capture.navigated).toEqual([{ type: "session", sessionID: "ses_parent123456789" }])
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given the current session is not a side #when the close command runs #then nothing is removed", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-close-main-"))
    const capture = freshCapture()
    capture.sessionsByID.set("ses_parent123456789", { id: "ses_parent123456789", title: "Main" })
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      await (commands.get("omo.btw.close")?.["run"] as () => Promise<void>)()
      expect(capture.removed).toEqual([])
      expect(capture.navigated).toEqual([])
      expect(capture.toasts.map((toast) => toast["message"])).toContain("OMO side: current session is not a side session")
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })

  test("#given no remove API on the host #when the close command runs #then the honest toast shows, the session stays, and the parent route opens", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "omo-tui-btw-close-noremove-"))
    const capture = freshCapture()
    capture.withRemove = false
    capture.currentRoute = { type: "session", sessionID: "ses_side1" }
    capture.sessionsByID.set("ses_side1", makeSideSessionRecord("ses_side1", "ses_parent123456789"))
    try {
      const { commands, cleanup } = await setupBtwV2(capture, pagesDir)
      await (commands.get("omo.btw.close")?.["run"] as () => Promise<void>)()
      expect(capture.removed).toEqual([])
      expect(capture.toasts.map((toast) => toast["message"])).toContain("OMO side: remove unavailable on this host")
      expect(capture.navigated).toEqual([{ type: "session", sessionID: "ses_parent123456789" }])
      cleanup()
    } finally {
      rmSync(pagesDir, { recursive: true, force: true })
    }
  })
})
