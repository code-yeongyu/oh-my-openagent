import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeTestPath } from "./ci-platform-related.mjs"

export function checkCoverage(files, timings, junit) {
  const seen = new Set(Object.keys(timings.files).map((file) => file.replaceAll("\\", "/")))
  if (timings.version !== 1 || seen.size !== files.length || files.some((file) => !seen.has(file))) {
    throw new Error("Bun timing record does not cover exactly the selected files")
  }
  const header = /<testsuites [^>]+>/.exec(junit)?.[0] ?? ""
  const count = (field) => Number(new RegExp(field + '="(\\d+)"').exec(header)?.[1])
  if (!(count("tests") > count("skipped")) || count("failures") !== 0) throw new Error("No passing platform tests")
}

export function runRelated(files, { run, read, dir, platform = process.platform }) {
  if (!Array.isArray(files) || !files.length || !files.every(safeTestPath))
    throw new Error("Invalid platform test selection")
  const nodeTests = []
  const bunTests = []
  for (const file of files) {
    const suite = /(?:from\s*|import\s*\(|require\s*\()["']node:test["']/.test(read(file)) ? nodeTests : bunTests
    suite.push(file)
  }
  if (bunTests.length) {
    const timings = join(dir, "timings.json")
    const junit = join(dir, "result.xml")
    run("bun", [
      "test",
      // The limits of the full suites: windows-ci-telemetry.ps1, and the test script in package.json elsewhere.
      "--timeout=" + (platform === "win32" ? 30000 : 20000),
      "--timings=" + timings,
      "--update-timings",
      "--reporter=junit",
      "--reporter-outfile=" + junit,
      ...bunTests.map((file) => "./" + file),
    ])
    checkCoverage(bunTests, JSON.parse(read(timings)), read(junit))
  }
  if (nodeTests.length) {
    const report = join(dir, "node.tap")
    run("node", [
      "--test",
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      "--test-reporter=tap",
      "--test-reporter-destination=" + report,
      ...nodeTests.map((file) => "./" + file),
    ])
    if (!/^# pass [1-9]\d*$/m.test(read(report))) throw new Error("No passing Node platform tests")
  }
}

export function runPlatformTests(files) {
  const dir = mkdtempSync(join(tmpdir(), "platform-tests-"))
  try {
    console.log("Related tests:", files)
    runRelated(files, {
      run: (command, args) => execFileSync(command, args, { stdio: "inherit" }),
      read: (path) => readFileSync(path, "utf8"),
      dir,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
