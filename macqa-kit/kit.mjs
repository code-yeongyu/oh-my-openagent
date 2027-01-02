#!/usr/bin/env bun
// The real-Mac run of MAC-QA.md. See README.md.

import { existsSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { measure, METRICS } from "./bench.mjs"
import { readBuild, replaced, seal } from "./lib/build.mjs"
import { after, before, tidy } from "./lib/clean.mjs"
import { run, until } from "./lib/exec.mjs"
import { refusal } from "./lib/gate.mjs"
import { desktop, machine, names, TOOLS } from "./lib/mac.mjs"
import { report } from "./lib/report.mjs"
import { save } from "./lib/store.mjs"
import { FAIL, failed, notRun, verdictOf } from "./lib/verdict.mjs"
import { BROWSERS } from "./lib/web.mjs"
import { ROWS, select } from "./rows.mjs"

const USAGE = `usage: bun kit.mjs plan
       bun kit.mjs seal <clean source tree> --bin <dir>
       bun kit.mjs preflight            --host <name> --bin <dir> [--baseline <dir>]
       bun kit.mjs run <row|all>        --host <name> --bin <dir> [--out <dir>] [--no-person]
       bun kit.mjs bench <before|after> --host <name> --bin <dir> --baseline <dir> [--out <dir>] [--n 10]
       bun kit.mjs report               [--out <dir>] [--bin <dir>]`

const OPTIONS = {
  host: { type: "string" },
  bin: { type: "string" },
  baseline: { type: "string" },
  out: { type: "string", default: "results" },
  n: { type: "string", default: "10" },
  "no-person": { type: "boolean", default: false },
}

function plan(say) {
  say("| Row | What | Input | About min |\n|---|---|---|---|")
  for (const { id, title, input, minutes } of ROWS) say(`| ${id} | ${title} | ${input} | ${minutes} |`)
  const sum = (rows) => rows.reduce((all, { minutes }) => all + minutes, 0)
  const isHand = ({ input }) => /real mouse|physical|VNC|unplugged/.test(input)
  say(`\nAll rows: about ${sum(ROWS)} min, of which a person is needed for ${sum(ROWS.filter(isHand))} min. No time here was measured on a Mac.`)
}

/** What is missing before a row can be judged at all. Empty when everything is there. */
async function missing({ bin, build }) {
  if (!build) return [`no build in ${bin}: run build.sh`]
  const faults = []
  const changed = replaced(bin, build)
  if (changed) faults.push(`${changed} is not the file that was built`)
  const seen = await desktop(bin)
  if (!seen) return [...faults, "the desk tool does not answer"]
  if (!seen.console) faults.push("this login session does not have the console")
  if (seen.locked) faults.push("the screen is locked")
  if (!seen.accessibility) faults.push("Accessibility is not granted to this terminal")
  const { seen: windows, listed, error } = seen.finder
  if (error !== 0 || (listed > 0 && windows === 0))
    faults.push(`accessibility sees ${windows} of the Finder's ${listed} windows (AXError ${error}): nothing can be measured in this session`)
  if (!seen.listen) faults.push("Input Monitoring is not granted to this terminal")
  if (!seen.screen) faults.push("Screen Recording is not granted to this terminal")
  if (seen.secureInput) faults.push("some application hides the keys (secure input)")
  return faults
}

async function runRow(ctx, row) {
  ctx.say(`\n=== row ${row.id}: ${row.title} [${row.input}]`)
  const started = new Date().toISOString()
  ctx.raw = []
  let cases
  const absent = row.needs.filter((name) => !existsSync(join(ctx.bin, name)))
  const faults = absent.length > 0 ? [`not built: ${absent.join(", ")}`] : await missing(ctx)
  if (faults.length > 0) cases = [notRun("preflight", faults.join("; "))]
  else {
    let was
    try {
      was = await before(ctx)
    } catch (error) {
      cases = [notRun("clean-before", error.message)]
    }
    if (was) {
      try {
        cases = await row.run(ctx)
      } catch (error) {
        cases = [failed("kit", error.stack ?? String(error))]
      }
      const left = await after(ctx, was)
      if (left.length > 0) cases = [...cases, failed("left-behind", left.join("; "))]
      const changed = replaced(ctx.bin, ctx.build)
      if (changed) cases = [...cases, failed("binaries", `${changed} changed during the row`)]
    }
    await tidy(ctx, was !== undefined)
  }
  const verdict = verdictOf(cases)
  const { sha, binaries } = ctx.build ?? { sha: "none", binaries: {} }
  const record = { verdict, sha, binaries, machine: ctx.machine, started, ended: new Date().toISOString(), cases, raw: ctx.raw }
  const path = save(ctx.out, "rows", row.id, record)
  for (const one of cases) ctx.say(`  ${one.verdict}  ${one.name}  ${one.facts}`)
  ctx.say(`=== row ${row.id}: ${verdict}  commit ${sha.slice(0, 10)}  engine ${(binaries["omo-computer-engine"] ?? "none").slice(0, 12)}  ${path}`)
  return verdict
}

async function bench(ctx, side, n) {
  const faults = await missing(ctx)
  if (faults.length > 0) throw new Error(faults.join("; "))
  const started = new Date().toISOString()
  const was = await before(ctx)
  const results = await measure(ctx, n)
  const left = await after(ctx, was)
  await tidy(ctx)
  for (const { id, title, limit } of METRICS) {
    const { values, why } = results[id]
    save(ctx.out, `bench-${side}`, id, { values, why, sha: ctx.build.sha, machine: ctx.machine, started, left })
    ctx.say(`${title}: ${values.length > 0 ? `min ${Math.min(...values)} of N=${values.length}: ${values.join(", ")}` : ""} ${why ?? ""} ${limit === undefined ? "" : `limit ${limit}`}`)
  }
  if (left.length > 0) ctx.say(`LEFT BEHIND: ${left.join("; ")}`)
  return left.length > 0 ? 1 : 0
}

/** The exit code: 0 when nothing failed and nothing was left out, 1 after a failure, 2 when refused, 3 when something was not run. */
export async function main(argv, deps = {}) {
  const { say = console.log, env = process.env, platform = process.platform, tools = TOOLS, hostEnv = {}, releaseHost = {}, browsers = BROWSERS } = deps
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  } catch (error) {
    say(`${error.message}\n${USAGE}`)
    return 2
  }
  const [command, what] = parsed.positionals
  const { values } = parsed
  const out = resolve(values.out)
  const bin = values.bin && resolve(values.bin)
  if (command === "plan") {
    plan(say)
    return 0
  }
  if (command === "report") {
    const { text, failed, notRun } = report(out, readBuild(bin)?.sha)
    say(text)
    if (existsSync(out)) writeFileSync(join(out, "report.md"), text)
    return failed > 0 ? 1 : notRun > 0 ? 3 : 0
  }
  if (command === "seal" && what && bin) {
    say(JSON.stringify(await seal(resolve(what), bin), null, 2))
    return 0
  }
  const known = command === "preflight" || (command === "run" && what) || (command === "bench" && /^(before|after)$/.test(what ?? ""))
  if (!known) {
    say(USAGE)
    return 2
  }
  const why = refusal({ platform, env, names: deps.names ?? (await names(tools)), host: values.host })
  if (why) {
    say(`REFUSED: ${why}`)
    return 2
  }
  if (!bin) {
    say(`--bin is missing\n${USAGE}`)
    return 2
  }
  const baseline = values.baseline && resolve(values.baseline)
  const side = command === "bench" && what === "before" ? baseline : bin
  if (!side) {
    say("--baseline is missing")
    return 2
  }
  const ctx = { bin: side, baseline, out, tools, say, hostEnv, releaseHost, browsers, env, hasPerson: !values["no-person"], build: readBuild(side), raw: [] }
  ctx.machine = await machine(side, tools)
  if (command === "preflight") {
    // Without a window of the Finder nothing shows whether accessibility answers here.
    await run(tools.open, [homedir()])
    const shown = await until(async () => (await desktop(ctx.bin))?.finder.listed > 0, 5_000, 100)
    const faults = await missing(ctx)
    if (!shown) faults.push("the Finder shows no window to look at")
    say(JSON.stringify({ sha: ctx.build?.sha, ...ctx.machine }, null, 2))
    say(faults.length > 0 ? `NOT READY: ${faults.join("; ")}` : "READY")
    return faults.length > 0 ? 2 : 0
  }
  if (command === "bench") return bench(ctx, what, Number(values.n))
  let rows
  try {
    rows = select(what)
  } catch (error) {
    say(error.message)
    return 2
  }
  const verdicts = []
  for (const row of rows) verdicts.push(await runRow(ctx, row))
  const { text } = report(out, ctx.build?.sha)
  if (existsSync(out)) writeFileSync(join(out, "report.md"), text)
  say(`\n${rows.map(({ id }, i) => `${id}: ${verdicts[i]}`).join("\n")}`)
  if (verdicts.includes(FAIL)) return 1
  return verdicts.every((verdict) => verdict === "PASS") ? 0 : 3
}

if (import.meta.main) {
  const awake = process.platform === "darwin" ? Bun.spawn(["/usr/bin/caffeinate", "-dimsu", "-w", String(process.pid)]) : undefined
  const code = await main(process.argv.slice(2))
  awake?.kill()
  process.exit(code)
}
