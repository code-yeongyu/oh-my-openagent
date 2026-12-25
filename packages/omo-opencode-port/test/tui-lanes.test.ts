// given / when / then
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  LaneBoard,
  LaneFooterStatus,
  OmoLanesPage,
  deriveGuardState,
  footerLaneLine,
  formatLoopAge,
  laneBoardCountLines,
  laneBoardCounts,
  laneBoardGroupForStatus,
  laneBoardGroups,
  laneBoardLines,
  lanePageLines,
  parseBacklogSnapshots,
  parseGuardState,
  parseLaneSnapshots,
  parseLoopRunSummary,
  parseReceiptSnapshots,
  readDoriSnapshots,
  readGuardState,
  readLiveGuardState,
  readLoopSummary,
  resolveDoriSnapshotDirs,
  resolveDoriSnapshotRoots,
  laneBoardDrift,
  type LaneBoardGroupName,
  type LaneSnapshot,
} from "../src/tui/lanes.tsx"

function withTmpDir<T>(prefix: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(dir: string, name: string, body: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body))
}

function lane(key: string, status: string, extra: Record<string, unknown> = {}): LaneSnapshot {
  return { key, status, ...extra }
}

describe("laneBoardGroupForStatus", () => {
  test("#given every lane status #when mapped #then each status lands in its documented board group", () => {
    const table: Array<[string, LaneBoardGroupName]> = [
      ["waiting", "needsYou"],
      ["ready", "needsYou"],
      ["working", "working"],
      ["paused", "idle"],
      ["done-claimed", "doneClaimed"],
      ["verified-done", "doneClaimed"],
      ["lost", "offline"],
      ["closed", "other"],
      ["not-done", "other"],
      ["migrating", "other"],
      ["mystery-status", "other"],
      ["", "other"],
    ]
    for (const [status, group] of table) {
      expect(laneBoardGroupForStatus(status)).toBe(group)
    }
    expect(laneBoardGroupForStatus(undefined)).toBe("other")
    expect(laneBoardGroupForStatus(42)).toBe("other")
  })
})

describe("laneBoardGroups", () => {
  test("#given lanes in every status #when grouped #then group membership and counts match the mapping", () => {
    const lanes = [
      lane("wait-1", "waiting"),
      lane("ready-1", "ready"),
      lane("work-1", "working"),
      lane("pause-1", "paused"),
      lane("claimed-1", "done-claimed"),
      lane("verified-1", "verified-done"),
      lane("lost-1", "lost"),
      lane("closed-1", "closed"),
      lane("notdone-1", "not-done"),
      lane("migrating-1", "migrating"),
      lane("mystery-1", "mystery-status"),
    ]

    const groups = laneBoardGroups(lanes)

    expect(groups.needsYou.map((entry) => entry.key)).toEqual(["wait-1", "ready-1"])
    expect(groups.working.map((entry) => entry.key)).toEqual(["work-1"])
    expect(groups.idle.map((entry) => entry.key)).toEqual(["pause-1"])
    expect(groups.doneClaimed.map((entry) => entry.key)).toEqual(["claimed-1", "verified-1"])
    expect(groups.offline.map((entry) => entry.key)).toEqual(["lost-1"])
    expect(groups.other.map((entry) => entry.key)).toEqual(["closed-1", "notdone-1", "migrating-1", "mystery-1"])
    expect(laneBoardCounts(groups)).toEqual({ needsYou: 2, working: 1, idle: 1, doneClaimed: 2, offline: 1, other: 4 })
  })

  test("#given no lanes #when grouped #then every group is empty and counts are zero", () => {
    expect(laneBoardGroups([])).toEqual({ needsYou: [], working: [], idle: [], doneClaimed: [], offline: [], other: [] })
    expect(laneBoardGroups(null)).toEqual({ needsYou: [], working: [], idle: [], doneClaimed: [], offline: [], other: [] })
    expect(laneBoardCounts(null)).toEqual({ needsYou: 0, working: 0, idle: 0, doneClaimed: 0, offline: 0, other: 0 })
  })
})

describe("laneBoardDrift", () => {
  test("#given identical counts #when compared #then no banner", () => {
    const counts = { needsYou: 1, working: 2, idle: 0, doneClaimed: 0, offline: 0, other: 0 }
    expect(laneBoardDrift(counts, { ...counts })).toBeNull()
    expect(laneBoardDrift({ needsYou: 0 }, {})).toBeNull()
    expect(laneBoardDrift(null, undefined)).toBeNull()
  })

  test("#given changed counts #when compared #then one banner names each change in fixed group order", () => {
    const banner = laneBoardDrift(
      { working: 2, needsYou: 1, offline: 0 },
      { offline: 1, working: 1, needsYou: 3 },
    )
    expect(banner).toBe("Lanes changed: needs-you 1->3, working 2->1, offline 0->1")
  })

  test("#given a missing previous snapshot #when compared #then banner reads from zero counts", () => {
    expect(laneBoardDrift(undefined, { needsYou: 2, doneClaimed: 1 })).toBe(
      "Lanes changed: needs-you 0->2, done-claimed 0->1",
    )
    expect(laneBoardDrift({ needsYou: -4, working: Number.NaN }, { needsYou: 0, working: 0 })).toBeNull()
  })
})

