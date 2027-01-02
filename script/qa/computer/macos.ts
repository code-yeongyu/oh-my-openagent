#!/usr/bin/env bun
// Counts one run of the hosted macOS legs (computer-live-macos-legs.yml).
//   --legs <directory of downloaded records> --sha <commit the run tested>
// Prints one line per leg and one SET line per image. Exits 0 only when both sets are green.

import { coresOf, cutIn, readRecords, receiptsOf } from "./pool/macos-live-records.ts"
import { summarizeMacos } from "./pool/macos-live-set.ts"
import { IMAGES } from "./probes/hosted-macos-live-ledger.ts"

function main(argv: readonly string[]): number {
  const [legs, dir, commit, sha] = argv
  if (legs !== "--legs" || dir === undefined || commit !== "--sha" || sha === undefined) {
    console.error("usage: macos.ts --legs <directory> --sha <commit>")
    return 2
  }
  const records = readRecords(dir)
  const codes = IMAGES.map((image) => {
    console.log(`RUN ${image} sha=${sha}`)
    const own = records.filter((record) => record.image === image)
    const { lines, exitCode } = summarizeMacos(image, receiptsOf(image, own, sha), coresOf(own), cutIn(own))
    for (const line of lines) console.log(line)
    return exitCode
  })
  return Math.max(...codes)
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
