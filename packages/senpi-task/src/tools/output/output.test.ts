import { describe, expect, test } from "bun:test"

import type { ListScope, ListedTask } from "../../manager"
import type { ResolvedModelRecord, TaskRecord } from "../../state"
import { makeRecord } from "./__fixtures__/records"
import { runTaskOutput } from "./output"
import type { OutputManager, TaskOutputDeps, TaskOutputToolResult, TranscriptReadResult } from "./types"

function managerFrom(records: readonly TaskRecord[]): OutputManager {
  return {
    get: (taskId) => records.find((record) => record.task_id === taskId),
    list(scope: ListScope): readonly ListedTask[] {
      const filtered =
        scope.scope === "all" ? records : records.filter((record) => record.parent_session_id === scope.session_id)
      return filtered.map((record) => ({ record }))
    },
  }
}

function depsFrom(records: readonly TaskRecord[], reader?: () => TranscriptReadResult): TaskOutputDeps {
  return {
    manager: managerFrom(records),
    stateDir: "/tmp/state",
    now: () => Date.parse("2024-12-03T15:00:00.000Z"),
    transcriptReader: reader ?? (() => ({ entries: [], source: "none" })),
  }
}

function countingDeps(records: readonly TaskRecord[]): {
  deps: TaskOutputDeps
  listCalls(): number
  getCalls(): number
} {
  let lists = 0
  let gets = 0
  const deps: TaskOutputDeps = {
    manager: {
      get: (taskId) => {
        gets += 1
        return records.find((record) => record.task_id === taskId)
      },
      list(scope: ListScope): readonly ListedTask[] {
        lists += 1
        const filtered =
          scope.scope === "all"
            ? records
            : records.filter(
                (record) =>
                  record.parent_session_id === scope.session_id || record.root_session_id === scope.session_id,
              )
        return filtered.map((record) => ({ record }))
      },
    },
    stateDir: "/tmp/state",
    now: () => Date.parse("2024-12-03T15:00:00.000Z"),
    transcriptReader: () => ({ entries: [], source: "none" }),
  }
  return { deps, listCalls: () => lists, getCalls: () => gets }
}

function firstText(result: TaskOutputToolResult): string {
  const first = result.content[0]
  return first?.type === "text" ? first.text : ""
}

