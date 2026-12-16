import { expect, test } from "bun:test"
import { callProblems } from "./conformance"
import { PORT_CONTEXT, runEffectScenarios } from "./conformance-run"
import { scenarioRuns, scenarioSetup } from "./fakes/setup"
import { allRows, loadDomainFiles } from "./registry"
import type { OmoSdkRoot } from "../../packages/omo-senpi/src/components/omo-sdk/contract"

const rows = allRows(loadDomainFiles())
const calls = ["threads.entries", "threads.messages", "threads.get", "threads.wait", "threads.unload", "threads.locate"]
for (const run of scenarioRuns(calls)) {
  test(`#given the SDK thread ports #when ${run.scenario.id} #then the effect and answer match`, async () => {
    const row = rows.find((item) => item.id === run.scenario.row)
    const [record] = await runEffectScenarios(rows, [run])
    if (!row || !record) throw new Error(run.scenario.id)
    expect(callProblems(row, record, PORT_CONTEXT)).toEqual([])
  })
}

for (const principal of [{ kind: "script" }, { kind: "session", session_id: "t-3" }] as const) {
  for (const code of ["cancelled", "timeout"]) {
    test(`#given ${principal.kind} locate #when ${code} during listing #then no late result wins`, async () => {
      const controller = new AbortController()
      const { root } = scenarioSetup(
        {
          id: "threads.locate/stop",
          row: "threads.locate",
          kind: "refusal",
          ...(principal.kind === "session" ? { principal } : {}),
          input: { thread: "t-1" },
          given: [{ port: "host", state: { listing_elapsed_ms: 10 } }],
          expect: [{ port: "host", op: "list_sessions" }],
        },
        {
          wrapHost: (host) => ({
            ...host,
            listView: async (request) => {
              if (code === "cancelled") controller.abort()
              if (!host.listView) throw new Error("no listing")
              return host.listView(request)
            },
          }),
        },
      )
      const options = code === "timeout" ? { deadline_ms: 5 } : { signal: controller.signal }
      expect(await (root as OmoSdkRoot).threads.locate({ thread: "t-1" }, options)).toMatchObject({
        kind: "error",
        error: { code },
      })
    })
  }
}
