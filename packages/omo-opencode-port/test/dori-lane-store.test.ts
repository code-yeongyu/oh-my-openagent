// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { DoriSdkError, type DoriSdkErrorKind } from "../src/kernel/dori-helpers.ts"
import {
  ackInbox,
  appendCheckpoint,
  appendReport,
  briefFilePath,
  createLane,
  enqueueInbox,
  getLane,
  inboxFilePath,
  isValidLaneKey,
  laneCheckpointsPath,
  laneFilePath,
  laneReportsPath,
  listInbox,
  listLanes,
  readBrief,
  readCheckpoints,
  readReports,
  updateLane,
  updateLaneStatus,
  validateLaneKey,
  writeBrief,
} from "../src/features/dori-lane-store.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

function expectKind(err: unknown, kind: DoriSdkErrorKind): DoriSdkError {
  expect(err).toBeInstanceOf(DoriSdkError)
  const sdkErr = err as DoriSdkError
  expect(sdkErr.kind).toBe(kind)
  expect(sdkErr.hint.trim()).not.toBe("")
  return sdkErr
}

describe("lane key grammar", () => {
  test("#given valid lowercase slugs #when isValidLaneKey runs #then each key passes and validate returns it", () => {
    const valid = ["ab", "t7", "a1", "fix-login", "lane-2-fix", "a1-b2", "x".repeat(41)]
    for (const key of valid) {
      expect(isValidLaneKey(key)).toBe(true)
      expect(validateLaneKey(key)).toBe(key)
    }
  })

  test("#given invalid keys #when isValidLaneKey runs #then each key fails", () => {
    const invalid = [
      "",
      "a",
      "Fix-login",
      "fix-Login",
      "FIX",
      "fix--login",
      "fix-",
      "-fix",
      "/fix",
      "fix/",
      "fix/login",
      "../escape",
      "a/../b",
      "..",
      ".",
      "a..b",
      "fix_login",
      "fix.login",
      "1fix",
      "fix login",
      " fix-login",
      "fix-login ",
      "x".repeat(42),
    ]
    for (const key of invalid) {
      expect(isValidLaneKey(key)).toBe(false)
    }
    expect(isValidLaneKey(undefined)).toBe(false)
    expect(isValidLaneKey(42)).toBe(false)
  })

  test("#given invalid keys #when validateLaneKey runs #then it refuses as usage naming the key", () => {
    for (const key of ["Fix", "a--b", "../x", "-ab", "ab-", "x".repeat(42)]) {
      const err = capture(() => validateLaneKey(key))
      const sdkErr = expectKind(err, "usage")
      expect(sdkErr.message).toContain(key)
    }
  })
})

describe("createLane and getLane", () => {
  test("#given a create input #when createLane runs #then the record round-trips from lanes/<key>.json with defaults", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const created = createLane(
      dir,
      {
        key: "fix-login",
        placement: "web",
        sessionID: "ses-1",
        taskID: "task-1",
        doneContract: "file out.txt",
        startupVerdict: "STARTUP_OK",
      },
      { now: 1_700_000_000_000 },
    )
    expect(created).toEqual({
      key: "fix-login",
      status: "working",
      placement: "web",
      sessionID: "ses-1",
      taskID: "task-1",
      doneContract: "file out.txt",
      startupVerdict: "STARTUP_OK",
      nudgeCount: 0,
      lastActivityAt: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    })
    expect(existsSync(laneFilePath(dir, "fix-login"))).toBe(true)
    expect(existsSync(join(dir, "lanes", "fix-login.json"))).toBe(true)
    expect(getLane(dir, "fix-login")).toEqual(created)
  })

  test("#given a missing lane #when getLane runs #then undefined is returned", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expect(getLane(dir, "no-such-lane")).toBeUndefined()
  })

  test("#given an existing lane key #when createLane runs again #then it refuses wrong_state and the first record is unchanged", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web", sessionID: "ses-1" }, { now: 100 })
    const err = capture(() => createLane(dir, { key: "fix-login", placement: "none", sessionID: "ses-2" }, { now: 200 }))
    const sdkErr = expectKind(err, "wrong_state")
    expect(sdkErr.code).toBe("lane_exists")
    expect(getLane(dir, "fix-login")?.placement).toBe("web")
    expect(getLane(dir, "fix-login")?.sessionID).toBe("ses-1")
    expect(getLane(dir, "fix-login")?.updatedAt).toBe(100)
  })

  test("#given an invalid key or empty placement #when createLane runs #then it refuses as usage and writes nothing", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expectKind(capture(() => createLane(dir, { key: "Fix-Login", placement: "web" })), "usage")
    expectKind(capture(() => createLane(dir, { key: "fix-login", placement: "  " })), "usage")
    expect(existsSync(join(dir, "lanes"))).toBe(false)
  })

  test("#given an empty dataDir #when createLane runs #then it refuses as usage", () => {
    expectKind(capture(() => createLane("", { key: "fix-login", placement: "web" })), "usage")
  })
})