describe("footerLaneLine", () => {
  test("#given no needs-you lanes and no optional state #when composed #then empty line", () => {
    expect(footerLaneLine({})).toBe("")
    expect(footerLaneLine({ needsYou: 0 })).toBe("")
    expect(footerLaneLine({ needsYou: 0, guardState: "  ", loopSummary: "" })).toBe("")
    expect(footerLaneLine(null)).toBe("")
  })

  test("#given only a needs-you count #when composed #then only the lane part renders", () => {
    expect(footerLaneLine({ needsYou: 2 })).toBe("lanes need you: 2")
  })

  test("#given guard and loop state #when composed #then absent parts are omitted and prefixes are stable", () => {
    expect(footerLaneLine({ guardState: "steady" })).toBe("guard: steady")
    expect(footerLaneLine({ needsYou: 1, guardState: " steady ", loopSummary: "hourly queued 3" })).toBe(
      "lanes need you: 1 | guard: steady | loop: hourly queued 3",
    )
    expect(footerLaneLine({ loopSummary: "loop: duty ok" })).toBe("loop: duty ok")
  })
})

describe("laneBoardLines", () => {
  test("#given grouped lanes #when rendered as lines #then headers, lane rows, and order are exact", () => {
    const groups = laneBoardGroups([
      lane("a-lane", "waiting"),
      lane("b-lane", "working"),
      lane("c-lane", "paused"),
      lane("d-lane", "lost"),
    ])

    expect(laneBoardLines(groups)).toEqual([
      "needs-you: 1",
      "  a-lane (waiting)",
      "working: 1",
      "  b-lane (working)",
      "idle: 1",
      "  c-lane (paused)",
      "done-claimed: 0",
      "offline: 1",
      "  d-lane (lost)",
      "other: 0",
    ])
  })

  test("#given a drift banner and inbox counts #when rendered #then banner leads and badges trail", () => {
    const groups = laneBoardGroups([lane("a-lane", "waiting")])

    const lines = laneBoardLines(groups, {
      driftBanner: "Lanes changed: needs-you 0->1",
      queuedCount: 2,
      heldCount: 1,
    })

    expect(lines[0]).toBe("Lanes changed: needs-you 0->1")
    expect(lines[lines.length - 1]).toBe("inbox queued: 2 | inbox held: 1")
    expect(laneBoardLines(groups, { queuedCount: 0, heldCount: 0 }).some((line) => line.includes("inbox"))).toBe(false)
  })

  test("#given no lanes #when rendered #then a single empty-state line", () => {
    expect(laneBoardLines(laneBoardGroups([]))).toEqual(["Lanes: none"])
    expect(laneBoardLines(null)).toEqual(["Lanes: none"])
  })

  test("#given a per-group cap #when rendered #then the hidden remainder is counted", () => {
    const groups = laneBoardGroups([lane("w1", "working"), lane("w2", "working"), lane("w3", "working")])

    const lines = laneBoardLines(groups, { maxPerGroup: 1 })

    expect(lines).toContain("  w1 (working)")
    expect(lines).toContain("  ... and 2 more")
    expect(lines).not.toContain("  w3 (working)")
  })

  test("#given counts without lane rows #when rendered #then only the count headers render", () => {
    expect(laneBoardCountLines({ needsYou: 2, offline: 1 })).toEqual([
      "needs-you: 2",
      "working: 0",
      "idle: 0",
      "done-claimed: 0",
      "offline: 1",
      "other: 0",
    ])
    expect(laneBoardCountLines(null)).toEqual(["Lanes: none"])
  })
})

describe("lanePageLines", () => {
  test("#given lanes, backlog, and receipts #when rendered #then section lines are exact", () => {
    const lines = lanePageLines({
      lanes: [lane("a-lane", "waiting", { placement: "web" }), lane("b-lane", "lost")],
      backlog: [{ id: "bk-1", status: "queued", title: "Fix login" }],
      receipts: [
        { id: "42@abc", verdict: "MERGE_OK" },
        { id: "43@def", status: "green" },
      ],
    })

    expect(lines).toEqual([
      "Lanes (2)",
      "  a-lane [waiting] web",
      "  b-lane [lost]",
      "Backlog (1)",
      "  bk-1 [queued] Fix login",
      "Receipts (2)",
      "  42@abc MERGE_OK",
      "  43@def [green]",
    ])
  })

  test("#given empty snapshot families #when rendered #then each section shows its none line", () => {
    expect(lanePageLines({})).toEqual([
      "Lanes (0)",
      "  none",
      "Backlog (0)",
      "  none",
      "Receipts (0)",
      "  none",
    ])
    expect(lanePageLines(null)).toEqual(lanePageLines({}))
  })
})

describe("parseLaneSnapshots", () => {
  test("#given a missing directory #when parsed #then empty list and no throw", () => {
    withTmpDir("omo-tui-lanes-missing-", (dir) => {
      expect(parseLaneSnapshots(join(dir, "does-not-exist"))).toEqual([])
      expect(parseLaneSnapshots(join(dir, "nope", "lanes"))).toEqual([])
    })
  })

  test("#given lane files with corrupt entries #when parsed from root or lanes dir #then valid lanes sort by key", () => {
    withTmpDir("omo-tui-lanes-parse-", (root) => {
      const lanesDir = join(root, "lanes")
      writeJson(lanesDir, "zeta.json", { key: "zeta", status: "waiting", placement: "web", nudgeCount: 2.7 })
      writeJson(lanesDir, "alpha.json", { key: "alpha", status: "working" })
      writeJson(lanesDir, "stem-only.json", { status: "paused" })
      writeJson(lanesDir, "broken.json", "{ not json")
      writeJson(lanesDir, "nostatus.json", { key: "nostatus" })
      writeJson(lanesDir, "alpha.reports.jsonl", "{\"key\":\"alpha\",\"status\":\"lost\"}\n")
      writeFileSync(join(lanesDir, "notes.md"), "ignored")

      const fromRoot = parseLaneSnapshots(root)
      const fromDir = parseLaneSnapshots(lanesDir)

      expect(fromRoot.map((entry) => entry.key)).toEqual(["alpha", "stem-only", "zeta"])
      expect(fromDir).toEqual(fromRoot)
      expect(fromRoot[2]).toMatchObject({ key: "zeta", status: "waiting", placement: "web", nudgeCount: 2 })
      expect(fromRoot[1]).toMatchObject({ key: "stem-only", status: "paused" })
    })
  })
})

