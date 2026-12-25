// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DoriSdkError, type DoriSdkErrorKind } from "../src/kernel/dori-helpers.ts"
import {
  addBacklog,
  backlogFilePath,
  backlogMdPath,
  decideBacklog,
  dropBacklog,
  extractPlacementFromBody,
  getBacklog,
  importFromGhIssues,
  isNeedsPlacement,
  listBacklog,
  readBacklogMarkdown,
  type BacklogStatus,
} from "../src/features/dori-backlog.ts"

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

// 2026-12-13T00:00:00.000Z
const NOW = Date.UTC(2026, 11, 13, 0, 0, 0)

describe("addBacklog and getBacklog", () => {
  test("#given a minimal add input #when addBacklog runs with an injected now #then the item round-trips with candidate status, manual source, and none placement", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const added = addBacklog(dir, { title: "Fix the login redirect" }, { now: NOW })
    const fetched = getBacklog(dir, added.id)
    // then
    expect(added).toEqual({
      id: "blg-20261213-000001",
      title: "Fix the login redirect",
      body: "",
      placement: "none",
      status: "candidate",
      source: { type: "manual" },
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(fetched).toEqual(added)
    expect(isNeedsPlacement(added)).toBe(true)
  })

  test("#given a body and canonical placement #when addBacklog runs #then both persist and the md sidecar carries the title heading plus body", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const added = addBacklog(dir, { title: "Vault work", body: "Do the vault thing.\n", placement: "app:vault" }, { now: NOW })
    // then
    expect(added.placement).toBe("app:vault")
    expect(added.body).toBe("Do the vault thing.\n")
    expect(existsSync(backlogFilePath(dir, added.id))).toBe(true)
    expect(existsSync(backlogMdPath(dir, added.id))).toBe(true)
    expect(readFileSync(backlogMdPath(dir, added.id), "utf8")).toBe("# Vault work\n\nDo the vault thing.\n")
    expect(readBacklogMarkdown(dir, added.id)).toBe("# Vault work\n\nDo the vault thing.\n")
  })

  test("#given a non-canonical placement #when addBacklog runs #then placement stores as none and the item needs placement", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const added = addBacklog(dir, { title: "Moon work", placement: "moon" }, { now: NOW })
    // then
    expect(added.placement).toBe("none")
    expect(isNeedsPlacement(added)).toBe(true)
    expect(getBacklog(dir, added.id)?.placement).toBe("none")
  })

  test("#given repeated adds under the same injected now #when addBacklog runs #then ids stay unique and sequential for that date", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const first = addBacklog(dir, { title: "One" }, { now: NOW })
    const second = addBacklog(dir, { title: "Two" }, { now: NOW })
    const third = addBacklog(dir, { title: "Three" }, { now: NOW })
    // then
    expect([first.id, second.id, third.id]).toEqual(["blg-20261213-000001", "blg-20261213-000002", "blg-20261213-000003"])
    expect(new Set([first.id, second.id, third.id]).size).toBe(3)
  })

  test("#given an empty or multi-line title #when addBacklog runs #then it refuses as usage", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when / then
    expectKind(capture(() => addBacklog(dir, { title: "  " }, { now: NOW })), "usage")
    expectKind(capture(() => addBacklog(dir, { title: "two\nlines" }, { now: NOW })), "usage")
    expect(listBacklog(dir).items).toEqual([])
  })

  test("#given a missing id #when getBacklog runs #then it returns undefined, and a traversal id refuses as usage", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when / then
    expect(getBacklog(dir, "blg-20261213-000042")).toBeUndefined()
    expectKind(capture(() => getBacklog(dir, "../escape")), "usage")
    expectKind(capture(() => getBacklog(dir, "blg-20261213-1")), "usage")
  })
})

