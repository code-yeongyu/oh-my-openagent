import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"

import { buildCompletionDetails, completionMessageLines } from "../completion"
import type { DagNodeId, DagRunId } from "../dag/types"
import {
  CLONE_BASELINE_MISMATCH,
  createIsolationRuntime,
  type IsolationHandle,
  type IsolationRuntime,
} from "../isolation"
import type { RunnerOutcome } from "../runners/in-process/child-handle"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import { recordDetails } from "../tools/task/result-details"
import {
  WritingRunner,
  addSubmodule,
  cleanupIsolationProjects,
  isolatedSpec,
  isolationSettings,
  makeIsolationManager,
  run,
  tempGitRepo,
} from "./__fixtures__/isolation-fakes"
import { flush } from "./__fixtures__/manager-fakes"

afterEach(cleanupIsolationProjects)

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
}

/** A nested (non-submodule) repository inside the parent checkout, committed with `lib.txt`. */
function nestedRepo(repoRoot: string): string {
  const dir = join(repoRoot, "lib")
  mkdirSync(dir)
  git(dir, "init", "--initial-branch=main")
  git(dir, "config", "user.email", "fixture@example.com")
  git(dir, "config", "user.name", "Fixture")
  git(dir, "config", "core.autocrlf", "false")
  writeFileSync(join(dir, "lib.txt"), "lib\n")
  git(dir, "add", ".")
  git(dir, "commit", "-m", "lib")
  return dir
}

/**
 * The real runtime, except that the clone gets `file` with its committed content: it then lacks one uncommitted
 * parent change that the captured baseline holds. How a real clone can come to diverge is not modelled.
 */
function divergingRuntime(
  homeDir: string,
  file: { readonly path: string; readonly committed: string },
  cleanup?: IsolationRuntime["cleanup"],
): IsolationRuntime & { readonly handles: IsolationHandle[] } {
  const real = createIsolationRuntime({ homeDir })
  const handles: IsolationHandle[] = []
  return {
    ...real,
    handles,
    ensure: async (input) => {
      const handle = await real.ensure(input)
      handles.push(handle)
      // Written into the clone: an overlay clone shows whatever is written to the parent after it was made.
      const inRepo = relative(realpathSync.native(input.repoRoot), realpathSync.native(file.path))
      writeFileSync(join(handle.mergedDir, inRepo), file.committed)
      return handle
    },
    ...(cleanup === undefined ? {} : { cleanup }),
  }
}

async function startAndSettle(manager: ReturnType<typeof makeIsolationManager>["manager"], spec = isolatedSpec()) {
  const started = await manager.start(spec)
  expect(started.kind).toBe("started")
  if (started.kind !== "started") throw new Error("spawn refused")
  return started
}