describe("runTaskOutput", () => {
  test("#given a completed task in tail mode #when read #then the last assistant text is present", async () => {
    // given
    const record = makeRecord({ task_id: "st_done", status: "completed", final_response: "all done" })
    const deps = depsFrom([record], () => ({
      entries: [
        { kind: "assistant", text: "starting the work" },
        { kind: "tool", tool: "bash", is_error: false },
        { kind: "assistant", text: "finished the work" },
      ],
      source: "event-log",
    }))

    // when
    const result = await runTaskOutput(deps, { task_id: "st_done", mode: "tail" }, "session-parent")

    // then
    expect(result.details.kind).toBe("transcript")
    if (result.details.kind === "transcript") {
      expect(result.details.transcript).toContain("finished the work")
      expect(result.details.source).toBe("event-log")
    }
  })

  test("#given a source-truncated transcript #when read #then the RPC-visible result reports truncation", async () => {
    const record = makeRecord({ task_id: "st_source_truncated", status: "completed" })
    const deps = depsFrom([record], () => ({
      entries: [{ kind: "assistant", text: "bounded transcript" }],
      source: "event-log",
      truncated: true,
    }))

    const result = await runTaskOutput(deps, { task_id: record.task_id, mode: "full" }, "session-parent")

    expect(result.details).toMatchObject({
      kind: "transcript",
      transcript: "assistant: bounded transcript",
      truncated: true,
    })
  })

  test("#given default mode #when read #then a status snapshot with final_response is returned", async () => {
    // given
    const record = makeRecord({ task_id: "st_done", status: "completed", final_response: "the answer" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_done" }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.final_response).toBe("the answer")
      expect(result.details.snapshot.status).toBe("completed")
    }
  })

  test("#given a nicknamed task #when read #then the nickname is preserved in structured status details", async () => {
    // given
    const record = makeRecord({ task_id: "st_nicknamed", name: "canonical-name", nickname: "Selene" })

    // when
    const result = await runTaskOutput(depsFrom([record]), { task_id: record.task_id }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot).toMatchObject({
        task_id: "st_nicknamed",
        name: "canonical-name",
        nickname: "Selene",
      })
    }
  })

  test("#given an unchanged nicknamed task #when status is read again #then no_progress retains the nickname", async () => {
    // given
    const record = makeRecord({ task_id: "st_nicknamed", nickname: "Selene" })
    const deps = depsFrom([record])
    const statusReads = new Map<string, string>()

    // when
    await runTaskOutput(deps, { task_id: record.task_id }, "session-parent", statusReads)
    const result = await runTaskOutput(deps, { task_id: record.task_id }, "session-parent", statusReads)

    // then
    expect(result.details).toMatchObject({ kind: "no_progress", nickname: "Selene" })
  })

  test("#given a task with a resolved model #when read #then status uses display plus reasoning details", async () => {
    // given
    const resolvedModel = {
      provider: "openai",
      model_id: "gpt-5.6-sol",
      display: "GPT-5.6 Sol",
      reasoning_effort: "high",
      variant: "xhigh",
      source: "category",
    } satisfies ResolvedModelRecord
    const record = {
      ...makeRecord({ task_id: "st_resolved", model: "openai/gpt-5.6-sol", status: "completed" }),
      resolved_model: resolvedModel,
    }
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_resolved" }, "session-parent")

    // then
    const text = firstText(result)
    expect(text).toContain("model GPT-5.6 Sol (reasoning high, variant xhigh)")
    expect(text).not.toContain("model openai/gpt-5.6-sol")
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.resolved_model).toEqual(resolvedModel)
    }
  })

  test("#given a task without a resolved model #when read #then status keeps raw model fallback", async () => {
    // given
    const record = makeRecord({ task_id: "st_raw", model: "anthropic/claude-sonnet-4-5", status: "completed" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_raw" }, "session-parent")

    // then
    const text = firstText(result)
    expect(text).toContain("model anthropic/claude-sonnet-4-5")
    expect(text).not.toContain("reasoning")
    expect(text).not.toContain("variant")
  })

  test("#given a lost task #when read #then a status view with a lost explanation and pid/session-dir breadcrumbs is returned without throwing", async () => {
    // given
    const record = makeRecord({ task_id: "st_lost", status: "lost", pid: 4242 })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_lost", mode: "tail" }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.lost).toBeDefined()
      expect(result.details.snapshot.lost?.pid).toBe(4242)
      expect(result.details.snapshot.lost?.session_dir).toContain("st_lost")
      expect(result.details.snapshot.lost?.explanation.length).toBeGreaterThan(0)
    }
  })

  test("#given a task owned by another session #when read #then it is not found (fail-closed scope)", async () => {
    // given
    const record = makeRecord({ task_id: "st_other", parent_session_id: "session-other" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_other", mode: "status" }, "session-parent")

    // then
    expect(result.details.kind).toBe("not_found")
  })

  test("#given no caller session #when read #then it fails closed as not found", async () => {
    // given
    const record = makeRecord({ task_id: "st_a", parent_session_id: "session-parent" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_a", mode: "status" }, undefined)

    // then
    expect(result.details.kind).toBe("not_found")
  })

  test("#given neither task_id nor name #when read #then invalid arguments are reported", async () => {
    // given
    const deps = depsFrom([])

    // when
    const result = await runTaskOutput(deps, { mode: "status" }, "session-parent")

    // then
    expect(result.details.kind).toBe("invalid_arguments")
  })

  test("#given a name instead of an id #when read #then the task is resolved by name", async () => {
    // given
    const record = makeRecord({ task_id: "st_named", name: "explorer", status: "completed", final_response: "found" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { name: "explorer", mode: "status" }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.task_id).toBe("st_named")
    }
  })

  test("#given a persisted_only record #when read in status mode #then the status text includes its recovery presentation", async () => {
    // given
    const record = makeRecord({ task_id: "st_susp", status: "running", residency_state: "persisted_only" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_susp" }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.residency_state).toBe("persisted_only")
      expect(result.details.snapshot.suspended).toBeDefined()
      expect(firstText(result)).toContain(
        result.details.snapshot.suspended?.explanation ?? "missing recovery presentation",
      )
    }
  })

  test("#given an rpc_detached record #when read in status mode #then the status text includes its recovery presentation", async () => {
    // given
    const record = makeRecord({ task_id: "st_susp", status: "running", residency_state: "rpc_detached" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_susp" }, "session-parent")

    // then
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") {
      expect(result.details.snapshot.residency_state).toBe("rpc_detached")
      expect(result.details.snapshot.suspended).toBeDefined()
      expect(firstText(result)).toContain(
        result.details.snapshot.suspended?.explanation ?? "missing recovery presentation",
      )
    }
  })

  test("#given a resident record #when read in status mode #then no suspended text appears (regression pin)", async () => {
    // given
    const record = makeRecord({ task_id: "st_live", status: "running", residency_state: "resident" })
    const deps = depsFrom([record])

    // when
    const result = await runTaskOutput(deps, { task_id: "st_live" }, "session-parent")

    // then
    expect(firstText(result)).not.toContain("suspended")
  })
})

// The shared daemon's loud fallback has to reach the human who asked for the child, not just a log
// file: a status view carries the session's deduped runner notices.
describe("runTaskOutput runner notices", () => {
  test("#given a session that fell back to in-process children #when a status view is read #then the reason appears once", async () => {
    // given
    const record = makeRecord({ task_id: "st_noticed", status: "running" })
    const deps: TaskOutputDeps = {
      ...depsFrom([record]),
      notices: () => ["host_unavailable:capability - task children run in this process: the daemon is older"],
    }

    // when
    const result = await runTaskOutput(deps, { task_id: "st_noticed" }, "session-parent")

    // then
    const text = firstText(result)
    expect(text.match(/host_unavailable:capability/g)).toHaveLength(1)
    expect(text).toContain("st_noticed")
  })

  test("#given a session with no runner notices #when a status view is read #then the text is unchanged", async () => {
    // given
    const record = makeRecord({ task_id: "st_quiet", status: "running" })

    // when
    const withNotices = await runTaskOutput(
      { ...depsFrom([record]), notices: () => [] },
      { task_id: "st_quiet" },
      "session-parent",
    )
    const without = await runTaskOutput(depsFrom([record]), { task_id: "st_quiet" }, "session-parent")

    // then
    expect(firstText(withNotices)).toBe(firstText(without))
  })
})

describe("runTaskOutput exact-id direct lookup", () => {
  test("#given an authorized exact task_id #when read #then the store is not enumerated and live last_seen_at rides the snapshot", async () => {
    const record: TaskRecord = {
      ...makeRecord({ task_id: "st_direct", status: "completed", final_response: "done" }),
      last_seen_at: "2024-12-03T14:59:00.000Z",
    }
    const { deps, listCalls, getCalls } = countingDeps([record])

    const result = await runTaskOutput(deps, { task_id: "st_direct", mode: "status" }, "session-parent")

    expect(getCalls()).toBe(1)
    expect(listCalls()).toBe(0)
    expect(result.details.kind).toBe("status")
    if (result.details.kind === "status") expect(result.details.snapshot.last_seen_at).toBe("2024-12-03T14:59:00.000Z")
  })

  test("#given a task owned through the root session #when read by exact id #then the direct lookup still hits without enumeration", async () => {
    const record = makeRecord({ task_id: "st_root", parent_session_id: "session-other", status: "completed" })
    const { deps, listCalls } = countingDeps([record])

    const result = await runTaskOutput(deps, { task_id: "st_root", mode: "status" }, "session-root")

    expect(listCalls()).toBe(0)
    expect(result.details.kind).toBe("status")
  })

  test("#given a foreign exact task_id #when read #then it falls back to enumeration and stays not found without leaking", async () => {
    const foreign = makeRecord({ task_id: "st_foreign", parent_session_id: "session-other" })
    const mine = makeRecord({ task_id: "st_mine", name: "mine", status: "completed" })
    const { deps, listCalls } = countingDeps([foreign, mine])

    const result = await runTaskOutput(deps, { task_id: "st_foreign", mode: "status" }, "session-parent")

    expect(listCalls()).toBe(1)
    expect(result.details.kind).toBe("not_found")
    if (result.details.kind === "not_found") expect(result.details.known_tasks).toEqual(["mine"])
  })

  test("#given a name instead of an id #when read #then resolution still enumerates the session scope", async () => {
    const record = makeRecord({ task_id: "st_named", name: "explorer", status: "completed" })
    const { deps, listCalls, getCalls } = countingDeps([record])

    const result = await runTaskOutput(deps, { name: "explorer", mode: "status" }, "session-parent")

    expect(getCalls()).toBe(0)
    expect(listCalls()).toBe(1)
    expect(result.details.kind).toBe("status")
  })

  test("#given a missing exact task_id #when read #then enumeration still reports the known tasks", async () => {
    const record = makeRecord({ task_id: "st_known", name: "known", status: "completed" })
    const { deps, listCalls } = countingDeps([record])

    const result = await runTaskOutput(deps, { task_id: "st_missing", mode: "status" }, "session-parent")

    expect(listCalls()).toBe(1)
    expect(result.details.kind).toBe("not_found")
    if (result.details.kind === "not_found") expect(result.details.known_tasks).toEqual(["known"])
  })
})