describe("parseBacklogSnapshots", () => {
  test("#given a missing directory #when parsed #then empty list and no throw", () => {
    withTmpDir("omo-tui-lanes-backlog-missing-", (dir) => {
      expect(parseBacklogSnapshots(join(dir, "does-not-exist"))).toEqual([])
    })
  })

  test("#given backlog files with corrupt entries #when parsed #then valid items sort by id and notes are ignored", () => {
    withTmpDir("omo-tui-lanes-backlog-", (root) => {
      const backlogDir = join(root, "backlog")
      writeJson(backlogDir, "b-2.json", { title: "Second", state: "pending" })
      writeJson(backlogDir, "a-1.json", { id: "a-1", title: "First", status: "queued", laneKey: "fix-login" })
      writeJson(backlogDir, "broken.json", "not json")
      writeFileSync(join(backlogDir, "b-2.md"), "# Second")

      const items = parseBacklogSnapshots(root)
      const direct = parseBacklogSnapshots(backlogDir)

      expect(items.map((entry) => entry.id)).toEqual(["a-1", "b-2"])
      expect(direct).toEqual(items)
      expect(items[0]).toMatchObject({ id: "a-1", title: "First", status: "queued", laneKey: "fix-login" })
      expect(items[1]).toMatchObject({ id: "b-2", title: "Second", status: "pending" })
    })
  })
})

describe("parseReceiptSnapshots", () => {
  test("#given a missing directory #when parsed #then empty list and no throw", () => {
    withTmpDir("omo-tui-lanes-receipts-missing-", (dir) => {
      expect(parseReceiptSnapshots(join(dir, "does-not-exist"))).toEqual([])
    })
  })

  test("#given receipt files named pr-at-sha #when parsed #then filename parts fill gaps and inner fields win", () => {
    withTmpDir("omo-tui-lanes-receipts-", (root) => {
      const receiptsDir = join(root, "receipts")
      writeJson(receiptsDir, "42@abc123.json", { verdict: "MERGE_OK", laneKey: "fix-login" })
      writeJson(receiptsDir, "7@def456.json", { headSha: "zzz999", status: "green" })
      writeJson(receiptsDir, "broken.json", "{broken")

      const receipts = parseReceiptSnapshots(root)
      const direct = parseReceiptSnapshots(receiptsDir)

      expect(receipts.map((entry) => entry.id)).toEqual(["42@abc123", "7@def456"])
      expect(direct).toEqual(receipts)
      expect(receipts[0]).toMatchObject({ id: "42@abc123", pr: "42", sha: "abc123", verdict: "MERGE_OK", laneKey: "fix-login" })
      expect(receipts[1]).toMatchObject({ id: "7@def456", pr: "7", sha: "zzz999", status: "green" })
    })
  })
})

describe("readGuardState", () => {
  test("#given no guard snapshot #when read #then undefined and the footer omits the guard part", () => {
    withTmpDir("omo-tui-lanes-guard-", (root) => {
      expect(readGuardState(root)).toBeUndefined()
      expect(parseGuardState({ status: "busy" })).toBe("busy")
      expect(parseGuardState({ state: "   " })).toBeUndefined()
      expect(parseGuardState("busy")).toBeUndefined()
      expect(footerLaneLine({ guardState: readGuardState(root) })).toBe("")
    })
  })

  test("#given a guard snapshot #when read #then the trimmed state wins", () => {
    withTmpDir("omo-tui-lanes-guard-state-", (root) => {
      writeJson(root, "guard.json", { state: " steady " })
      expect(readGuardState(root)).toBe("steady")
    })
  })

  test("#given only a duty stop marker #when read #then stopped", () => {
    withTmpDir("omo-tui-lanes-guard-stop-", (root) => {
      writeJson(join(root, "duty"), "stop.json", {})
      expect(readGuardState(root)).toBe("stopped")
    })
  })
})

const LOOP_T0 = 1_760_000_000_000

function loopStage(status: unknown): Record<string, unknown> {
  return { name: "stage", status }
}

describe("formatLoopAge", () => {
  test("#given durations across every unit #when formatted #then the largest whole unit wins and junk reads 0s", () => {
    const table: Array<[unknown, string]> = [
      [0, "0s"],
      [45_000, "45s"],
      [59_999, "59s"],
      [60_000, "1m"],
      [12 * 60_000, "12m"],
      [59 * 60_000, "59m"],
      [3_600_000, "1h"],
      [23 * 3_600_000, "23h"],
      [86_400_000, "1d"],
      [49 * 3_600_000, "2d"],
      [-5_000, "0s"],
      [Number.NaN, "0s"],
      ["12m", "0s"],
    ]
    for (const [ageMs, expected] of table) {
      expect(formatLoopAge(ageMs)).toBe(expected)
    }
  })
})

