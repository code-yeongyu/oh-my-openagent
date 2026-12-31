import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createLockRecord } from "@oh-my-opencode/memory-core"
import { publishFinalizedReflectionRun } from "./runner-completion-publication"
import { retainedFixture } from "./retained-recovery.test-support"

test.each(["closed", "failed", "one-shot", "headless", "no-ui"])(
  "#given session mode %s #when a saved copy differs #then only the next interactive UI remembers it",
  async (mode) => {
    const f = await retainedFixture()
    f.save("saved")
    f.queue("saved")
    const receipt = join(f.kept, "saved", "notified.json")
    await f.start(mode)
    expect(f.notices).toEqual([])
    expect(existsSync(receipt)).toBe(false)
    let alreadyTold = false
    await f.start("interactive", () => {
      alreadyTold = existsSync(receipt)
    })
    expect(alreadyTold).toBe(false)
    expect(existsSync(receipt)).toBe(true)
    await f.start()
    expect(f.notices).toHaveLength(1)
    expect(f.notices[0]).toContain(join(f.kept, "saved"))
    expect(JSON.stringify(f.entries)).not.toContain("omo-kept")
  },
)

test.each([true, false])(
  "#given a restored foreign lock with a pending completion (%s) #when starting #then both saved folders are shown",
  async (pending) => {
    const f = await retainedFixture()
    const lock = join(f.common, "omo-notice-state", "alpha")
    mkdirSync(lock, { recursive: true })
    writeFileSync(
      join(lock, "notice.lock"),
      JSON.stringify({ ...(await createLockRecord("retained-notice")), hostname: "foreign" }),
    )
    f.save("alpha")
    f.save("beta")
    if (pending) f.queue("alpha")
    await f.start()
    expect(f.notices.join(" ")).toContain("alpha")
    expect(f.notices.join(" ")).toContain("beta")
    expect(JSON.stringify(f.entries)).not.toContain("omo-kept")
  },
)

test("#given two simultaneous UIs #when both check the folder #then at least one tells it and later starts are quiet", async () => {
  const f = await retainedFixture()
  f.save("alpha")
  await Promise.all([f.start(), f.start()])
  expect(f.notices.join(" ")).toContain("alpha")
  const count = f.notices.length
  await f.start()
  expect(f.notices).toHaveLength(count)
})

test.each(["missing", "consumed", "expired"])(
  "#given completion state %s and separate git directory #when an identical copy diverges later #then the real folder is named",
  async (state) => {
    const f = await retainedFixture(true)
    const copy = f.save(f.record.runId, "New text")
    if (state === "missing") rmSync(f.completionsDir, { recursive: true })
    else
      writeFileSync(
        join(f.completionsDir, f.record.runId + ".json"),
        JSON.stringify({
          ...f.record,
          finishedAt: "2000-01-01T00:00:00Z",
          retainedFolder: join(f.kept, f.record.runId),
          delivery: { status: state === "expired" ? "pending" : "consumed" },
        }),
      )
    await f.start()
    expect(f.notices).toEqual([])
    if (state === "missing") rmSync(f.current)
    else writeFileSync(copy, "Late editor save")
    await f.start()
    await f.start()
    expect(f.notices).toHaveLength(1)
    expect(f.notices[0]).toContain(join(f.kept, f.record.runId))
  },
)

test("#given an interrupted delivery and only a consumed status #when the saved version still matches #then it is shown again", async () => {
  const f = await retainedFixture()
  f.save("alpha")
  const receipt = join(f.kept, "alpha", "notified.json")
  await f.start()
  const { version } = JSON.parse(readFileSync(receipt, "utf8"))
  writeFileSync(receipt, JSON.stringify({ version, delivery: { status: "consumed" } }))
  f.notices.length = 0
  await f.start()
  await f.start()
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("alpha")
})

test.each([false, true])(
  "#given a held reflection on a one-shot surface (%s) #when publishing #then leave its saved folder to the interactive scan",
  async (oneShot) => {
    const f = await retainedFixture()
    f.save(f.record.runId)
    rmSync(f.completionsDir, { recursive: true })
    const context = { ...f.context, oneShot }
    const live = {
      sessionId: "held",
      identityContext: context,
      api: {
        registerEntryRenderer() {},
        appendEntry(_type: string, data?: unknown) {
          f.entries.push(data)
        },
      },
    }
    const retainedFolder = join(f.kept, f.record.runId)
    await publishFinalizedReflectionRun({
      result: {
        runId: f.record.runId,
        outcome: "parent_dirty",
        integrationPending: true,
        notice: { ...f.record, retainedFolder, outcome: "parent_dirty" },
      },
      options: {
        identity: { id: context.identity, safeSlug: context.identity, paths: context.identityPaths },
        reservation: {
          readState: async () => ({}),
          complete: async (_, outcome) => ({ outcome }),
          releaseFailedLaunch: async () => {},
        },
        resolveModelRegistry: () => undefined,
        liveSession: () => live,
      },
      ensureRenderer() {},
      mergedMetadata: async () => ({}),
      warnedHealth: () => true,
    })

    expect(JSON.stringify(f.entries)).not.toContain("omo-kept")
    await f.start()
    expect(f.notices.join(" ")).toContain(retainedFolder)
    f.queue(f.record.runId)
    await f.start()
    expect(f.notices).toHaveLength(1)
  },
)

test("#given an RPC client ignores notify #when the terminal opens #then only the terminal can record delivery", async () => {
  const f = await retainedFixture()
  f.save("draft")
  const receipt = join(f.kept, "draft", "notified.json")
  await f.start("rpc")
  expect(f.notices.join(" ")).toContain(join(f.kept, "draft"))
  const consumedByRpc = existsSync(receipt)
  f.notices.length = 0
  await f.start()
  expect(f.notices.join(" ")).toContain(join(f.kept, "draft"))
  expect(consumedByRpc).toBe(false)
  expect(existsSync(receipt)).toBe(true)
  await f.start()
  expect(f.notices).toHaveLength(1)
})

test("#given several RPC sessions in one engine #when a new folder arrives #then notify once per folder without writing receipts", async () => {
  const f = await retainedFixture()
  f.save("first")
  await f.start("rpc")
  await f.start("rpc")
  expect(f.notices).toHaveLength(1)
  f.save("second")
  await Promise.all([f.start("rpc"), f.start("rpc")])
  expect(f.notices).toHaveLength(2)
  expect(f.notices[1]).toContain(join(f.kept, "second"))
  expect(f.notices[1]).not.toContain(join(f.kept, "first"))
  for (const id of ["first", "second"]) expect(existsSync(join(f.kept, id, "notified.json"))).toBe(false)
})

test.each([
  ["run", "present"],
  ["run", "dangling"],
  ["root", "present"],
  ["root", "dangling"],
])(
  "#given a linked kept %s #when the target is %s #then warn about the link without following it",
  async (kind, targetState) => {
    const f = await retainedFixture()
    f.save("draft")
    const link = kind === "root" ? f.kept : join(f.kept, "draft")
    const target = join(f.root, "moved")
    renameSync(link, target)
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")

    if (targetState === "dangling") rmSync(target, { recursive: true })
    await f.start()
    const text = f.notices.join(" ")
    expect(text).toContain(link)
    expect(text).toContain("unclear")
    expect(existsSync(join(target, ...(kind === "root" ? ["draft"] : []), "notified.json"))).toBe(false)
  },
)
