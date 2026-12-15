import { captures } from "./capture"
import { guidanceTraces } from "./guidance-trace"
import { guidanceProof } from "./vocabulary-outcome"
import { SCENARIOS } from "../scenarios"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { foldProof, caseDigest } from "./proof"
import { projectionRule } from "./projection"
import { receiptDebt } from "./receipt-debt"
import type { GateInput } from "../gate"
import type { ThreadProjectionProof } from "../gate-unresolved"
import type { EffectEvidence } from "../conformance"
import { runEffectScenarios } from "../conformance-run"
import { scenarioRuns } from "../fakes/setup"

const targets = ["threads.create", "threads.read", "threads.send"]

export async function checkThreadFold(
  tree: string,
  baseTree: string,
  base: GateInput["base"],
  head: GateInput["head"],
): Promise<ThreadProjectionProof | undefined> {
  const wait = base.rows?.find((r) => r.id === "threads.readAfterWait")
  if (!wait || head.rows.some((r) => r.id === wait.id)) return
  const before = captures(baseTree),
    after = captures(tree),
    r = foldProof(before, after, [...wait.scenarios.effect, ...wait.scenarios.refusal])
  const failures = [...r.failures]
  const clockPath = "packages/omo-senpi/src/components/thread/control/wait-settled.ts"
  const clockSource = readFileSync(join(baseTree, clockPath), "utf8")
  if (!clockSource.includes("const QUIET_MS = 3_000") || readFileSync(join(tree, clockPath), "utf8") !== clockSource)
    failures.push("remote wait must retain the merge-base quiet-grace clock implementation")
  if (!receiptDebt(base.unresolved ?? [], head.unresolved, head.rows))
    failures.push("connector X1b debt must move intact to the exact conditional branch of read")
  const evidence: EffectEvidence[] = await runEffectScenarios(
    head.rows,
    scenarioRuns(targets).filter((r) => r.scenario.id.includes("/deadline-")),
  )
  const marks: string[] = []
  for (const id of targets) {
    const b = base.rows?.find((r) => r.id === id),
      h = head.rows.find((r) => r.id === id)
    const tool = b?.tool[0]?.name
    const bt = base.tools.find((t) => t.name === tool),
      ht = head.tools.find((t) => t.name === tool)
    failures.push(...projectionRule(id, b, h, bt, ht, evidence))
    marks.push(
      id +
        "#projection-proof=" +
        caseDigest([b, bt]) +
        ":" +
        caseDigest([
          h,
          ht,
          evidence
            .filter((r) => r.row === id)
            .map((r) => ({
              member: r.member,
              code: r.code,
              input: r.input,
              ops: r.observed.map((c) => [c.port, c.op]),
            })),
        ]),
    )
  }
  const goldens = JSON.parse(readFileSync(join(baseTree, "script/sdk-parity/goldens.json"), "utf8"))
  const originalTraces = await guidanceTraces(baseTree)
  for (const trace of originalTraces)
    if (trace.ports.length || caseDigest({ result: trace.answer }) !== caseDigest(base.outcomes[trace.id]))
      failures.push(trace.id + ": original registered call changed effects or answer")
  const guidance = guidanceProof(SCENARIOS, base, head, await guidanceTraces(), goldens)
  failures.push(...guidance.failures)
  marks.push(...guidance.marks)
  const fold = wait.id + "#fold-proof=" + r.before + ":" + r.after
  if (failures.length) return { failures, marks: [], rows: [] }
  return { failures, marks: [fold, ...marks], rows: targets, fold, guidance: guidance.pairs }
}
