// Reads the bun JUnit reports a macOS/Windows CI job uploads, for the release platform waiver (#15970).
// A report is candidate data: this only tokenizes tags and attributes, it never evaluates anything from it.
// CLI: node release-platform-junit.mjs <dir> prints { reports: [{ name, commit, tests, failures }] } for its *.xml files.

import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

function decode(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
    return ENTITIES[entity]
  })
}

function attributes(source) {
  const values = {}
  for (const match of source.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) values[match[1]] = decode(match[2])
  return values
}

/** One test's identity across platforms and runs: its file with forward slashes, its describe chain and its name. */
export function testKey(file, suites, name) {
  // Colour codes and runs of whitespace are presentation, not identity.
  const clean = (value) =>
    value
      .replace(/\u001b\[[0-9;]*m/g, "")
      .replace(/\s+/g, " ")
      .trim()
  return [clean(file.replaceAll("\\", "/")), ...suites.map(clean), clean(name)].join(" > ")
}

/**
 * Parses one bun JUnit report into { commit, tests, failures, files }: `commit` is the report's commit property (empty
 * when it has none), `tests` the root testsuites count, `failures` the sorted keys of every failed or errored test case
 * (bun reports a failed hook as a test case named "(unnamed)"), `files` every test file the report has a suite for. A
 * test file that throws while loading gets no suite and no failure at all, so the caller compares `files` across runs.
 * A <failure> outside any test case is keyed as the test "(file)" of its suite chain. Throws on anything that is not a
 * bun JUnit report, or one whose failure count differs from the failures it lists.
 */
export function parseJunit(xml) {
  const root = /<testsuites\b([^>]*)>/.exec(xml)
  if (!root) throw new Error("not a JUnit report: no <testsuites> element")
  const totals = attributes(root[1])
  const tests = Number(totals.tests)
  if (!Number.isInteger(tests) || tests < 0) throw new Error("the JUnit report has no test count")
  let listed = 0
  let commit = ""
  const failures = new Set()
  const files = new Set()
  const stack = []
  let testcase = null
  for (const match of xml.matchAll(/<(\/?)(testsuite|testcase|failure|error|property)\b([^>]*?)(\/?)>/g)) {
    const [, closing, tag, attrs, selfClosing] = match
    if (tag === "testsuite") {
      if (closing) stack.pop()
      else {
        const suite = attributes(attrs)
        if (suite.file) files.add(suite.file.replaceAll("\\", "/"))
        if (!selfClosing) stack.push(suite)
      }
      continue
    }
    if (tag === "property") {
      const property = attributes(attrs)
      if (property.name === "commit" && !commit) commit = property.value ?? ""
      continue
    }
    if (tag === "testcase") {
      if (closing) {
        testcase = null
        continue
      }
      const values = attributes(attrs)
      testcase = selfClosing ? null : values
      continue
    }
    if (closing) continue
    listed++
    const file = stack.find((suite) => suite.file)?.file
    if (!file) throw new Error(`a <${tag}> outside any file's testsuite`)
    const suites = stack.slice(1).map((suite) => suite.name ?? "")
    if (testcase) failures.add(testKey(file, suites, testcase.name ?? ""))
    else failures.add(testKey(file, suites, "(file)"))
  }
  if (stack.length !== 0) throw new Error("the JUnit report ends inside a testsuite")
  // A failure the report counts but does not list (or the reverse) cannot be matched to a waived test.
  const counted = Number(totals.failures ?? 0) + Number(totals.errors ?? 0)
  if (counted !== listed) throw new Error(`the JUnit report counts ${counted} failures but lists ${listed}`)
  return { commit, tests, failures: [...failures].sort(), files: [...files].sort() }
}

const COUNT = /^\s*(\d+) (pass|skip|todo|fail|errors?|expect\(\) calls|snapshots?\b.*)$/
const RAN = /^Ran (\d+) tests? across (\d+) files?\./

/**
 * Splits a GitHub job log into its steps (each starts at a "##[group]Run <command>" line) and reads every bun summary
 * block in each: the " N pass/skip/todo/fail/error(s)" lines right before "Ran N tests across M files.". Returns
 * [{ step, blocks: [{ ran, files, fail, errors }] }] in log order; the caller decides which blocks are bun's own.
 */
export function bunSummaries(log) {
  const steps = []
  let lines = []
  for (const raw of log.split("\n")) {
    const line = raw
      .replace(/\r$/, "")
      .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")
      .replace(/\u001b\[[0-9;]*m/g, "")
    if (line.startsWith("##[group]Run ")) {
      steps.push({ step: line.slice("##[group]".length), blocks: [] })
      lines = []
      continue
    }
    const ran = RAN.exec(line)
    if (ran && steps.length > 0) {
      const counts = { fail: 0, errors: 0 }
      for (let index = lines.length - 1; index >= 0; index--) {
        const count = COUNT.exec(lines[index] ?? "")
        if (!count) break
        if (count[2] === "fail") counts.fail += Number(count[1])
        if (count[2]?.startsWith("error")) counts.errors += Number(count[1])
      }
      steps.at(-1)?.blocks.push({ ran: Number(ran[1]), files: Number(ran[2]), ...counts })
    }
    lines.push(line)
  }
  return steps
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.argv[2] === "--summaries"
) {
  process.stdout.write(`${JSON.stringify({ steps: bunSummaries(readFileSync(process.argv[3] ?? "", "utf8")) })}\n`)
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".xml"))
    .sort()
  try {
    const reports = names.map((name) => ({ name, ...parseJunit(readFileSync(join(dir, name), "utf8")) }))
    process.stdout.write(`${JSON.stringify({ reports })}\n`)
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ problem: `unreadable JUnit report: ${error instanceof Error ? error.message : error}` })}\n`,
    )
  }
}
