#!/usr/bin/env bun
// Counts one run of the hosted Windows legs (computer-live-windows-lease.yml, run_live_set).
//   --legs <directory of downloaded records> --sha <commit the run tested>
// Prints one line per leg and one SET line per runner. Exits 0 only when both sets are green.

import { coresOf, readRecords, receiptsOf } from "./pool/windows-live-records.ts"
import { RUNNERS, type Runner, summarizeWindows } from "./pool/windows-live-set.ts"

function main(argv: readonly string[]): number {
  const [legs, dir, commit, sha] = argv
  if (legs !== "--legs" || dir === undefined || commit !== "--sha" || sha === undefined) {
    console.error("usage: windows.ts --legs <directory> --sha <commit>")
    return 2
  }
  const records = readRecords(dir)
  const runners: readonly Runner[] = ["x64", "arm64"]
  const codes = runners.map((runner) => {
    const images = [...new Set(records.filter((row) => row.runner === RUNNERS[runner].label).map((row) => row.image))]
    console.log(`RUN windows/${runner} sha=${sha} image=${images.join(",") || "none"}`)
    const { lines, exitCode } = summarizeWindows(runner, receiptsOf(runner, records, sha), coresOf(runner, records))
    for (const line of lines) console.log(line)
    return exitCode
  })
  return Math.max(...codes)
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