describe("parseLoopRunSummary", () => {
  test("#given a finished run record #when summarized #then ok count, total, and age from finishedAt render", () => {
    const raw = {
      startedAt: LOOP_T0 - 13 * 60_000,
      finishedAt: LOOP_T0 - 12 * 60_000,
      stages: [loopStage("ok"), loopStage("ok"), loopStage("ok"), loopStage("ok"), loopStage("ok")],
    }
    expect(parseLoopRunSummary(raw, { now: LOOP_T0 })).toBe("loop: 5/5 ok 12m")
  })

  test("#given mixed and malformed stages #when summarized #then only literal ok statuses count and the age floors", () => {
    const raw = {
      finishedAt: LOOP_T0 - 45_000,
      stages: [loopStage("ok"), loopStage("due"), loopStage("skipped"), loopStage("failed"), "junk"],
    }
    expect(parseLoopRunSummary(raw, { now: LOOP_T0 })).toBe("loop: 1/5 ok 45s")
  })

  test("#given no finishedAt #when summarized #then startedAt, then mtimeMs, then no age at all", () => {
    const fromStarted = { startedAt: LOOP_T0 - 2 * 3_600_000, stages: [loopStage("ok")] }
    expect(parseLoopRunSummary(fromStarted, { now: LOOP_T0 })).toBe("loop: 1/1 ok 2h")

    const fromMtime = { stages: [loopStage("skipped")] }
    expect(parseLoopRunSummary(fromMtime, { now: LOOP_T0, mtimeMs: LOOP_T0 - 3 * 86_400_000 })).toBe("loop: 0/1 ok 3d")

    expect(parseLoopRunSummary({ stages: [loopStage("ok")] }, { now: LOOP_T0 })).toBe("loop: 1/1 ok")
    expect(parseLoopRunSummary({ finishedAt: LOOP_T0 + 60_000, stages: [loopStage("ok")] }, { now: LOOP_T0 })).toBe(
      "loop: 1/1 ok 0s",
    )
  })

  test("#given records without a stage list #when summarized #then undefined so the footer omits the loop part", () => {
    for (const raw of [null, "loop", {}, { stages: [] }, { stages: "ok" }, { stages: null }]) {
      expect(parseLoopRunSummary(raw, { now: LOOP_T0 })).toBeUndefined()
    }
  })
})

describe("readLoopSummary", () => {
  test("#given a missing runs directory #when read #then undefined and no throw", () => {
    withTmpDir("omo-tui-lanes-loop-missing-", (root) => {
      expect(readLoopSummary(root)).toBeUndefined()
      expect(readLoopSummary(join(root, "loop", "runs"))).toBeUndefined()
    })
  })

  test("#given run files whose names disagree with mtimes #when read #then the mtime-newest record wins", () => {
    withTmpDir("omo-tui-lanes-loop-newest-", (root) => {
      const runsDir = join(root, "loop", "runs")
      const olderPath = join(runsDir, "zzzz-later-name.json")
      const newerPath = join(runsDir, "aaaa-earlier-name.json")
      writeJson(runsDir, "zzzz-later-name.json", { stages: [loopStage("ok")] })
      writeJson(runsDir, "aaaa-earlier-name.json", { stages: [loopStage("ok"), loopStage("ok"), loopStage("skipped")] })
      // Records carry no timestamps, so the age also proves the mtime fallback.
      utimesSync(olderPath, new Date(LOOP_T0 - 2 * 3_600_000), new Date(LOOP_T0 - 2 * 3_600_000))
      utimesSync(newerPath, new Date(LOOP_T0 - 12 * 60_000), new Date(LOOP_T0 - 12 * 60_000))
      writeFileSync(join(runsDir, "notes.md"), "ignored")

      expect(readLoopSummary(root, { now: LOOP_T0 })).toBe("loop: 2/3 ok 12m")
      expect(readLoopSummary(join(root, "loop"), { now: LOOP_T0 })).toBe("loop: 2/3 ok 12m")
      expect(readLoopSummary(runsDir, { now: LOOP_T0 })).toBe("loop: 2/3 ok 12m")
    })
  })

  test("#given a corrupt newest file and a stageless middle file #when read #then the newest readable record wins", () => {
    withTmpDir("omo-tui-lanes-loop-corrupt-", (root) => {
      const runsDir = join(root, "loop", "runs")
      writeJson(runsDir, "oldest.json", { finishedAt: LOOP_T0 - 3_600_000, stages: [loopStage("ok")] })
      writeJson(runsDir, "middle.json", { finishedAt: LOOP_T0 - 60_000 })
      writeJson(runsDir, "newest.json", "{ not json")
      utimesSync(join(runsDir, "oldest.json"), new Date(LOOP_T0 - 3_600_000), new Date(LOOP_T0 - 3_600_000))
      utimesSync(join(runsDir, "middle.json"), new Date(LOOP_T0 - 60_000), new Date(LOOP_T0 - 60_000))
      utimesSync(join(runsDir, "newest.json"), new Date(LOOP_T0), new Date(LOOP_T0))

      expect(readLoopSummary(root, { now: LOOP_T0 })).toBe("loop: 1/1 ok 1h")
    })
  })
})

function guardProbes(loadavg: number, memFree: number, cpuCount = 4) {
  return { loadavg: () => loadavg, memFree: () => memFree, cpuCount: () => cpuCount }
}

