import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { projectionRule } from "./projection"
import { receiptDebt } from "./receipt-debt"
import { allRows, loadDomainFiles } from "../registry"
import { discoverOmoTools } from "../tool-registry"
import { runEffectScenarios } from "../conformance-run"
import { scenarioRuns } from "../fakes/setup"
import type { Row } from "../schema"
import type { DiscoveredTool } from "../tool-check"
import type { EffectEvidence } from "../conformance"
const before: Row[] = JSON.parse(readFileSync(new URL("./descriptor-base-rows.json", import.meta.url), "utf8"))
const original: DiscoveredTool[] = JSON.parse(
  readFileSync(new URL("./guidance-base-tools.json", import.meta.url), "utf8"),
)
const head = allRows(loadDomainFiles())

test("only exact declared row/field/surface transformations qualify, with their real short/long deadline effects", async () => {
  const tools = await discoverOmoTools(),
    ids = before.map((r) => r.id)
  const ev = await runEffectScenarios(
    head,
    scenarioRuns(ids).filter((r) => r.scenario.id.includes("/deadline-")),
  )
  for (const b of before) {
    const h = head.find((r) => r.id === b.id),
      name = b.tool[0]?.name,
      bt = original.find((t) => t.name === name),
      ht = tools.find((t) => t.name === name)
    if (!h || !ht) throw Error(b.id)
    const call = (r: Row = h, t: DiscoveredTool = ht, rec = ev) => projectionRule(b.id, b, r, bt, t, rec)
    expect(call()).toEqual([])
    for (const phase of ["baseline", "before", "enough"])
      expect(
        call(
          h,
          ht,
          ev.map((e) =>
            e.scenario === b.id + "/deadline-" + phase ? { ...e, setup: { wait: { deadline_ms: 1 } } } : e,
          ),
        ),
      ).not.toEqual([])
    const swapped = structuredClone(h)
    Object.defineProperty(swapped, "slices", { value: Object.fromEntries(h.slices.map((s, i) => [i, s])) })
    expect(call(swapped)).toEqual([b.id + ": row changed outside exact vocabulary/fold transform"])
    expect(call({ ...h, today: "yes" })).not.toEqual([])
    expect(
      call(h, {
        ...ht,
        parameters: { ...ht.parameters, properties: { ...ht.parameters.properties, timeout: { type: "number" } } },
      }),
    ).not.toEqual([])
    expect(
      call(
        h,
        ht,
        ev.filter((e) => e.scenario !== b.id + "/deadline-before"),
      ),
    ).not.toEqual([])
    expect(
      call(
        h,
        ht,
        ev.map((e) =>
          e.scenario === b.id + "/deadline-before"
            ? { ...e, observed: [...e.observed, { port: "host", op: "wake", args: {} }] }
            : e,
        ),
      ),
    ).not.toEqual([])
    if (b.id === "threads.send") {
      const mutations = [
        (calls: EffectEvidence["observed"]) => calls.filter((c) => c.port !== "host" || c.op !== "wake"),
        (calls: EffectEvidence["observed"]) =>
          calls.map((c) => (c.op === "wake" ? { ...c, args: { ...c.args, thread: "other" } } : c)),
        (calls: EffectEvidence["observed"]) =>
          calls.map((c) => (c.op === "insert_delivery" ? { ...c, port: "host" } : c)),
        (calls: EffectEvidence["observed"]) => [...calls, ...calls.filter((c) => c.op === "wake")],
        (calls: EffectEvidence["observed"]) => [
          ...calls,
          { port: "store", op: "insert_delivery", args: { thread: "other", mode: "auto" } },
        ],
      ]
      for (const scenario of ["deadline-baseline", "deadline-enough"])
        for (const mutate of mutations)
          expect(
            call(
              h,
              ht,
              ev.map((e) => (e.scenario === b.id + "/" + scenario ? { ...e, observed: mutate(e.observed) } : e)),
            ),
          ).not.toEqual([])
      expect(
        call(
          h,
          ht,
          ev.map((e) =>
            e.scenario === b.id + "/deadline-enough" ? { ...e, expect: e.expect.filter((c) => c.op !== "wake") } : e,
          ),
        ),
      ).not.toEqual([])
    }
  }
  const gap = {
    id: "threads.receipt",
    slice: "X1b",
    gap: "A connector may read only its own retained receipt; that trusted sender identity is deferred to X1b (amendment 12).",
    issue: "#14954",
  }
  expect(receiptDebt([gap], [{ ...gap, id: "threads.read" }], head)).toBe(true)
  expect(receiptDebt([gap], [{ ...gap, id: "threads.read", gap: "all transcript reads" }], head)).toBe(false)
  expect(receiptDebt([gap], [], head)).toBe(false)
})
