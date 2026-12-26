// Copies the reference of the `computer` global, skill/SKILL.md, to every place that ships it. The text lives beside the
// kernels' helpers because it describes them: it is refused when it and the two kernels do not name the same ones.
// Run: bun run --cwd packages/omo-computer-prelude generate:skill (--check compares without writing)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

import { disagreements, kernelHelpers } from "./helper-names.ts"

const packageDir = join(import.meta.dirname, "..")
const COPIES = [join(packageDir, "../omo-senpi/skills/computer-use/SKILL.md")]

const text = readFileSync(join(packageDir, "skill/SKILL.md"), "utf8")
const problems = disagreements(await kernelHelpers(), text)

if (process.argv.includes("--check")) {
  for (const copy of COPIES) {
    if (existsSync(copy) && readFileSync(copy, "utf8") === text) continue
    problems.push(`${relative(packageDir, copy)} is stale; run bun run generate:skill`)
  }
} else if (problems.length === 0) {
  for (const copy of COPIES) {
    mkdirSync(dirname(copy), { recursive: true })
    writeFileSync(copy, text)
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"))
  process.exit(1)
}