describe("listBacklog filters and needsPlacement bucket", () => {
  test("#given items across placements and statuses #when listBacklog runs with each filter #then items and the needsPlacement bucket match the table, sorted by createdAt", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const later = addBacklog(dir, { title: "Later web", placement: "web" }, { now: NOW + 2000 })
    const earlierNone = addBacklog(dir, { title: "Earlier none" }, { now: NOW })
    const middleVault = addBacklog(dir, { title: "Middle vault", placement: "app:vault" }, { now: NOW + 1000 })
    const decidedNone = addBacklog(dir, { title: "Decided none" }, { now: NOW + 3000 })
    decideBacklog(dir, decidedNone.id, "ship it", { now: NOW + 4000 })

    const cases: ReadonlyArray<{
      label: string
      options?: Parameters<typeof listBacklog>[1]
      itemIds: string[]
      needsIds: string[]
    }> = [
      { label: "no filter", itemIds: [earlierNone.id, middleVault.id, later.id, decidedNone.id], needsIds: [earlierNone.id, decidedNone.id] },
      { label: "placement web", options: { placement: "web" }, itemIds: [later.id], needsIds: [] },
      { label: "placement none", options: { placement: "none" }, itemIds: [earlierNone.id, decidedNone.id], needsIds: [earlierNone.id, decidedNone.id] },
      { label: "status candidate", options: { status: "candidate" }, itemIds: [earlierNone.id, middleVault.id, later.id], needsIds: [earlierNone.id] },
      { label: "status decided", options: { status: "decided" }, itemIds: [decidedNone.id], needsIds: [decidedNone.id] },
      { label: "needsPlacementOnly", options: { needsPlacementOnly: true }, itemIds: [earlierNone.id, decidedNone.id], needsIds: [earlierNone.id, decidedNone.id] },
      { label: "candidate plus needsPlacementOnly", options: { status: "candidate", needsPlacementOnly: true }, itemIds: [earlierNone.id], needsIds: [earlierNone.id] },
    ]
    for (const row of cases) {
      // when
      const result = listBacklog(dir, row.options)
      // then
      expect(result.items.map((item) => item.id), row.label).toEqual(row.itemIds)
      expect(result.needsPlacement.map((item) => item.id), row.label).toEqual(row.needsIds)
      expect(result.corruptCount, row.label).toBe(0)
    }
  })

  test("#given a stored record with a non-canonical placement string #when listBacklog runs #then reads normalize it to none and bucket it as needs placement", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const id = "blg-20261213-000007"
    mkdirSync(dirname(backlogFilePath(dir, id)), { recursive: true })
    writeFileSync(
      backlogFilePath(dir, id),
      `${JSON.stringify({ id, title: "Legacy", body: "", placement: "moon", status: "candidate", createdAt: NOW, updatedAt: NOW })}\n`,
      "utf8",
    )
    // when
    const result = listBacklog(dir)
    // then
    expect(result.items.map((item) => item.id)).toEqual([id])
    expect(result.items[0]?.placement).toBe("none")
    expect(result.needsPlacement.map((item) => item.id)).toEqual([id])
    expect(result.corruptCount).toBe(0)
  })

  test("#given corrupt json files beside a valid item #when listBacklog runs #then corrupt files are skipped and counted, and getBacklog returns undefined for them", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const valid = addBacklog(dir, { title: "Valid", placement: "web" }, { now: NOW })
    const corruptJson = "blg-20261213-000099"
    const wrongShape = "blg-20261213-000100"
    writeFileSync(backlogMdPath(dir, corruptJson).replace(/\.md$/, ".json"), "{not json\n", "utf8")
    writeFileSync(backlogFilePath(dir, wrongShape), `${JSON.stringify({ id: wrongShape, status: "candidate" })}\n`, "utf8")
    // when
    const result = listBacklog(dir)
    // then
    expect(result.items.map((item) => item.id)).toEqual([valid.id])
    expect(result.corruptCount).toBe(2)
    expect(getBacklog(dir, corruptJson)).toBeUndefined()
    expect(getBacklog(dir, wrongShape)).toBeUndefined()
  })

  test("#given an invalid status filter #when listBacklog runs #then it refuses as usage", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const err = capture(() => listBacklog(dir, { status: "bogus" as BacklogStatus }))
    // then
    expectKind(err, "usage")
  })

  test("#given no backlog directory yet #when listBacklog runs #then it returns empty lists and zero corrupt count", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const result = listBacklog(dir)
    // then
    expect(result).toEqual({ items: [], needsPlacement: [], corruptCount: 0 })
  })
})

