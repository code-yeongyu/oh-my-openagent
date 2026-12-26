/// <reference path="../../../../bun-test.d.ts" />
import { describe, expect, test } from "bun:test"
import { proposePlan, replan, evaluateGoal } from "./captain"
import { compactThreadRead, assertPathOnlyMedia } from "./compact-read"
import { assertCanRaiseLimit, checkDispatch, checkSpend } from "./limits"
import { evaluateSend } from "./messaging"
import type { SwarmNode, SwarmState } from "./types"
import { assertBlindVerifier, buildVerificationKit, recordVerdict } from "./verifier"
import { WakeCoalescer } from "./wake-coalesce"
import { resolveCloudSettings } from "./cloud-client"

const limits = { spendCapUsd: 100, crewMemoryGb: 64, allowedModels: ["anthropic/claude-opus-4-5"] }

describe("swarm limits", () => {
  test("#given spend at exactly the cap /#when checkSpend with a next step /#then blocked (no step starts at 100%)", () => {
    const verdict = checkSpend(limits, 100, 0)
    expect(verdict.blocked).toBe(true)
  })

  test("#given spend below cap /#when checkSpend /#then allowed", () => {
    expect(checkSpend(limits, 50, 10).blocked).toBe(false)
  })

  test("#given model outside allowlist /#when checkDispatch /#then blocked with model reason", () => {
    const verdict = checkDispatch({ limits, spentUsd: 0, runningMemoryGb: 0, model: "openai/gpt-5" })
    expect(verdict.blocked).toBe(true)
    if (verdict.blocked) expect(verdict.reason).toBe("model-not-allowed")
  })

  test("#given crew memory would exceed cap /#when checkDispatch launching /#then blocked", () => {
    const verdict = checkDispatch({
      limits,
      spentUsd: 0,
      runningMemoryGb: 60,
      model: "anthropic/claude-opus-4-5",
      nextCrewMemoryGb: 8,
    })
    expect(verdict.blocked).toBe(true)
    if (verdict.blocked) expect(verdict.reason).toBe("crew-memory")
  })

  test("#given an agent actor /#when raising a limit /#then refused; user actor allowed", () => {
    expect(() => assertCanRaiseLimit("sisyphus")).toThrow("only a person")
    expect(() => assertCanRaiseLimit("user")).not.toThrow()
  })
})

describe("captain planning", () => {
  test("#given a large sweep /#when proposePlan /#then pilot tier exists, ordered spend, probe forced", () => {
    const tiers = proposePlan({
      openIssueCount: 500,
      suggestedSpendUsd: 1000,
      suggestedCrewMemoryGb: 128,
      pilotThresholdIssues: 20,
      probeFirst: false,
    })
    expect(tiers.map((t) => t.name)).toEqual(["pilot", "suggested", "extended", "custom"])
    expect(tiers[0]!.spendCapUsd).toBeLessThan(tiers[2]!.spendCapUsd)
    expect(tiers[2]!.probeFirst).toBe(true)
  })

  test("#given awaiting-approval state /#when replan /#then wait-for-approval", () => {
    const state: SwarmState = {
      id: "s1",
      goal: "g",
      verificationBar: null,
      status: "awaiting_approval",
      limits,
      spentUsd: 0,
      runningMemoryGb: 0,
      crew: [],
      asks: [],
      createdAt: "",
      updatedAt: "",
    }
    expect(replan(state).kind).toBe("wait-for-approval")
  })

  test("#given step and metric anchors /#when evaluateGoal /#then met flags follow recorded rows", () => {
    expect(
      evaluateGoal({ anchor: { kind: "step", target: 3 }, doneIssues: 3, lastMetricValue: null, latestVerdictVerified: null }).met,
    ).toBe(true)
    expect(
      evaluateGoal({ anchor: { kind: "metric", name: "coverage", target: 90 }, doneIssues: 0, lastMetricValue: 80, latestVerdictVerified: null }).met,
    ).toBe(false)
    expect(
      evaluateGoal({ anchor: { kind: "verification", bar: "repro+control" }, doneIssues: 0, lastMetricValue: null, latestVerdictVerified: true }).met,
    ).toBe(true)
  })
})