describe("updateLane and updateLaneStatus", () => {
  test("#given a lane #when updateLaneStatus runs #then status and updatedAt change and other fields survive", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web", sessionID: "ses-1" }, { now: 100 })
    const updated = updateLaneStatus(dir, "fix-login", "ready", { now: 250 })
    expect(updated.status).toBe("ready")
    expect(updated.updatedAt).toBe(250)
    expect(updated.createdAt).toBe(100)
    expect(updated.sessionID).toBe("ses-1")
    expect(getLane(dir, "fix-login")).toEqual(updated)
  })

  test("#given a lane #when updateLane patches session, task, and nudge fields #then the patch round-trips and an empty string clears an optional field", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    const patched = updateLane(
      dir,
      "fix-login",
      { sessionID: "ses-9", taskID: "task-9", nudgeCount: 3, lastNudgeAt: 180 },
      { now: 200 },
    )
    expect(patched.sessionID).toBe("ses-9")
    expect(patched.taskID).toBe("task-9")
    expect(patched.nudgeCount).toBe(3)
    expect(patched.lastNudgeAt).toBe(180)
    const cleared = updateLane(dir, "fix-login", { sessionID: "" }, { now: 300 })
    expect(cleared.sessionID).toBeUndefined()
    expect(cleared.taskID).toBe("task-9")
    expect(cleared.updatedAt).toBe(300)
  })

  test("#given a missing lane #when updateLaneStatus runs #then it refuses as not_found", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const err = capture(() => updateLaneStatus(dir, "no-such-lane", "ready"))
    const sdkErr = expectKind(err, "not_found")
    expect(sdkErr.code).toBe("lane_not_found")
  })
})

describe("listLanes", () => {
  test("#given an empty store #when listLanes runs #then no lanes and zero corrupt", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expect(listLanes(dir)).toEqual({ lanes: [], corruptCount: 0 })
  })

  test("#given good, corrupt, wrong-shape, and mismatched lane files #when listLanes runs #then good lanes are sorted and corrupt files are skipped and counted", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "zeta-lane", placement: "web" }, { now: 100 })
    createLane(dir, { key: "alpha-lane", placement: "none" }, { now: 100 })
    const lanesDir = join(dir, "lanes")
    writeFileSync(join(lanesDir, "broken-one.json"), "{not json", "utf8")
    writeFileSync(join(lanesDir, "broken-two.json"), JSON.stringify({ hello: 1 }), "utf8")
    writeFileSync(join(lanesDir, "broken-three.json"), JSON.stringify({ key: "other-lane", status: "working", placement: "web" }), "utf8")
    writeFileSync(join(lanesDir, "alpha-lane.json.tmp-1-2"), "partial", "utf8")
    const result = listLanes(dir)
    expect(result.corruptCount).toBe(3)
    expect(result.lanes.map((lane) => lane.key)).toEqual(["alpha-lane", "zeta-lane"])
    expect(result.lanes[0]?.placement).toBe("none")
  })
})

describe("briefs", () => {
  test("#given brief text #when writeBrief then readBrief runs #then the text round-trips at briefs/<key>.md", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const path = writeBrief(dir, "fix-login", "# Brief\nDo the thing.\n")
    expect(path).toBe(briefFilePath(dir, "fix-login"))
    expect(basename(path)).toBe("fix-login.md")
    expect(readFileSync(join(dir, "briefs", "fix-login.md"), "utf8")).toBe("# Brief\nDo the thing.\n")
    expect(readBrief(dir, "fix-login")).toBe("# Brief\nDo the thing.\n")
    expect(readdirSync(join(dir, "briefs")).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  test("#given a missing brief #when readBrief runs #then undefined is returned", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expect(readBrief(dir, "fix-login")).toBeUndefined()
  })

  test("#given an existing lane #when writeBrief runs #then lane briefPath is recorded on the lane", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    const path = writeBrief(dir, "fix-login", "brief body")
    expect(getLane(dir, "fix-login")?.briefPath).toBe(path)
  })

  test("#given a brief written before createLane #when the lane is created #then the brief is still readable", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    writeBrief(dir, "fix-login", "early brief")
    createLane(dir, { key: "fix-login", placement: "web", briefPath: briefFilePath(dir, "fix-login") }, { now: 100 })
    expect(readBrief(dir, "fix-login")).toBe("early brief")
  })
})