describe("deriveGuardState", () => {
  test("#given the duty stop marker #when derived #then stopped wins over breaches and missing probes", () => {
    expect(deriveGuardState({ stopped: true, probes: guardProbes(99, 0.01) })).toBe("stopped")
    expect(deriveGuardState({ stopped: true, probes: null })).toBe("stopped")
  })

  test("#given probe breaches #when derived #then blocked names the breaching probe", () => {
    // 4 cpus x 1.5 = load limit 6; mem limit is a 0.10 ratio.
    expect(deriveGuardState({ probes: guardProbes(7, 0.5) })).toBe("blocked: load")
    expect(deriveGuardState({ probes: guardProbes(1, 0.05) })).toBe("blocked: mem")
    expect(deriveGuardState({ probes: guardProbes(7, 0.05) })).toBe("blocked: load,mem")
  })

  test("#given probes inside the limits, exactly at them, or under raised thresholds #when derived #then steady", () => {
    expect(deriveGuardState({ probes: guardProbes(1, 0.5) })).toBe("steady")
    expect(deriveGuardState({ probes: guardProbes(6, 0.1) })).toBe("steady")
    expect(deriveGuardState({ probes: guardProbes(7, 0.5), thresholds: { loadPerCpu: 3 } })).toBe("steady")
    expect(deriveGuardState({ probes: guardProbes(1, 0.05), thresholds: { memAvailableRatioMin: 0.04 } })).toBe("steady")
  })

  test("#given unavailable or invalid probes #when derived #then undefined unless an available probe breaches", () => {
    expect(deriveGuardState({ probes: null })).toBeUndefined()
    expect(deriveGuardState({ probes: {} })).toBeUndefined()
    expect(deriveGuardState({ probes: { loadavg: () => 1 } })).toBeUndefined()
    expect(deriveGuardState({ probes: { loadavg: () => 1, memFree: () => 0.5, cpuCount: () => 4 } })).toBe("steady")
    expect(
      deriveGuardState({
        probes: {
          loadavg: () => 1,
          memFree: () => {
            throw new Error("boom")
          },
          cpuCount: () => 4,
        },
      }),
    ).toBeUndefined()
    expect(
      deriveGuardState({
        probes: {
          loadavg: () => 7,
          memFree: () => {
            throw new Error("boom")
          },
          cpuCount: () => 4,
        },
      }),
    ).toBe("blocked: load")
    expect(deriveGuardState({ probes: { loadavg: () => Number.NaN, memFree: () => 0.5 } })).toBeUndefined()
    expect(deriveGuardState({ probes: { loadavg: () => 1, memFree: () => 1.5 } })).toBeUndefined()
  })
})

describe("readLiveGuardState", () => {
  test("#given a duty stop file #when read #then stopped wins over breaching probes and a guard snapshot", () => {
    withTmpDir("omo-tui-lanes-live-guard-stop-", (root) => {
      writeJson(join(root, "duty"), "stop.json", { reason: "harness maintenance" })
      writeJson(root, "guard.json", { state: "steady" })
      expect(readLiveGuardState(root, guardProbes(99, 0.01))).toBe("stopped")
    })
  })

  test("#given live probe readings #when read #then blocked and steady win over a guard snapshot", () => {
    withTmpDir("omo-tui-lanes-live-guard-probes-", (root) => {
      writeJson(root, "guard.json", { state: "steady" })
      expect(readLiveGuardState(root, guardProbes(1, 0.05))).toBe("blocked: mem")
      expect(readLiveGuardState(root, guardProbes(1, 0.5))).toBe("steady")
    })
  })

  test("#given unavailable probes #when read #then the guard snapshot is the fallback and no snapshot omits the part", () => {
    withTmpDir("omo-tui-lanes-live-guard-fallback-", (root) => {
      expect(readLiveGuardState(root, null)).toBeUndefined()
      writeJson(root, "guard.json", { state: " maintenance " })
      expect(readLiveGuardState(root, null)).toBe("maintenance")
      expect(footerLaneLine({ guardState: readLiveGuardState(root, null) })).toBe("guard: maintenance")
    })
  })

  test("#given derived guard and loop state #when composed #then the footer line carries every live part", () => {
    const line = footerLaneLine({
      needsYou: 1,
      guardState: deriveGuardState({ probes: guardProbes(1, 0.5) }),
      loopSummary: parseLoopRunSummary(
        { finishedAt: LOOP_T0 - 12 * 60_000, stages: [loopStage("ok"), loopStage("skipped")] },
        { now: LOOP_T0 },
      ),
    })
    expect(line).toBe("lanes need you: 1 | guard: steady | loop: 1/2 ok 12m")
  })
})

describe("resolveDoriSnapshotDirs", () => {
  test("#given explicit roots and an XDG env without trio #when resolved #then root order is doriDir, dataDir, new port root, legacy root", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/tmp/omo-w2f-absent-home-x", XDG_DATA_HOME: "/tmp/omo-w2f-absent-xdg-x" }
    const newRoot = join("/tmp/omo-w2f-absent-xdg-x", "opencode", "omo-port", "dori")
    const legacyRoot = join("/tmp/omo-w2f-absent-agent-x", "opencode-port", "dori")

    const agentDirs = resolveDoriSnapshotDirs({ agentDir: "/tmp/omo-w2f-absent-agent-x", env })
    expect(agentDirs.root).toBe(newRoot)
    expect(agentDirs.roots).toEqual([newRoot, legacyRoot])
    expect(agentDirs.candidates).toEqual([newRoot, legacyRoot])
    expect(resolveDoriSnapshotRoots({ agentDir: "/tmp/omo-w2f-absent-agent-x", env })).toEqual([newRoot, legacyRoot])
    expect(agentDirs.lanesDir).toBe(join(newRoot, "lanes"))
    expect(agentDirs.receiptsDir).toBe(join(newRoot, "receipts"))
    expect(resolveDoriSnapshotDirs({ dataDir: "/tmp/data-x", agentDir: "/tmp/omo-w2f-absent-agent-x", env }).root).toBe(
      join("/tmp/data-x", "dori"),
    )
    expect(resolveDoriSnapshotDirs({ doriDir: "/tmp/dori-x", dataDir: "/tmp/data-x", env }).root).toBe("/tmp/dori-x")

    const pagesDirs = resolveDoriSnapshotDirs({ pagesDir: join("/tmp/omo-w2f-absent-agent-y", "pages"), env })
    expect(pagesDirs.root).toBe(newRoot)
    expect(pagesDirs.roots).toEqual([newRoot, join("/tmp/omo-w2f-absent-agent-y", "opencode-port", "dori")])
  })
})

function seedSnapshotFamily(root: string, family: string, file: string, body: unknown): void {
  writeJson(join(root, family), file, body)
}

