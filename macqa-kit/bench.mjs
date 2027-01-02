// The benchmarks. Both sides run the same code here; what a build cannot do reads "no before".

import { existsSync } from "node:fs"
import { join } from "node:path"
import { formRun } from "./lib/model.mjs"
import { openScene } from "./lib/scene.mjs"
import { leaseEnd, program } from "./rows.mjs"

const number = (text, name) => {
  const found = new RegExp(`\\b${name}=([0-9.]+)`).exec(text)
  return found && Number(found[1])
}

/** Every value of `name` in the facts of one case. */
const factsOf = (out, row, name) =>
  out.split("\n").filter((line) => line.startsWith(`ROW\t${row}\t`)).map((line) => number(line, name)).filter((value) => value !== null)

const NONE = { values: [], why: "no before" }

/** The guard's own cases, once per value. A run that failed says so beside its values. */
async function escapes(ctx, n) {
  const values = { yields: [], holds: [], lease: [] }
  let bad = 0
  for (let i = 0; i < n; i++) {
    const { out, code } = await program(ctx, "input_guard_live", ["run", join(ctx.bin, "guard-fixture")])
    if (code !== 0) bad++
    values.yields.push(...factsOf(out, "busy-session-yield-escape", "input_back_ms"))
    values.holds.push(...factsOf(out, "busy-session-hold-escape", "input_back_ms"))
    values.lease.push(...factsOf(out, "lease-yield-escape", "ended_ms"))
  }
  const why = bad > 0 ? `${bad} of ${n} runs had a failed case` : undefined
  return {
    "escape-yield": { values: values.yields, why },
    "escape-hold": { values: values.holds, why },
    "escape-lease": { values: values.lease, why },
  }
}

async function entries(ctx, n) {
  const scene = await openScene(ctx)
  try {
    const { out, err, code } = await program(ctx, "input_guard_live", ["entry-times", String(n), ...scene.args(scene.target)], 300_000)
    if (err.includes("usage:")) return { enter: NONE, restore: NONE }
    const of = (name) => out.split("\n").map((line) => line.split("\t")).filter(([kind, metric]) => kind === "BENCH" && metric === name).map((parts) => Number(parts[2]))
    const why = code === 0 ? undefined : err.trim().slice(-200)
    return { enter: { values: of("enter_ms"), why }, restore: { values: of("restore_ms"), why } }
  } finally {
    await scene.close()
  }
}

async function cancels(ctx, n) {
  if (!existsSync(join(ctx.bin, "live_session"))) return { cancel: NONE }
  const values = []
  for (let i = 0; i < n; i++) {
    const { end } = await leaseEnd(ctx, "cancel")
    if (end) values.push(end.ms)
  }
  return { cancel: { values, why: values.length < n ? `${n - values.length} of ${n} gave no time` : undefined } }
}

/** Two model runs a side: enough to count what must be zero, not enough for a claim about speed. */
async function forms(ctx) {
  const runs = [await formRun(ctx, 1), await formRun(ctx, 2)]
  const done = runs.filter(({ why }) => why === undefined)
  const why = runs.find((one) => one.why)?.why
  const of = (pick) => ({ values: done.map(pick), why })
  return {
    "form-fronts": of(({ frontChanges }) => frontChanges),
    "form-wrong": of(({ wrongFields }) => wrongFields),
    "form-seconds": of(({ seconds }) => seconds),
  }
}

export const METRICS = [
  { id: "escape-yield", title: "Escape to input returned, busy session, yield (ms)", limit: 500 },
  { id: "escape-hold", title: "Escape to input returned, busy session, hold (ms)", limit: 500 },
  { id: "escape-lease", title: "Escape to lease over (ms)", limit: 500 },
  { id: "enter", title: "Enter a window (ms)" },
  { id: "restore", title: "Return from it (ms)" },
  { id: "cancel", title: "Cancel to desktop back (ms)" },
  { id: "form-fronts", title: "Front changes during a background form", limit: 0 },
  { id: "form-wrong", title: "Wrong fields in that form", limit: 0 },
  { id: "form-seconds", title: "Form to submit (s), N=2: no speed claim" },
]

export async function measure(ctx, n) {
  const results = {}
  for (const work of [() => escapes(ctx, n), () => entries(ctx, n), () => cancels(ctx, n), () => forms(ctx)]) Object.assign(results, await work())
  return results
}