describe("reports", () => {
  test("#given two reports #when appendReport runs twice #then readReports returns both in order and the file lives in lanes/", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    const first = appendReport(dir, "fix-login", { text: "started", kind: "milestone", at: 110 })
    const second = appendReport(dir, "fix-login", { text: "blocked on api", kind: "blocker", status: "waiting", at: 120 })
    expect(first).toEqual({ text: "started", kind: "milestone", at: 110, laneKey: "fix-login" })
    expect(second.status).toBe("waiting")
    expect(readReports(dir, "fix-login")).toEqual([
      { text: "started", kind: "milestone", at: 110, laneKey: "fix-login" },
      { text: "blocked on api", kind: "blocker", status: "waiting", at: 120, laneKey: "fix-login" },
    ])
    expect(existsSync(laneReportsPath(dir, "fix-login"))).toBe(true)
    expect(existsSync(join(dir, "lanes", "fix-login.reports.jsonl"))).toBe(true)
  })

  test("#given a nudged lane #when appendReport runs #then nudge counters reset and lastReportAt is stamped", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    updateLane(dir, "fix-login", { nudgeCount: 2, lastNudgeAt: 150 }, { now: 150 })
    appendReport(dir, "fix-login", { text: "alive", at: 200 })
    const lane = getLane(dir, "fix-login")
    expect(lane?.nudgeCount).toBe(0)
    expect(lane?.lastNudgeAt).toBeUndefined()
    expect(lane?.lastReportAt).toBe(200)
    expect(lane?.lastActivityAt).toBe(200)
  })

  test("#given a waiting report #when appendReport runs #then lane status flips to waiting", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    appendReport(dir, "fix-login", { text: "waiting on you", status: "waiting", at: 120 })
    expect(getLane(dir, "fix-login")?.status).toBe("waiting")
  })

  test("#given a missing lane or empty text #when appendReport runs #then it refuses and appends nothing", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expectKind(capture(() => appendReport(dir, "no-such-lane", { text: "hi" })), "not_found")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    expectKind(capture(() => appendReport(dir, "fix-login", { text: "  " })), "usage")
    expect(readReports(dir, "fix-login")).toEqual([])
  })

  test("#given no reports file #when readReports runs #then an empty array is returned", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expect(readReports(dir, "fix-login")).toEqual([])
  })
})

describe("checkpoints", () => {
  test("#given a checkpoint #when appendCheckpoint runs twice for one stepId #then the second write is refused and the first record wins", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    const first = appendCheckpoint(dir, "fix-login", { stepId: "step-1", result: "tests pass", evidence: ["ev-1"], at: 110 })
    const conflict = appendCheckpoint(dir, "fix-login", { stepId: "step-1", result: "different", at: 120 })
    expect(first.appended).toBe(true)
    expect(first.record).toEqual({ stepId: "step-1", result: "tests pass", evidence: ["ev-1"], at: 110, laneKey: "fix-login" })
    expect(conflict.appended).toBe(false)
    expect(conflict.existing).toEqual(first.record)
    expect(readCheckpoints(dir, "fix-login")).toEqual([first.record])
    expect(existsSync(laneCheckpointsPath(dir, "fix-login"))).toBe(true)
    expect(existsSync(join(dir, "lanes", "fix-login.checkpoints.jsonl"))).toBe(true)
  })

  test("#given distinct stepIds #when appendCheckpoint runs #then both records are stored in order", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    appendCheckpoint(dir, "fix-login", { stepId: "step-1", result: "one", at: 110 })
    appendCheckpoint(dir, "fix-login", { stepId: "step-2", result: "two", remoteEffect: "pushed", at: 120 })
    const checkpoints = readCheckpoints(dir, "fix-login")
    expect(checkpoints.map((entry) => entry.stepId)).toEqual(["step-1", "step-2"])
    expect(checkpoints[1]?.remoteEffect).toBe("pushed")
  })

  test("#given a missing lane or empty stepId #when appendCheckpoint runs #then it refuses as not_found or usage", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expectKind(capture(() => appendCheckpoint(dir, "no-such-lane", { stepId: "step-1" })), "not_found")
    createLane(dir, { key: "fix-login", placement: "web" }, { now: 100 })
    expectKind(capture(() => appendCheckpoint(dir, "fix-login", { stepId: " " })), "usage")
    expect(readCheckpoints(dir, "fix-login")).toEqual([])
  })
})