describe("dori candidate read order (new port root first, legacy fallback)", () => {
  test("#given data only under the new root #when snapshots read #then new lanes, backlog, and receipts win", () => {
    withTmpDir("omo-tui-lanes-newroot-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      seedSnapshotFamily(newRoot, "lanes", "new-lane.json", { key: "new-lane", status: "working" })
      seedSnapshotFamily(newRoot, "backlog", "new-item.json", { id: "new-item", title: "New", status: "queued" })
      seedSnapshotFamily(newRoot, "receipts", "1@newsha.json", { verdict: "MERGE_OK" })

      const dirs = resolveDoriSnapshotDirs({ agentDir, env })
      const snapshots = readDoriSnapshots(dirs.roots)

      expect(dirs.root).toBe(newRoot)
      expect(dirs.lanesDir).toBe(join(newRoot, "lanes"))
      expect(snapshots.lanes.map((entry) => entry.key)).toEqual(["new-lane"])
      expect(snapshots.backlog.map((entry) => entry.id)).toEqual(["new-item"])
      expect(snapshots.receipts.map((entry) => entry.id)).toEqual(["1@newsha"])
    })
  })

  test("#given data only under the legacy root #when snapshots read #then legacy families read through the fallback", () => {
    withTmpDir("omo-tui-lanes-legacyroot-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      const legacyRoot = join(agentDir, "opencode-port", "dori")
      seedSnapshotFamily(legacyRoot, "lanes", "legacy-lane.json", { key: "legacy-lane", status: "waiting" })
      seedSnapshotFamily(legacyRoot, "backlog", "legacy-item.json", { id: "legacy-item", status: "queued" })
      seedSnapshotFamily(legacyRoot, "receipts", "2@legacysha.json", { verdict: "MERGE_OK" })

      const dirs = resolveDoriSnapshotDirs({ agentDir, env })
      const snapshots = readDoriSnapshots(dirs.roots)

      expect(dirs.root).toBe(newRoot)
      expect(dirs.lanesDir).toBe(join(legacyRoot, "lanes"))
      expect(dirs.backlogDir).toBe(join(legacyRoot, "backlog"))
      expect(dirs.receiptsDir).toBe(join(legacyRoot, "receipts"))
      expect(snapshots.lanes.map((entry) => entry.key)).toEqual(["legacy-lane"])
      expect(snapshots.backlog.map((entry) => entry.id)).toEqual(["legacy-item"])
      expect(snapshots.receipts.map((entry) => entry.id)).toEqual(["2@legacysha"])
    })
  })

  test("#given the new root holds lanes only and legacy holds the rest #when read #then each family comes from its first existing root", () => {
    withTmpDir("omo-tui-lanes-mixedroot-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      const legacyRoot = join(agentDir, "opencode-port", "dori")
      seedSnapshotFamily(newRoot, "lanes", "new-lane.json", { key: "new-lane", status: "working" })
      seedSnapshotFamily(legacyRoot, "lanes", "legacy-lane.json", { key: "legacy-lane", status: "waiting" })
      seedSnapshotFamily(legacyRoot, "backlog", "legacy-item.json", { id: "legacy-item", status: "queued" })
      seedSnapshotFamily(legacyRoot, "receipts", "2@legacysha.json", { verdict: "MERGE_OK" })

      const dirs = resolveDoriSnapshotDirs({ agentDir, env })
      const snapshots = readDoriSnapshots(dirs.roots)

      expect(dirs.lanesDir).toBe(join(newRoot, "lanes"))
      expect(dirs.backlogDir).toBe(join(legacyRoot, "backlog"))
      expect(dirs.receiptsDir).toBe(join(legacyRoot, "receipts"))
      expect(snapshots.lanes.map((entry) => entry.key)).toEqual(["new-lane"])
      expect(snapshots.backlog.map((entry) => entry.id)).toEqual(["legacy-item"])
      expect(snapshots.receipts.map((entry) => entry.id)).toEqual(["2@legacysha"])
    })
  })

  test("#given an explicit doriDir plus new and legacy data #when read #then the explicit root wins", () => {
    withTmpDir("omo-tui-lanes-explicit-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const explicitRoot = join(dir, "explicit-dori")
      seedSnapshotFamily(explicitRoot, "lanes", "explicit-lane.json", { key: "explicit-lane", status: "working" })
      seedSnapshotFamily(join(xdg, "opencode", "omo-port", "dori"), "lanes", "new-lane.json", {
        key: "new-lane",
        status: "working",
      })
      seedSnapshotFamily(join(agentDir, "opencode-port", "dori"), "lanes", "legacy-lane.json", {
        key: "legacy-lane",
        status: "waiting",
      })

      const dirs = resolveDoriSnapshotDirs({ doriDir: explicitRoot, agentDir, env })
      const snapshots = readDoriSnapshots(dirs.roots)

      expect(dirs.root).toBe(explicitRoot)
      expect(snapshots.lanes.map((entry) => entry.key)).toEqual(["explicit-lane"])
    })
  })

  test("#given a dataDir option plus new and legacy data #when read #then the dataDir root wins over both", () => {
    withTmpDir("omo-tui-lanes-datadir-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const dataRoot = join(dir, "data-x", "dori")
      seedSnapshotFamily(dataRoot, "lanes", "data-lane.json", { key: "data-lane", status: "working" })
      seedSnapshotFamily(join(xdg, "opencode", "omo-port", "dori"), "lanes", "new-lane.json", {
        key: "new-lane",
        status: "working",
      })
      seedSnapshotFamily(join(agentDir, "opencode-port", "dori"), "lanes", "legacy-lane.json", {
        key: "legacy-lane",
        status: "waiting",
      })

      const dirs = resolveDoriSnapshotDirs({ dataDir: join(dir, "data-x"), agentDir, env })
      const snapshots = readDoriSnapshots(dirs.roots)

      expect(dirs.root).toBe(dataRoot)
      expect(snapshots.lanes.map((entry) => entry.key)).toEqual(["data-lane"])
    })
  })

  test("#given no candidate root has data #when snapshots read #then every family is empty", () => {
    withTmpDir("omo-tui-lanes-noroot-", (dir) => {
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: join(dir, "xdg-data") }
      const dirs = resolveDoriSnapshotDirs({ agentDir: join(dir, "agent"), env })

      expect(readDoriSnapshots(dirs.roots)).toEqual({ lanes: [], backlog: [], receipts: [] })
      expect(parseLaneSnapshots(dirs.roots)).toEqual([])
      expect(readLiveGuardState(dirs.roots, null)).toBeUndefined()
      expect(readLoopSummary(dirs.roots)).toBeUndefined()
    })
  })

  test("#given any agent-dir trio env #when roots resolve #then the new candidate equals the legacy root and dedupe leaves one root", () => {
    withTmpDir("omo-tui-lanes-trio-", (dir) => {
      const trioAgentDir = join(dir, "trio-agent")
      const legacyRoot = join(trioAgentDir, "opencode-port", "dori")
      seedSnapshotFamily(legacyRoot, "lanes", "trio-lane.json", { key: "trio-lane", status: "working" })
      for (const key of ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const) {
        const env: NodeJS.ProcessEnv = {
          [key]: trioAgentDir,
          HOME: join(dir, "home"),
          XDG_DATA_HOME: join(dir, "xdg-data"),
        }
        const dirs = resolveDoriSnapshotDirs({ agentDir: trioAgentDir, env })

        expect(dirs.roots).toEqual([legacyRoot])
        expect(dirs.root).toBe(legacyRoot)
        expect(readDoriSnapshots(dirs.roots).lanes.map((entry) => entry.key)).toEqual(["trio-lane"])
      }
    })
  })

  test("#given XDG_DATA_HOME without trio env #when roots resolve #then the new root sits under XDG instead of HOME", () => {
    withTmpDir("omo-tui-lanes-xdg-", (dir) => {
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const dirs = resolveDoriSnapshotDirs({ agentDir: join(dir, "agent"), env })

      expect(dirs.root).toBe(join(xdg, "opencode", "omo-port", "dori"))
      expect(dirs.roots[0]).toBe(join(xdg, "opencode", "omo-port", "dori"))
    })
  })

  test("#given guard data under legacy only #when live guard reads #then legacy is the fallback and a new guard wins once present", () => {
    withTmpDir("omo-tui-lanes-guardroots-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      const legacyRoot = join(agentDir, "opencode-port", "dori")
      writeJson(legacyRoot, "guard.json", { state: "maintenance" })

      const dirs = resolveDoriSnapshotDirs({ agentDir, env })
      expect(readLiveGuardState(dirs.roots, null)).toBe("maintenance")

      writeJson(newRoot, "guard.json", { state: "steady" })
      expect(readLiveGuardState(dirs.roots, null)).toBe("steady")
    })
  })

  test("#given loop runs under legacy only #when summary reads #then legacy yields it and a new run wins once present", () => {
    withTmpDir("omo-tui-lanes-looproots-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      const legacyRoot = join(agentDir, "opencode-port", "dori")
      writeJson(join(legacyRoot, "loop", "runs"), "run.json", {
        finishedAt: LOOP_T0 - 3_600_000,
        stages: [loopStage("ok")],
      })

      const dirs = resolveDoriSnapshotDirs({ agentDir, env })
      expect(readLoopSummary(dirs.roots, { now: LOOP_T0 })).toBe("loop: 1/1 ok 1h")

      writeJson(join(newRoot, "loop", "runs"), "run.json", {
        finishedAt: LOOP_T0 - 60_000,
        stages: [loopStage("ok"), loopStage("ok")],
      })
      expect(readLoopSummary(dirs.roots, { now: LOOP_T0 })).toBe("loop: 2/2 ok 1m")
    })
  })

  test("#given seeded lanes under both roots #when the v2 widget registers with env #then handle snapshots read the new root first", async () => {
    const mod = await import("../src/tui/index.tsx")
    withTmpDir("omo-tui-lanes-handle-new-", (dir) => {
      const agentDir = join(dir, "agent")
      const xdg = join(dir, "xdg-data")
      const env: NodeJS.ProcessEnv = { HOME: join(dir, "home"), XDG_DATA_HOME: xdg }
      const newRoot = join(xdg, "opencode", "omo-port", "dori")
      const pagesDir = join(agentDir, "pages")
      mkdirSync(pagesDir, { recursive: true })
      seedSnapshotFamily(newRoot, "lanes", "gamma.json", { key: "gamma", status: "working" })
      seedSnapshotFamily(join(agentDir, "opencode-port", "dori"), "lanes", "alpha.json", {
        key: "alpha",
        status: "waiting",
      })
      const ctx = {
        ui: {
          slot: (_claim: Record<string, unknown>) => () => {},
          router: {
            register: (_page: Record<string, unknown>) => () => {},
            navigate: (_destination: unknown) => {},
            current: () => undefined,
          },
          panel: {
            open: (_name: string) => true,
            close: () => {},
            current: () => undefined,
          },
        },
        keymap: { layer: (_factory: unknown) => () => {} },
        lifecycle: { onDispose: () => () => {} },
        data: { session: { message: { list: () => [] } } },
      }

      const handle = mod.registerTuiWidgetV2(ctx, { pagesDir, agentDir, env })

      expect(handle.doriDir).toBe(newRoot)
      expect(handle.pagesDir).toBe(pagesDir)
      expect(handle.laneSnapshots?.().map((entry) => entry.key)).toEqual(["gamma"])
      expect(() => handle.close()).not.toThrow()
    })
  })
})