describe("isolated child spawn", () => {
  test("#given an isolated child that writes a file #when it completes #then the write lands in the parent checkout and the clone is gone", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const { manager, store } = makeIsolationManager({ fixture, runner })

    const started = await startAndSettle(manager)
    const spawned = runner.startedSpecs[0]
    expect(spawned?.cwd).not.toBe(fixture.repoRoot)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("from the child\n")
    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(true)
    expect(typeof record.isolation?.merge_result?.duration_ms).toBe("number")
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
    expect(store.load(started.task_id)?.isolation?.merge_result?.kind).toBe("applied")
  })

  for (const [end, outcome, merged] of [
    ["finished", { status: "completed", finalResponse: "done" }, "applied"],
    ["failed", { status: "error", failure: { kind: "child_error", message: "boom" } }, "retained"],
  ] as const)
    test(`#given an isolated task that has ${end} #when it gets another message #then the send is refused and says what to do`, async () => {
      const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
      const { manager, store } = makeIsolationManager({ fixture: tempGitRepo(), runner })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, outcome as RunnerOutcome)
      expect((await terminal).isolation?.merge_result?.kind).toBe(merged)
      const before = store.load(task_id)

      const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file" })

      expect(sent).toMatchObject({
        kind: "admission_refused",
        reason: expect.stringMatching(/^isolated_not_revivable: /),
      })
      expect(sent).toMatchObject({ reason: expect.stringContaining("new task") })
      expect(store.load(task_id)).toEqual(before)
    })

  test("#given an isolated task whose changes are being captured #when it gets a message #then the send is refused", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const isolation = {
      ...runtime,
      async captureDelta(...args: Parameters<typeof runtime.captureDelta>) {
        const delta = await runtime.captureDelta(...args)
        // The spawn also captures one delta, to verify the clone before the child starts.
        if (runner.startedSpecs.length === 0) return delta
        entered.resolve()
        await resume.promise
        return delta
      },
    }
    const { manager } = makeIsolationManager({ fixture, runner, isolation })
    const { task_id } = await startAndSettle(manager)
    const terminal = manager.waitFor(task_id)
    runner.settle(task_id, { status: "completed", finalResponse: "done" })
    await entered.promise
    try {
      const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file", deliverAs: "steer" })
      expect(sent).toMatchObject({
        kind: "admission_refused",
        reason: expect.stringMatching(/^isolated_not_revivable: /),
      })
    } finally {
      resume.resolve()
    }
    expect((await terminal).isolation?.merge_result?.kind).toBe("applied")
  })

  for (const [end, outcome, merged] of [
    ["finished", { status: "completed", finalResponse: "done" }, "applied"],
    ["failed", { status: "error", failure: { kind: "child_error", message: "boom" } }, "retained"],
  ] as const)
    test(`#given an isolated task that has ${end} #when its child starts a run by itself #then the run is refused and the task stays as it ended`, async () => {
      const fixture = tempGitRepo()
      const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
      const store = createTaskRecordStore(ownedTaskState(fixture.projectDir))
      const answered = Promise.withResolvers<string>()
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        store: {
          ...store,
          appendEvent(id, event) {
            const written = store.appendEvent(id, event)
            if (event.type.startsWith("task_self_resume")) answered.resolve(event.type)
            return written
          },
        },
      })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, outcome as RunnerOutcome)
      const ended = await terminal
      expect(ended.isolation?.merge_result?.kind).toBe(merged)

      runner.handles.get(task_id)?.selfResume()

      expect(await answered.promise).toBe("task_self_resume_refused")
      const after = store.load(task_id)
      expect(after?.status).toBe(ended.status)
      expect(after?.notification.run_epoch).toBe(ended.notification.run_epoch)
    })

  test("#given a paused isolated task #when it gets a message #then its checkout is not called closed", async () => {
    const { manager, store } = makeIsolationManager({ fixture: tempGitRepo(), runner: new WritingRunner() })
    const { task_id } = await startAndSettle(manager)
    expect(store.transition(task_id, { type: "pause", timestamp: new Date().toISOString() }).applied).toBe(true)
    const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file" })
    expect(sent.kind).toBe("not_continuable")
  })

  test("#given an isolated task that still works #when it gets a message #then the child receives it", async () => {
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({ fixture: tempGitRepo(), runner })
    const { task_id } = await startAndSettle(manager)
    const sent = await manager.sendToTask({ idOrName: task_id, message: "one more file", deliverAs: "steer" })
    expect(sent.kind).toBe("steered")
  })

  test("#given a parent with a gitignored nested repository #when an isolated child completes #then its work lands and the clone is gone", async () => {
    const fixture = tempGitRepo()
    writeFileSync(join(fixture.repoRoot, ".git", "info", "exclude"), ".scratch/\n")
    const inner = join(fixture.repoRoot, ".scratch", "inner")
    mkdirSync(inner, { recursive: true })
    for (const args of [
      ["init", "-q"],
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "i",
        "--allow-empty",
      ],
    ]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: inner }).exitCode).toBe(0)
    }
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { backend: "rcopy" } }),
    })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.error).toBeUndefined()
    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("from the child\n")
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
    expect(existsSync(join(inner, ".git"))).toBe(true)
  })

  test("#given a completed isolated child #when the completion notification is built #then its details and rendered line carry the isolation outcome", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "child\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    const details = buildCompletionDetails(record)
    expect(details.isolation?.kind).toBe("applied")
    expect(details.isolation?.changes_applied).toBe(true)
    expect(details.isolation?.backend.length).toBeGreaterThan(0)
    expect((details.isolation?.summary_path ?? "").length).toBeGreaterThan(0)
    expect(completionMessageLines([details]).join("\n")).toContain(
      `isolation: applied via ${details.isolation?.backend}`,
    )

    const toolDetails = recordDetails(record, "spawn")
    expect(toolDetails.isolation?.kind).toBe("applied")
    expect(toolDetails.isolation?.files_changed).toBeGreaterThan(0)
  })

  test("#given the parent edited the same file during the run #when the child completes #then nothing is applied and the workspace is retained beside its patch", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    writeFileSync(join(fixture.repoRoot, "seed.txt"), "parent edit\n")

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.kind).toBe("not-applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")).toBe("parent edit\n")
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
    const base = record.isolation?.base_dir ?? ""
    const siblings = readdirSync(dirname(base))
    expect(siblings.some((entry) => entry.startsWith(`${basename(base)}.retained-`))).toBe(true)
  })

  test("#given a child that also edits a submodule #when it completes #then the edit lands in the parent's submodule and the clone is gone", async () => {
    const fixture = tempGitRepo()
    addSubmodule(fixture, "libs/sub")
    const runner = new WritingRunner([{ path: "libs/sub/b.txt", content: "child in the submodule\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(record.isolation?.merge_result?.omittedSubmodules).toBeUndefined()
    expect(readFileSync(join(fixture.repoRoot, "libs/sub/b.txt"), "utf8")).toBe("child in the submodule\n")
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
  })

  test("#given a submodule edit that conflicts with the parent's #when the child completes #then the rest is merged, the submodule is named and its edit is kept", async () => {
    const fixture = tempGitRepo()
    addSubmodule(fixture, "libs/sub")
    const runner = new WritingRunner([
      { path: "a.txt", content: "child\n" },
      { path: "libs/sub/b.txt", content: "child in the submodule\n" },
    ])
    const { manager, store } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    writeFileSync(join(fixture.repoRoot, "libs/sub/b.txt"), "the parent's\n")
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    await terminal

    const record = store.load(started.task_id)
    if (record === null) throw new Error("the record is gone")
    expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("child\n")
    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(record.isolation?.merge_result?.omittedSubmodules).toEqual(["libs/sub"])
    const kept = record.isolation?.merge_result?.retainedDir ?? ""
    expect(readFileSync(join(kept, "libs/sub/b.txt"), "utf8")).toBe("child in the submodule\n")
    expect(readFileSync(join(fixture.repoRoot, "libs/sub/b.txt"), "utf8")).toBe("the parent's\n")
    const lines = completionMessageLines([buildCompletionDetails(record)]).join("\n")
    expect(lines).toContain("libs/sub")
    expect(lines).toContain(kept)
  })

  test("#given a repository with a submodule #when the child leaves it alone #then nothing is named and the clone is gone", async () => {
    const fixture = tempGitRepo()
    addSubmodule(fixture, "libs/sub")
    const runner = new WritingRunner([{ path: "a.txt", content: "child\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.omittedSubmodules).toBeUndefined()
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
  })

  for (const [left, where, script, named] of [
    ["its edit in a stash", "", [["stash", "push", "--include-untracked"]], "stash@{0}"],
    [
      "a commit on another branch",
      "",
      [
        ["checkout", "-b", "topic"],
        ["add", "."],
        ["commit", "-m", "child"],
        ["checkout", "main"],
      ],
      "branch topic",
    ],
    ["its edit in a stash", "tools/nested", [["stash", "push", "--include-untracked"]], "tools/nested: stash@{0}"],
  ] as const)
    test(`#given a child that leaves ${left} in ${where || "the project"} #when it completes #then the result names it and its copy is kept`, async () => {
      const fixture = tempGitRepo()
      if (where !== "") {
        run(fixture.repoRoot, ["git", "clone", "--no-hardlinks", tempGitRepo().repoRoot, where])
        for (const [key, value] of [
          ["user.email", "fixture@example.com"],
          ["user.name", "Fixture"],
        ] as const)
          run(join(fixture.repoRoot, where), ["git", "config", key, value])
      }
      const runner = new WritingRunner([{ path: join(where, "work.txt"), content: "the only copy\n" }])
      const { manager, store } = makeIsolationManager({ fixture, runner })
      const started = await startAndSettle(manager)
      for (const args of script) run(join(runner.startedSpecs[0]?.cwd ?? "", where), ["git", ...args])
      const terminal = manager.waitFor(started.task_id)
      runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
      await terminal

      const record = store.load(started.task_id)
      if (record === null) throw new Error("the record is gone")
      expect(record.isolation?.merge_result?.parkedWork).toEqual([named])
      const kept = record.isolation?.merge_result?.retainedDir ?? ""
      expect(existsSync(join(kept, "seed.txt"))).toBe(true)
      const lines = completionMessageLines([buildCompletionDetails(record)]).join("\n")
      expect(lines).toContain(named)
      expect(lines).toContain(kept)
    })

  test.each([
    {
      name: "the root repository",
      target: (repoRoot: string) => join(repoRoot, "seed.txt"),
      committed: "seed\n",
      where: ".",
    },
    {
      name: "a nested repository",
      target: (repoRoot: string) => join(nestedRepo(repoRoot), "lib.txt"),
      committed: "lib\n",
      where: "lib",
    },
  ])(
    "#given a clone of $name prepared without an uncommitted parent change #when an isolated child is requested #then the spawn is refused before the child starts, the clone is removed and the parent work is intact",
    async ({ target, committed, where }) => {
      // given
      const fixture = tempGitRepo()
      const path = target(fixture.repoRoot)
      writeFileSync(path, "work\n")
      const isolation = divergingRuntime(fixture.homeDir, { path, committed })
      const runner = new WritingRunner()
      const { manager, store } = makeIsolationManager({ fixture, runner, isolation })

      // when
      const refused = await manager.start(isolatedSpec())

      // then
      expect(refused.kind).toBe("start_failed")
      if (refused.kind !== "start_failed") throw new Error("expected a refusal")
      expect(refused.failure_kind).toBe("isolation_unavailable")
      expect(refused.error_message).toContain(CLONE_BASELINE_MISMATCH)
      expect(refused.error_message).toContain(`(${where})`)
      expect(runner.startedSpecs).toHaveLength(0)
      expect(isolation.handles).toHaveLength(1)
      expect(existsSync(isolation.handles[0]?.baseDir ?? "")).toBe(false)
      expect(readFileSync(path, "utf8")).toBe("work\n")
      await flush()
      expect(store.list().records.every((record) => record.status !== "running")).toBe(true)
    },
  )

  test("#given a refused clone whose teardown fails #when the spawn is refused #then the refusal names the leftover clone and a later sweep may remove it", async () => {
    // given
    const fixture = tempGitRepo()
    const path = join(fixture.repoRoot, "seed.txt")
    writeFileSync(path, "work\n")
    const isolation = divergingRuntime(fixture.homeDir, { path, committed: "seed\n" }, () =>
      Promise.reject(new Error("device busy")),
    )
    const { manager } = makeIsolationManager({ fixture, runner: new WritingRunner(), isolation })

    // when
    const refused = await manager.start(isolatedSpec())

    // then
    if (refused.kind !== "start_failed") throw new Error("expected a refusal")
    const baseDir = isolation.handles[0]?.baseDir ?? ""
    expect(refused.error_message).toContain(CLONE_BASELINE_MISMATCH)
    expect(refused.error_message).toContain(baseDir)
    expect(refused.error_message).toContain("device busy")
    expect(existsSync(baseDir)).toBe(true)
    expect(readFileSync(path, "utf8")).toBe("work\n")

    // No child ran in it, so once its host is gone the sweep may remove it.
    const swept = await isolation.sweep(isolation.sweepRoots, { pidAlive: () => "dead" })
    expect(swept.reclaimed.map((path) => basename(path))).toEqual([basename(baseDir)])
    expect(existsSync(baseDir)).toBe(false)
  })

  test.each([
    { merge: "patch", kind: "applied" },
    { merge: "branch", kind: "branch-merged" },
  ] as const)(
    "#given a parent with staged, unstaged, untracked and nested uncommitted work #when a child that writes a new file completes in $merge mode #then it starts, its file is applied and the parent work is untouched",
    async ({ merge, kind }) => {
      // given
      const fixture = tempGitRepo()
      const lib = nestedRepo(fixture.repoRoot)
      writeFileSync(join(fixture.repoRoot, "seed.txt"), "unstaged\n")
      writeFileSync(join(fixture.repoRoot, "staged.txt"), "staged\n")
      git(fixture.repoRoot, "add", "staged.txt")
      writeFileSync(join(fixture.repoRoot, "untracked.txt"), "untracked\n")
      writeFileSync(join(lib, "lib.txt"), "nested work\n")
      const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
      const { manager } = makeIsolationManager({ fixture, runner })

      // when
      const started = await startAndSettle(manager, isolatedSpec({ merge }))
      const terminal = manager.waitFor(started.task_id)
      runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
      const record = await terminal

      // then
      expect(record.status).toBe("completed")
      expect(record.isolation?.merge_result?.kind).toBe(kind)
      expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("from the child\n")
      expect(readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")).toBe("unstaged\n")
      expect(readFileSync(join(fixture.repoRoot, "staged.txt"), "utf8")).toBe("staged\n")
      expect(readFileSync(join(fixture.repoRoot, "untracked.txt"), "utf8")).toBe("untracked\n")
      expect(readFileSync(join(lib, "lib.txt"), "utf8")).toBe("nested work\n")
    },
  )

  test("#given an isolated child that is cancelled #when it settles #then the delta is retained as artifacts and nothing is merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "abandoned\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "cancelled" })
    const record = await terminal

    expect(record.status).toBe("cancelled")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
  })

  for (const phase of ["capture", "apply", "cleanup"] as const) {
    test(`#given a completed child #when the manager cancels during ${phase} #then the terminal state agrees with the checkout`, async () => {
      const fixture = tempGitRepo()
      const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
      const store = createTaskRecordStore(ownedTaskState(fixture.projectDir))
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const receipt = Promise.withResolvers<void>()
      const pause = () => {
        entered.resolve()
        return resume.promise
      }
      const { manager } = makeIsolationManager({
        fixture,
        runner,
        isolation: {
          ...runtime,
          async captureDelta(dir, baseline) {
            const delta = await runtime.captureDelta(dir, baseline)
            // The spawn also captures one delta, to verify the clone before the child starts.
            if (phase === "capture" && runner.startedSpecs.length > 0) await pause()
            return delta
          },
          async merge(options) {
            const result = await runtime.merge(options)
            if (phase === "apply") await pause()
            return result
          },
          async cleanup(handle) {
            if (phase !== "cleanup") return runtime.cleanup(handle)
            await pause()
            throw new Error("workspace busy")
          },
        },
        store: {
          ...store,
          mutate(id, update) {
            const record = store.mutate(id, update)
            if (record?.isolation?.merge_result !== undefined) receipt.resolve()
            return record
          },
        },
      })
      const { task_id } = await startAndSettle(manager)
      const terminal = manager.waitFor(task_id)
      runner.settle(task_id, { status: "completed", finalResponse: "done" })
      await entered.promise
      const cancellation = manager.cancelTask(task_id)
      try {
        if (phase === "capture") await cancellation
      } finally {
        resume.resolve()
      }

      // A successful cancel can wake waiters before the retained patch has been written.
      const [cancel, observed] = await Promise.all([cancellation, terminal])
      if (phase === "capture") await receipt.promise
      const record = store.load(task_id)
      const result = record?.isolation?.merge_result
      const parent = readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")
      const actual = {
        cancel: cancel.kind,
        waiter: observed.status,
        status: record?.status,
        kind: result?.kind,
        applied: result?.changesApplied,
        parent,
      }
      if (phase === "capture") {
        expect(actual).toEqual({
          cancel: "cancelled",
          waiter: "cancelled",
          status: "cancelled",
          kind: "retained",
          applied: false,
          parent: "seed\n",
        })
        expect(readFileSync(result?.patchPath ?? "", "utf8")).toContain("+child edit")
      } else {
        expect(actual).toEqual({
          cancel: "noop",
          waiter: "completed",
          status: "completed",
          kind: "applied",
          applied: true,
          parent: "child edit\n",
        })
        expect(cancel).toMatchObject({ status: "completed" })
        if (phase === "cleanup") {
          expect(observed.isolation?.merge_result?.error).toContain("workspace busy")
        }
      }
    })
  }

  test("#given an isolated child that errors #when it settles #then the delta is retained and never merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "half done\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "error", failure: { kind: "child-turn-failed", message: "boom" } })
    const record = await terminal

    expect(record.status).toBe("error")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
  })

  test("#given task.isolation.enabled #when a child spawns without the parameter #then it is isolated, and an explicit isolated:false overrides it", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const inherited = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(inherited.kind).toBe("started")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)

    const overridden = await manager.start({
      prompt: "p",
      parent_session_id: "parent-1",
      depth: 1,
      category: "quick",
      isolated: false,
    })
    expect(overridden.kind).toBe("started")
    expect(runner.startedSpecs[1]?.cwd).toBe(fixture.repoRoot)
    if (overridden.kind === "started") expect(manager.get(overridden.task_id)?.isolation).toBeUndefined()
  })

  test("#given a cwd that is not a git checkout #when an isolated child is requested #then the spawn is refused typed, no record stays running and the lease is released", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      cwd: fixture.projectDir,
      config: isolationSettings({ default_concurrency: 1 }),
    })

    const refused = await manager.start(isolatedSpec())
    expect(refused.kind).toBe("start_failed")
    if (refused.kind !== "start_failed") throw new Error("expected a refusal")
    expect(refused.failure_kind).toBe("isolation_unavailable")
    expect(refused.error_message).toContain("not a git checkout")
    expect(runner.startedSpecs).toHaveLength(0)
    await flush()
    expect(store.list().records.every((record) => record.status !== "running")).toBe(true)

    const next = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(next.kind).toBe("started")
    if (next.kind === "started") expect(next.status).toBe("running")
  })

  test("#given task.isolation.enabled #when a DAG node spawns through the manager #then the node runs in a clone without any per-node field", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const started = await manager.startOwned(
      { prompt: "node work", parent_session_id: "parent-1", depth: 1, category: "quick" },
      { kind: "dag", runId: "run-1" as DagRunId, nodeId: "node-a" as DagNodeId, fingerprint: "fp-1" },
    )

    expect(started.kind).toBe("started")
    if (started.kind !== "started") throw new Error("node spawn refused")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)
    expect(store.load(started.task_id)?.spawn_spec?.cwd).toBe(store.load(started.task_id)?.isolation?.merged_dir)
  })

  test("#given a spawned isolated child #when its spawn spec is persisted #then the clone is recorded for a later rebuild and the baseline is on disk", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const record = store.load(started.task_id)

    expect(record?.spawn_spec?.cwd).toBe(record?.isolation?.merged_dir)
    expect(record?.isolation?.mode).toBe("patch")
    expect(record?.isolation?.apply).toBe(true)
    expect(existsSync(join(store.stateDir, "isolation", started.task_id, "baseline.json"))).toBe(true)
  })
})
