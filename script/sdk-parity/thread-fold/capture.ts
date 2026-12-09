import { execFileSync } from "node:child_process"
import type { Captured } from "./proof"
import { join } from "node:path"
import type { EffectEvidence } from "../conformance"
import { normalizer } from "../normalize"

/** The command is run once per tree. Only the table and product in that tree supply the observed answers. */
export function captures(tree: string): Captured[] {
  return JSON.parse(
    execFileSync(process.execPath, [import.meta.path, tree], {
      cwd: tree,
      encoding: "utf8",
      maxBuffer: 32 << 20,
    }),
  )
}

async function main() {
  const tree = process.argv[2]
  if (!tree) throw Error("missing fixture tree")
  const load = (p: string) => import(join(tree, "script/sdk-parity", p + ".ts"))
  const registry = (await load("registry")) as typeof import("../registry")
  const runner = (await load("conformance-run")) as typeof import("../conformance-run")
  const fakes = (await load("fakes/setup")) as typeof import("../fakes/setup")
  const table = (await load("scenario-table")) as typeof import("../scenario-table")
  const definitions = table.loadScenarioTable().flatMap((f) => f.scenarios),
    rows = registry.allRows(registry.loadDomainFiles())
  const merged = !rows.some((r) => r.id === "threads.readAfterWait")
  const read = "threads.read",
    wait = "threads.readAfterWait",
    receipt = "threads.receipt"
  const selected = definitions.filter((s) =>
    merged
      ? s.row === read &&
        (s.id.startsWith(read + "/wait-") ||
          s.id.startsWith(read + "/receipt-") ||
          s.id.startsWith(read + "/waiting-read-refuses-"))
      : s.row === wait || s.row === receipt,
  )
  const before = definitions.find((s) => s.id === "threads.read/session-thread")
  if (!before) throw Error("missing retained session read control")
  selected.push(before)
  if (!merged) {
    const absent = definitions.find((s) => s.id === wait + "/no-wait")
    if (!absent) throw Error("missing source shape")
    selected.push({ ...absent, id: read + "/retained-before-fold", row: read, kind: "effect" })
  }
  const sandboxPairs: [string, string][] = []
  const actual = await runner.runEffectScenarios(
    rows,
    selected.map((s) => ({
      scenario: s,
      setup: () => {
        const f = fakes.scenarioSetup(s)
        if (f.sandbox)
          for (const form of new Set([f.sandbox, f.sandbox.replaceAll("\\", "/"), f.sandbox.replaceAll("/", "\\")]))
            sandboxPairs.push([JSON.stringify(form).slice(1, -1), "<sandbox>"])
        return f
      },
    })),
  )
  const compact = (r: EffectEvidence): unknown => ({
    member: r.member,
    row: r.row,
    kind: r.kind,
    input: r.input,
    code: r.code,
    answered: r.answered,
    observed: r.observed,
    unstable: r.unstableAnswer ?? false,
    threw: r.threw,
    steps: r.steps?.map(compact),
  })
  const clean = normalizer(sandboxPairs)
  const fix = (u: unknown) => JSON.parse(clean(JSON.stringify(u)))
  const output = selected.map((s, i) => {
    const record = actual[i]
    if (!record) throw Error(s.id)
    return { definition: s, actual: fix(compact(record)) }
  })
  console.log(JSON.stringify(output))
}
if (import.meta.main) await main()