describe("lane components (not invoked: needs a renderer)", () => {
  test("#given the lanes module #when imported #then the three components are functions", () => {
    expect(typeof LaneBoard).toBe("function")
    expect(typeof LaneFooterStatus).toBe("function")
    expect(typeof OmoLanesPage).toBe("function")
  })
})

function seedLaneHome(agentDir: string): void {
  const lanesDir = join(agentDir, "opencode-port", "dori", "lanes")
  writeJson(lanesDir, "beta.json", { key: "beta", status: "working" })
  writeJson(lanesDir, "alpha.json", { key: "alpha", status: "waiting" })
  writeJson(lanesDir, "broken.json", "{nope")
  mkdirSync(join(agentDir, "pages"), { recursive: true })
}

describe("v2 lane wiring (fake ctx)", () => {
  test("#given seeded lanes #when setup runs #then omo-lanes route, panel command, and handle snapshots are wired", async () => {
    const mod = await import("../src/tui/index.tsx")
    withTmpDir("omo-tui-lanes-v2-", (agentDir) => {
      seedLaneHome(agentDir)
      const pagesDir = join(agentDir, "pages")
      const slotAppends: string[] = []
      const routes: Array<Record<string, unknown>> = []
      const panelOpens: string[] = []
      let layerFactory: (() => Record<string, unknown>) | undefined
      const ctx = {
        ui: {
          slot: (claim: Record<string, unknown>) => {
            slotAppends.push(String(claim["append"]))
            return () => {}
          },
          router: {
            register: (page: Record<string, unknown>) => {
              routes.push(page)
              return () => {}
            },
            navigate: (_destination: unknown) => {},
            current: () => undefined,
          },
          panel: {
            open: (name: string) => {
              panelOpens.push(name)
              return true
            },
            close: () => {},
            current: () => undefined,
          },
        },
        keymap: {
          layer: (factory: () => Record<string, unknown>) => {
            layerFactory = factory
          },
        },
        lifecycle: { onDispose: () => () => {} },
        data: { session: { message: { list: () => [] } } },
      }

      const env: NodeJS.ProcessEnv = { HOME: join(agentDir, "home"), XDG_DATA_HOME: join(agentDir, "xdg-data") }
      const handle = mod.registerTuiWidgetV2(ctx, { pagesDir, agentDir, env })

      expect(handle.doriDir).toBe(join(agentDir, "xdg-data", "opencode", "omo-port", "dori"))
      expect(handle.laneSnapshots?.().map((entry) => entry.key)).toEqual(["alpha", "beta"])
      expect(slotAppends).toContain("sidebar.content")
      expect(slotAppends).toContain("prompt.footer.status")
      expect(slotAppends).toContain("home.footer.status")
      expect(slotAppends).toContain("session.panel")
      expect(routes.map((route) => route["name"])).toEqual(expect.arrayContaining(["omo-page", "omo-lanes"]))
      for (const route of routes) expect(typeof route["render"]).toBe("function")

      expect(layerFactory).toBeDefined()
      const layer = layerFactory!()
      const commands = layer["commands"] as Array<Record<string, unknown>>
      const lanesCommand = commands.find((command) => command["id"] === "omo.open-lanes")
      expect(lanesCommand).toBeDefined()
      expect(lanesCommand?.["palette"]).toBe(true)
      expect(lanesCommand?.["slash"]).toEqual({ name: "omo-lanes" })
      ;(lanesCommand?.["run"] as () => void)()
      expect(panelOpens).toEqual(["omo.lanes"])
      const pageCommand = commands.find((command) => command["id"] === "omo.open-page")
      ;(pageCommand?.["run"] as () => void)()
      expect(panelOpens).toEqual(["omo.lanes", "omo.page"])

      expect(() => handle.close()).not.toThrow()
      expect(() => handle.close()).not.toThrow()
    })
  })
})

