#!/usr/bin/env bun
/**
 *   bun script/emergency.ts --incident <issue URL> --reason <text> [--senpi-sha <senpi main commit>]
 *     [--senpi-receipt <ci-basis receipt id> | --senpi-prs <n,n>] [--desktop-version X.Y.Z]
 *     [--from queue|senpi|omo-pin|omo|desktop-pin|desktop] [--state <file>] [--wait-min 30] [--dry-run]
 * docs/reference/emergency-chain.md. Runs with the operator's gh session; the last stdout line is the state as JSON.
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { type ChainDeps, ChainStopped, runChain, type State, STEPS, type Step } from "./emergency-chain"

const isStep = (value: string): value is Step => STEPS.some((step) => step === value)

const deps: ChainDeps = {
  run: async (command, cwd) => {
    const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, stdout, stderr }
  },
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  log: (line) => console.error(line),
  tempDir: () => mkdtemp(join(tmpdir(), "omo-emergency-")),
}

try {
  const { values } = parseArgs({
    options: {
      incident: { type: "string", default: "" },
      reason: { type: "string", default: "" },
      "senpi-sha": { type: "string" },
      "senpi-receipt": { type: "string" },
      "senpi-prs": { type: "string" },
      "desktop-version": { type: "string" },
      from: { type: "string", default: "queue" },
      state: { type: "string", default: "emergency-state.json" },
      "wait-min": { type: "string", default: "30" },
      "dry-run": { type: "boolean", default: false },
    },
  })
  if (!isStep(values.from)) throw new ChainStopped(`--from is one of ${STEPS.join(", ")}`)
  const waitMinutes = Number(values["wait-min"])
  if (!Number.isFinite(waitMinutes) || waitMinutes <= 0) throw new ChainStopped("--wait-min must be a positive number")
  const saved: unknown = await readFile(values.state, "utf8").then(JSON.parse, () => ({}))
  const state: State = typeof saved === "object" && saved !== null ? Object.fromEntries(Object.entries(saved)) : {}
  const result = await runChain(
    deps,
    {
      incident: values.incident,
      reason: values.reason,
      senpiSha: values["senpi-sha"] ?? null,
      senpiReceipt: values["senpi-receipt"] ?? null,
      senpiPrs: values["senpi-prs"] ?? null,
      desktopVersion: values["desktop-version"] ?? null,
      from: values.from,
      dryRun: values["dry-run"],
      waitMinutes,
    },
    state,
    (next) => writeFile(values.state, `${JSON.stringify(next, null, 2)}\n`),
  )
  console.log(JSON.stringify({ step: "emergency-chain", dry_run: values["dry-run"], state: result }))
} catch (error) {
  const stopped = error instanceof ChainStopped
  const message = error instanceof Error ? error.message : String(error)
  console.error(`emergency: ${message}`)
  console.log(JSON.stringify({ ok: false, stopped, error: message }))
  process.exit(stopped ? 2 : 1)
}