describe("decideBacklog and dropBacklog transitions", () => {
  test("#given a candidate #when decideBacklog runs #then status becomes decided with the decision text and a bumped updatedAt", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const item = addBacklog(dir, { title: "Pick me", placement: "web" }, { now: NOW })
    // when
    const decided = decideBacklog(dir, item.id, "  do it this way  ", { now: NOW + 5000 })
    // then
    expect(decided.status).toBe("decided")
    expect(decided.decision).toBe("do it this way")
    expect(decided.createdAt).toBe(NOW)
    expect(decided.updatedAt).toBe(NOW + 5000)
    expect(getBacklog(dir, item.id)).toEqual(decided)
  })

  test("#given an imported item #when decideBacklog runs #then it becomes decided", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const imported = importFromGhIssues(dir, [{ number: 7, title: "From gh", body: "Placement: web\n" }], { now: NOW }).added[0]
    // when
    const decided = decideBacklog(dir, imported?.id ?? "", "accepted", { now: NOW + 1 })
    // then
    expect(decided.status).toBe("decided")
    expect(decided.decision).toBe("accepted")
    expect(decided.source).toEqual({ type: "gh-issue", number: 7 })
  })

  test("#given decided or dropped items #when decideBacklog runs #then it refuses wrong_state in both directions", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const item = addBacklog(dir, { title: "Once only" }, { now: NOW })
    decideBacklog(dir, item.id, "first decision", { now: NOW + 1 })
    const droppedItem = addBacklog(dir, { title: "Dropped one" }, { now: NOW + 2 })
    dropBacklog(dir, droppedItem.id, { now: NOW + 3 })
    // when / then
    const decidedErr = expectKind(capture(() => decideBacklog(dir, item.id, "again", { now: NOW + 4 })), "wrong_state")
    expect(decidedErr.code).toBe("backlog_wrong_state")
    expectKind(capture(() => decideBacklog(dir, droppedItem.id, "too late", { now: NOW + 4 })), "wrong_state")
    // the refused decides changed nothing
    expect(getBacklog(dir, item.id)?.decision).toBe("first decision")
    expect(getBacklog(dir, droppedItem.id)?.status).toBe("dropped")
  })

  test("#given items in candidate, imported, and decided status #when dropBacklog runs #then each becomes dropped", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const candidate = addBacklog(dir, { title: "Candidate" }, { now: NOW })
    const imported = importFromGhIssues(dir, [{ number: 11, title: "Imported" }], { now: NOW }).added[0]
    const decidedItem = addBacklog(dir, { title: "Decided" }, { now: NOW })
    decideBacklog(dir, decidedItem.id, "go", { now: NOW + 1 })
    // when
    const droppedCandidate = dropBacklog(dir, candidate.id, { now: NOW + 10 })
    const droppedImported = dropBacklog(dir, imported?.id ?? "", { now: NOW + 11 })
    const droppedDecided = dropBacklog(dir, decidedItem.id, { now: NOW + 12 })
    // then
    expect([droppedCandidate.status, droppedImported.status, droppedDecided.status]).toEqual(["dropped", "dropped", "dropped"])
    expect(droppedCandidate.updatedAt).toBe(NOW + 10)
    expect(droppedDecided.decision).toBe("go")
  })

  test("#given an already dropped item and missing ids #when drop or decide runs #then dropped refuses wrong_state and missing refuses not_found", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const item = addBacklog(dir, { title: "Drop me twice" }, { now: NOW })
    dropBacklog(dir, item.id, { now: NOW + 1 })
    // when / then
    expectKind(capture(() => dropBacklog(dir, item.id, { now: NOW + 2 })), "wrong_state")
    expectKind(capture(() => dropBacklog(dir, "blg-20261213-000555", { now: NOW + 2 })), "not_found")
    expectKind(capture(() => decideBacklog(dir, "blg-20261213-000555", "nobody", { now: NOW + 2 })), "not_found")
  })

  test("#given an empty decision #when decideBacklog runs #then it refuses as usage before any state change", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const item = addBacklog(dir, { title: "Needs a decision" }, { now: NOW })
    // when / then
    expectKind(capture(() => decideBacklog(dir, item.id, "   ", { now: NOW + 1 })), "usage")
    expect(getBacklog(dir, item.id)?.status).toBe("candidate")
  })
})