describe("legacy lane wiring (fake api)", () => {
  test("#given seeded lanes #when tui widget registers #then slots exist and the handle reads lane snapshots", async () => {
    const mod = await import("../src/tui/index.tsx")
    withTmpDir("omo-tui-lanes-legacy-", (agentDir) => {
      seedLaneHome(agentDir)
      const pagesDir = join(agentDir, "pages")
      let slotKeys: string[] = []
      const routes: Array<{ name: string; render: unknown }> = []
      const disposeFns: Array<() => void> = []
      const api = {
        slots: {
          register: (plugin: { slots: Record<string, unknown> }) => {
            slotKeys = Object.keys(plugin.slots)
            return "fake-slot-id"
          },
        },
        route: {
          register: (list: Array<{ name: string; render: unknown }>) => {
            routes.push(...list)
            return () => undefined
          },
          navigate: (_name: string) => {},
        },
        command: {
          register: (_cb: () => Array<{ title: string; value: string }>) => () => undefined,
        },
        lifecycle: {
          onDispose: (fn: () => void) => {
            disposeFns.push(fn)
            return () => undefined
          },
        },
      }

      const env: NodeJS.ProcessEnv = { HOME: join(agentDir, "home"), XDG_DATA_HOME: join(agentDir, "xdg-data") }
      const handle = mod.registerTuiWidget(api, { pagesDir, agentDir, env })

      expect(slotKeys).toEqual(expect.arrayContaining(["sidebar_content", "app_bottom"]))
      expect(routes.map((route) => route.name)).toContain("omo-page")
      expect(handle.doriDir).toBe(join(agentDir, "xdg-data", "opencode", "omo-port", "dori"))
      expect(handle.laneSnapshots?.().map((entry) => entry.key)).toEqual(["alpha", "beta"])
      expect(disposeFns).toHaveLength(1)
      expect(() => disposeFns[0]?.()).not.toThrow()
      expect(() => handle.close()).not.toThrow()
    })
  })
})
