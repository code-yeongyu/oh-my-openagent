// The table a reader needs: every row of the plan, also those that never ran.

import { METRICS } from "../bench.mjs"
import { ROWS } from "../rows.mjs"
import { attempts } from "./store.mjs"
import { FAIL, NOT_RUN, PASS } from "./verdict.mjs"

const cell = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ")

function rowLine(out, row, sha) {
  const all = attempts(out, "rows", row.id)
  const last = all.at(-1)
  if (!last) return { verdict: NOT_RUN, line: [row.id, row.title, row.input, NOT_RUN, "never started"] }
  const isVoid = sha !== undefined && last.sha !== sha
  const verdict = isVoid ? NOT_RUN : last.verdict
  const facts = last.cases.map(({ name, verdict, facts }) => `${name}: ${verdict} ${facts}`).join("; ")
  const history = all.length > 1 ? ` [attempts: ${all.map((one) => one.verdict).join(", ")}]` : ""
  const why = isVoid ? `void: ran on ${last.sha.slice(0, 10)}. ` : ""
  return { verdict, last, line: [row.id, row.title, row.input, verdict, why + facts + history] }
}

export function report(out, sha) {
  const rows = ROWS.map((row) => rowLine(out, row, sha))
  const count = (verdict) => rows.filter((row) => row.verdict === verdict).length
  const seen = rows.find((row) => row.last)?.last
  const lines = ["# Real-Mac run", ""]
  if (seen) {
    const { macos, model, vm, host, displays } = seen.machine
    lines.push(`Commit ${sha ?? seen.sha}. ${host}, ${model}, macOS ${macos}, VM: ${vm}, displays: ${JSON.stringify(displays)}.`, "")
    lines.push("| Binary | sha256 |", "|---|---|")
    for (const [name, sum] of Object.entries(seen.binaries)) lines.push(`| ${name} | ${sum} |`)
    lines.push("")
  }
  lines.push(`**${count(PASS)} passed, ${count(FAIL)} failed, ${count(NOT_RUN)} not run, of ${rows.length} rows.**`, "")
  lines.push("| Row | What | Input | Verdict | Facts |", "|---|---|---|---|---|")
  for (const { line } of rows) lines.push(`| ${line.map(cell).join(" | ")} |`)
  lines.push("", "## Benchmarks", "", "| Metric | Limit | Before (min; all) | After (min; all) |", "|---|---|---|---|")
  for (const { id, title, limit } of METRICS) {
    const side = (name) => {
      const last = attempts(out, `bench-${name}`, id).at(-1)
      if (!last) return "not run"
      if (last.values.length === 0) return last.why
      return `${Math.min(...last.values)}; N=${last.values.length}: ${last.values.join(", ")}${last.why ? ` (${last.why})` : ""}`
    }
    lines.push(`| ${[title, limit ?? "none", side("before"), side("after")].map(cell).join(" | ")} |`)
  }
  return { text: `${lines.join("\n")}\n`, failed: count(FAIL), notRun: count(NOT_RUN) }
}