describe("importFromGhIssues placement extraction", () => {
  test("#given issues with a valid Placement line, no line, a bogus value, and an explicit none #when importFromGhIssues runs #then placements extract or fall back to none and needsPlacement buckets the fallbacks", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const issues = [
      { number: 1, title: "Web one", body: "detail\nPlacement: web\nmore\n" },
      { number: 2, title: "Vault one", body: "Placement: app:vault" },
      { number: 3, title: "No line", body: "just detail" },
      { number: 4, title: "Bogus line", body: "Placement: moon" },
      { number: 5, title: "Explicit none", body: "Placement: none" },
      { number: 6, title: "Wrong case", body: "Placement: Web" },
      { number: 7, title: "No body" },
    ]
    // when
    const result = importFromGhIssues(dir, issues, { now: NOW })
    // then
    expect(result.added.map((item) => [item.source?.type === "gh-issue" ? item.source.number : -1, item.placement, item.status])).toEqual([
      [1, "web", "imported"],
      [2, "app:vault", "imported"],
      [3, "none", "imported"],
      [4, "none", "imported"],
      [5, "none", "imported"],
      [6, "none", "imported"],
      [7, "none", "imported"],
    ])
    expect(result.skippedExisting).toEqual([])
    expect(result.needsPlacement.map((item) => (item.source?.type === "gh-issue" ? item.source.number : -1))).toEqual([3, 4, 5, 6, 7])
    expect(listBacklog(dir).needsPlacement.map((item) => item.id)).toEqual(result.needsPlacement.map((item) => item.id))
  })

  test("#given a body whose first Placement line wins #when extractPlacementFromBody runs #then it follows the lane grammar", () => {
    // given / when / then
    expect(extractPlacementFromBody("Placement: app:bridge\nPlacement: web\n")).toBe("app:bridge")
    expect(extractPlacementFromBody("  Placement: web\n")).toBe("none")
    expect(extractPlacementFromBody("Placement:app:confirm")).toBe("app:confirm")
    expect(extractPlacementFromBody(undefined)).toBe("none")
    expect(extractPlacementFromBody("")).toBe("none")
  })
})

describe("importFromGhIssues dedupe", () => {
  test("#given the same gh issues imported twice #when the second import runs #then everything is skippedExisting, nothing duplicates, and the count stays stable", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const issues = [
      { number: 21, title: "First", body: "Placement: web" },
      { number: 22, title: "Second", body: "no placement line" },
    ]
    const firstRun = importFromGhIssues(dir, issues, { now: NOW })
    // when
    const secondRun = importFromGhIssues(dir, issues, { now: NOW + 9000 })
    // then
    expect(firstRun.added).toHaveLength(2)
    expect(secondRun.added).toEqual([])
    expect(secondRun.skippedExisting.map((item) => item.id)).toEqual(firstRun.added.map((item) => item.id))
    expect(secondRun.needsPlacement.map((item) => item.id)).toEqual(firstRun.needsPlacement.map((item) => item.id))
    expect(listBacklog(dir).items).toHaveLength(2)
  })

  test("#given a duplicate number inside one batch #when importFromGhIssues runs #then the first wins and the repeat is skippedExisting", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const result = importFromGhIssues(
      dir,
      [
        { number: 31, title: "Original", body: "Placement: web" },
        { number: 31, title: "Copy", body: "Placement: app:vault" },
      ],
      { now: NOW },
    )
    // then
    expect(result.added).toHaveLength(1)
    expect(result.added[0]?.title).toBe("Original")
    expect(result.skippedExisting.map((item) => item.title)).toEqual(["Original"])
    expect(listBacklog(dir).items).toHaveLength(1)
  })

  test("#given a manual item and a gh item sharing a number by coincidence #when importFromGhIssues runs #then only gh-sourced items dedupe", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when
    const result = importFromGhIssues(dir, [{ number: 41, title: "Gh forty-one", body: "Placement: web" }], { now: NOW })
    // then
    expect(result.added).toHaveLength(1)
    expect(result.added[0]?.source).toEqual({ type: "gh-issue", number: 41 })
    expect(getBacklog(dir, result.added[0]?.id ?? "")?.status).toBe("imported")
  })

  test("#given an invalid gh issue number #when importFromGhIssues runs #then it refuses as usage", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    // when / then
    expectKind(capture(() => importFromGhIssues(dir, [{ number: 0, title: "Zero" }], { now: NOW })), "usage")
    expectKind(capture(() => importFromGhIssues(dir, [{ number: 1.5, title: "Fraction" }], { now: NOW })), "usage")
    expect(listBacklog(dir).items).toEqual([])
  })
})

describe("markdown sidecar pairing", () => {
  test("#given an item whose sidecar is removed #when getBacklog runs #then the json record still reads, proving json is the source of truth", () => {
    // given
    const dir = makeTempDir("omo-dori-backlog-")
    const item = addBacklog(dir, { title: "Sidecar optional", body: "body text", placement: "web" }, { now: NOW })
    rmSync(backlogMdPath(dir, item.id), { force: true })
    // when
    const fetched = getBacklog(dir, item.id)
    // then
    expect(fetched).toEqual(item)
    expect(readBacklogMarkdown(dir, item.id)).toBeUndefined()
  })
})