describe("inbox", () => {
  test("#given a queued entry #when enqueueInbox then listInbox runs #then the entry round-trips for its ref and in the full list", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const entry = enqueueInbox(dir, "fix-login", { id: "msg-1", text: "please continue", from: "lead", at: 110 })
    expect(entry).toEqual({ id: "msg-1", ref: "fix-login", text: "please continue", from: "lead", state: "queued", at: 110 })
    expect(listInbox(dir, "fix-login")).toEqual([entry])
    expect(listInbox(dir)).toEqual([entry])
    expect(existsSync(join(dir, "inbox", "fix-login.jsonl"))).toBe(true)
    expect(listInbox(dir, "other-lane")).toEqual([])
  })

  test("#given no supplied id #when enqueueInbox runs #then a non-empty id is generated", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const entry = enqueueInbox(dir, "fix-login", { text: "hello" }, { now: 110 })
    expect(entry.id.trim()).not.toBe("")
    expect(entry.state).toBe("queued")
    expect(entry.at).toBe(110)
  })

  test("#given a duplicate id #when enqueueInbox runs again #then the first entry wins and no duplicate is listed", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const first = enqueueInbox(dir, "fix-login", { id: "msg-1", text: "first", at: 110 })
    const second = enqueueInbox(dir, "fix-login", { id: "msg-1", text: "second", at: 120 })
    expect(second).toEqual(first)
    expect(listInbox(dir, "fix-login")).toEqual([first])
  })

  test("#given queued and held entries #when listInbox runs with a state filter #then only matching entries return", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    enqueueInbox(dir, "fix-login", { id: "msg-1", text: "queued one", at: 110 })
    enqueueInbox(dir, "fix-login", { id: "msg-2", text: "held one", state: "held", at: 120 })
    expect(listInbox(dir, "fix-login", { state: "held" }).map((entry) => entry.text)).toEqual(["held one"])
    expect(listInbox(dir, "fix-login", { state: "queued" }).map((entry) => entry.id)).toEqual(["msg-1"])
    expect(listInbox(dir, "fix-login")).toHaveLength(2)
  })

  test("#given a held entry #when ackInbox runs #then it becomes delivered with ack stamps and a second ack is idempotent", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    enqueueInbox(dir, "fix-login", { id: "msg-1", text: "held one", state: "held", at: 110 })
    const acked = ackInbox(dir, "fix-login", "msg-1", { now: 200 })
    expect(acked.state).toBe("delivered")
    expect(acked.ackedAt).toBe(200)
    expect(acked.deliveredAt).toBe(200)
    expect(acked.text).toBe("held one")
    const again = ackInbox(dir, "fix-login", "msg-1", { now: 300 })
    expect(again).toEqual(acked)
    expect(listInbox(dir, "fix-login")).toEqual([acked])
    expect(listInbox(dir, "fix-login", { state: "delivered" })).toEqual([acked])
  })

  test("#given a missing inbox entry #when ackInbox runs #then it refuses as not_found", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    enqueueInbox(dir, "fix-login", { id: "msg-1", text: "one" })
    const err = capture(() => ackInbox(dir, "fix-login", "msg-9"))
    const sdkErr = expectKind(err, "not_found")
    expect(sdkErr.code).toBe("inbox_entry_not_found")
  })

  test("#given a colon ref #when enqueueInbox runs #then the file name encodes the colon and listing decodes the ref", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    const path = inboxFilePath(dir, "hc:t7")
    expect(basename(path)).toBe("hc%3At7.jsonl")
    const entry = enqueueInbox(dir, "hc:t7", { id: "msg-1", text: "pane mail", at: 110 })
    expect(entry.ref).toBe("hc:t7")
    expect(existsSync(path)).toBe(true)
    expect(listInbox(dir, "hc:t7")).toEqual([entry])
    expect(listInbox(dir)[0]?.ref).toBe("hc:t7")
  })

  test("#given a traversal ref or empty text #when enqueueInbox runs #then it refuses as usage", () => {
    const dir = makeTempDir("omo-dori-lane-store-")
    expectKind(capture(() => enqueueInbox(dir, "../escape", { text: "hi" })), "usage")
    expectKind(capture(() => enqueueInbox(dir, "fix-login", { text: " " })), "usage")
  })
})