describe("messaging topology", () => {
  const captain: SwarmNode = { id: "cap", tier: "captain", treeId: "cap", parentId: null, swarmId: "s1" }
  const crewA: SwarmNode = { id: "crew-a", tier: "crew", treeId: "crew-a", parentId: "cap", swarmId: "s1" }
  const sub1: SwarmNode = { id: "sub-1", tier: "subagent", treeId: "crew-a", parentId: "crew-a", swarmId: "s1" }
  const sub2: SwarmNode = { id: "sub-2", tier: "subagent", treeId: "crew-a", parentId: "crew-a", swarmId: "s1" }

  test("#given sibling subagents /#when sub sends to sibling /#then rejected as non-vertical", () => {
    const verdict = evaluateSend({ from: sub1, to: sub2, body: "hi" })
    expect(verdict.allowed).toBe(false)
  })

  test("#given subagent to parent /#when send /#then allowed vertical report", () => {
    expect(evaluateSend({ from: sub1, to: crewA, body: "done" }).allowed).toBe(true)
  })

  test("#given crew to crew /#when no_reply handoff /#then allowed and opens no reply turn", () => {
    const crewB: SwarmNode = { ...crewA, id: "crew-b", treeId: "crew-b" }
    const verdict = evaluateSend({ from: crewA, to: crewB, body: "status", noReply: true })
    expect(verdict.allowed).toBe(true)
    if (verdict.allowed) expect(verdict.handoff.noReply).toBe(true)
  })

  test("#given captain to captain across swarms /#when send /#then allowed peer", () => {
    const peer: SwarmNode = { ...captain, id: "cap-2", swarmId: "s2" }
    expect(evaluateSend({ from: captain, to: peer, body: "lock convoy" }).allowed).toBe(true)
  })
})

describe("blind verification", () => {
  const finding = {
    id: "f1",
    title: "auth bypass",
    finderModel: "anthropic/claude-opus-4-5",
    reproduction: "curl exploit",
    control: "curl benign",
    finderNotes: "SECRET FINDER NOTE",
  }

  test("#given a finding /#when buildVerificationKit /#then kit carries zero finder notes", () => {
    const kit = buildVerificationKit(finding)
    expect(JSON.stringify(kit)).not.toContain("SECRET FINDER NOTE")
    expect(kit.reproduction).toBe("curl exploit")
  })

  test("#given same-family verifier /#when assertBlindVerifier /#then refused", () => {
    expect(assertBlindVerifier("anthropic/a", "anthropic/b").ok).toBe(false)
    expect(assertBlindVerifier("anthropic/a", "openai/b").ok).toBe(true)
  })

  test("#given reproduced exploit but failed control /#when recordVerdict /#then not verified", () => {
    const verdict = recordVerdict({ finding, verifierModel: "openai/gpt-5", reproduced: true, controlPassed: false })
    expect(verdict.verified).toBe(false)
  })
})

describe("wake coalescing", () => {
  test("#given three non-urgent completions inside the hold /#when flushDue after window /#then one batch of three", () => {
    let now = 1000
    const coalescer = new WakeCoalescer({ holdMs: 3000, now: () => now })
    expect(coalescer.enqueue({ kind: "complete", threadId: "t1", summary: "a", at: now })).toBe("held")
    coalescer.enqueue({ kind: "complete", threadId: "t2", summary: "b", at: now })
    coalescer.enqueue({ kind: "progress", threadId: "t3", summary: "c", at: now })
    expect(coalescer.enqueue({ kind: "complete", threadId: "t1", summary: "a", at: now })).toBe("duplicate")
    expect(coalescer.flushDue()).toEqual([])
    now += 3000
    expect(coalescer.flushDue()).toHaveLength(3)
  })

  test("#given a failure during the hold /#when enqueue /#then immediate bypass", () => {
    const coalescer = new WakeCoalescer({ holdMs: 3000, now: () => 0 })
    coalescer.enqueue({ kind: "complete", threadId: "t1", summary: "a", at: 0 })
    expect(coalescer.enqueue({ kind: "failure", threadId: "t2", summary: "boom", at: 0 })).toBe("immediate")
  })
})

describe("compact parent reads", () => {
  test("#given 20 messages /#when compactThreadRead /#then header plus 12 newest, media as paths", () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
      role: "assistant",
      text: `m${i}`,
      drivePaths: i === 19 ? ["reports/final.md"] : [],
    }))
    const read = compactThreadRead({ title: "worker-1", messages })
    expect(read.header).toBe("worker-1")
    expect(read.messages).toHaveLength(12)
    expect(read.messages[0]!.text).toBe("m8")
    expect(read.omittedCount).toBe(8)
    expect(read.drivePaths).toEqual(["reports/final.md"])
  })

  test("#given an inline data payload /#when assertPathOnlyMedia /#then refused", () => {
    expect(() => assertPathOnlyMedia("data:image/png;base64,AAAA")).toThrow("Drive")
  })
})

describe("cloud settings resolution", () => {
  test("#given cloud config with credentials /#when resolveCloudSettings /#then configured; without creds not configured", () => {
    const configured = resolveCloudSettings({
      enabled: true,
      probe_first: true,
      pilot_threshold_issues: 20,
      wake_coalesce_ms: 3000,
      crew_vm_memory_gb: 8,
      max_concurrent_crews: 32,
      codemode_max_parallel: 16,
      cloud_enabled: true,
      cloud_base_url: "https://api.example.test",
      cloud_api_key: "k",
      cloud_org_id: "org1",
      cloud_captain_id: "jam1",
    })
    expect(configured.configured).toBe(true)
    expect(configured.enabled).toBe(true)
    const local = resolveCloudSettings(undefined)
    expect(local.enabled).toBe(false)
    expect(local.configured).toBe(false)
  })
})
