#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { runPlatformTests } from "./ci-platform-tests.mjs"
import { relatedTests } from "./ci-platform-related.mjs"
import { bunLock, packageManifest } from "./ci-platform-lock.mjs"
import { isPlatformSensitivePath, platformsOfChange } from "./ci-platform-rules.mjs"

export { isPlatformSensitivePath }

const generatedReleaseMerge =
  /^Merge pull request #[0-9]+ from code-yeongyu\/release\/v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?-source-state$/

function parseArguments(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (key === undefined || value === undefined || !key.startsWith("--")) {
      throw new Error("expected --key value arguments")
    }
    values.set(key.slice(2), value)
  }
  return values
}

function parseMergeParents(value) {
  const count = Number(value)
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`expected non-negative integer merge parents, received ${value}`)
  }
  return count
}

function parseBoolean(value) {
  if (value === "true") return true
  if (value === "false") return false
  throw new Error(`expected boolean, received ${value}`)
}

function readChangedPaths(input) {
  if (input.length === 0) return []
  return input
    .toString("utf8")
    .split("\0")
    .filter((path) => path.length > 0)
}

// A deleted path has no content to probe; the path list still applies to it.
function readWorkingTreeFile(path) {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return undefined
    throw error
  }
}

// Hosted CI, the scope canary and the whole-run planner must probe the same literal file as raw text.
// An unavailable or empty per-file diff runs both platforms.
export function diffReader(baseSha, headSha, cwd = process.cwd()) {
  if (!baseSha || !headSha) return () => undefined
  const args = ["--literal-pathspecs", "diff", "--no-color", "--text", "--no-textconv", "--no-ext-diff", "--no-renames"]
  return (path) => {
    try {
      const context = bunLock.test(path) || packageManifest.test(path) ? "-U1000000" : "-U3"
      const diff = execFileSync("git", [...args, context, baseSha, headSha, "--", path], {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      })
      return diff === "" ? undefined : diff
    } catch {
      return undefined
    }
  }
}

function isWebPath(path) {
  return path.startsWith("packages/web/") || path.startsWith("docs/") || path === ".github/workflows/web-ci.yml"
}

// The non-runtime paths: an explicit
// allowlist of prose and repository metadata no test loads. Anything not
// matched here, including a new folder or an unknown extension, is runtime.
// Nothing under packages/*/src is ever non-runtime: prompts and skills ship
// from there.
const packageSourcePath = /^packages\/[^/]+\/src\//
const topLevelProse = /^[^/]+\.mdx?$/i
const proseBasename =
  /^(?:readme|changelog|changes|agents|claude|contributing|code_of_conduct|security|roadmap|third-party-notices|cla)(?:\.[a-z]{2}(?:-[a-z]{2})?)?\.mdx?$|^license(?:\.md|\.txt)?$/i
const repositoryMetadata = [
  /^\.github\/workflows\/(?!ci\.yml$)[^/]+\.ya?ml$/,
  /^\.github\/ISSUE_TEMPLATE\/[^/]+\.ya?ml$/,
  /^\.github\/assets\/[^/]+\.(?:png|jpe?g|gif|svg|webp)$/i,
  /^\.github\/FUNDING\.yml$/,
  /^\.github\/pull_request_template\.md$/,
]

function isProsePath(path) {
  if (packageSourcePath.test(path)) return false
  if (topLevelProse.test(path)) return true
  return proseBasename.test(path.slice(path.lastIndexOf("/") + 1))
}

// Runtime changes require Linux tests on dev without selecting additional platforms.
export function isRuntimePath(path) {
  if (isWebPath(path) || isProsePath(path)) return false
  return !repositoryMetadata.some((pattern) => pattern.test(path))
}

// ci-platform.yml runs every OS on the newest dev commit, as do master pushes and release dispatches.
// Pull requests select macOS and Windows independently, running both if the diff is unavailable.
export function classifyCiMode({
  eventName,
  ref = "",
  platformRun = false,
  headCommitMessage,
  changedPaths,
  diffAvailable,
  mergeParentCount,
  collect,
  readChangedFile = () => undefined,
  readChangedDiff = () => undefined,
}) {
  const classificationEvent = eventName === "workflow_dispatch" ? "push" : eventName
  const subject = headCommitMessage.split("\n", 1)[0] ?? ""
  // Provenance is machine-derived, never prose alone: an actual merge commit
  // (exactly two parents) whose subject matches the generated release shape.
  const isRealMerge = mergeParentCount === 2
  const generatedReleasePush =
    classificationEvent === "push" && diffAvailable && isRealMerge && generatedReleaseMerge.test(subject)
  const webOnly = diffAvailable && changedPaths.length > 0 && changedPaths.every(isWebPath)
  const runtimeTouching = !diffAvailable || changedPaths.some(isRuntimePath)

  const everyOs = platformRun || (classificationEvent === "push" && !(eventName === "push" && ref === "refs/heads/dev"))
  const eventReason = everyOs
    ? `every OS on ${platformRun ? "dev's platform run" : eventName}`
    : "a per-commit dev push"
  const platforms =
    classificationEvent === "push"
      ? { macos: everyOs, windows: everyOs, reasons: { macos: eventReason, windows: eventReason } }
      : !diffAvailable || changedPaths.length === 0
        ? {
            macos: true,
            windows: true,
            reasons: { macos: "diff unavailable (fail open)", windows: "diff unavailable (fail open)" },
          }
        : platformsOfChange(changedPaths, readChangedFile, readChangedDiff, collect)
  const macosMatrix = everyOs || platforms.macos
  const windowsMatrix = everyOs || platforms.windows
  // The deciding path and rule per OS, for the job summary (#16737); a skipped leg says no path needed it.
  const osReasons = {
    macos: platforms.reasons.macos ?? "no changed path needs macOS",
    windows: platforms.reasons.windows ?? "no changed path needs Windows",
  }
  // Any non-Linux leg: a plain dev push and a pull request's Linux-only run are the two false cases.
  const fullMatrix = macosMatrix || windowsMatrix
  // A web dependency change can still require platform jobs (#16781). Their guards
  // require actual test results, so the web fast path cannot suppress those jobs.
  const runHeavy = classificationEvent === "push" || !webOnly || fullMatrix
  // The newest platform run can supersede earlier commits. Test each runtime revision on Linux (#17376).
  const runTests = runHeavy && (classificationEvent !== "push" || fullMatrix || runtimeTouching)
  // Only a light web pull request needs the separate root reader suite (#16739).
  const webDocTests = !runHeavy

  return {
    generatedReleasePush,
    webOnly,
    runHeavy,
    runTests,
    fullMatrix,
    macosMatrix,
    windowsMatrix,
    osReasons,
    runtimeTouching,
    webDocTests,
  }
}

function classifyFromArgs(argv) {
  const args = parseArguments(argv)
  const eventName = args.get("event")
  const headCommitMessage = args.get("message")
  const diffAvailable = args.get("diff-available")
  const mergeParents = args.get("merge-parents")
  if (
    eventName === undefined ||
    headCommitMessage === undefined ||
    diffAvailable === undefined ||
    mergeParents === undefined
  ) {
    throw new Error("--event, --message, --diff-available, and --merge-parents are required")
  }

  const baseSha = process.env["BASE_SHA"]
  const headSha = process.env["GITHUB_SHA"]
  const readDiff = diffReader(baseSha, headSha)
  // Which input the platform probe used, so a missing diff shows on every run (#16412).
  const probe = { hunks: 0, unavailable: 0 }
  const inputs = { macos: [], windows: [] }
  const plan = parseBoolean(args.get("related-tests") ?? "false")
  const mode = classifyCiMode({
    collect: plan && eventName === "pull_request" ? (os, path) => inputs[os].push(path) : undefined,
    eventName,
    ref: args.get("ref") ?? "",
    platformRun: parseBoolean(args.get("platform-run") ?? "false"),
    headCommitMessage,
    changedPaths: readChangedPaths(readFileSync(0)),
    diffAvailable: parseBoolean(diffAvailable),
    mergeParentCount: parseMergeParents(mergeParents),
    readChangedFile: readWorkingTreeFile,
    readChangedDiff: (path) => {
      const diff = readDiff(path)
      if (diff === undefined) probe.unavailable += 1
      else probe.hunks += 1
      return diff
    },
  })
  if (plan) mode.platformTests = relatedTests(inputs)
  const range = baseSha && headSha ? `${baseSha.slice(0, 10)}..${headSha.slice(0, 10)}` : "none"
  const probeLine = `Platform probe: ${probe.hunks} changed source file(s) read from their hunks, ${probe.unavailable} with an unavailable diff (diff range ${range}).`
  process.stderr.write(`${probeLine}\n`)
  const summary = process.env["GITHUB_STEP_SUMMARY"]
  const osLines = [
    `macOS legs: ${mode.macosMatrix ? "run" : "skipped"}: ${mode.osReasons.macos}.`,
    `Windows legs: ${mode.windowsMatrix ? "run" : "skipped"}: ${mode.osReasons.windows}.`,
  ]
  if (plan)
    for (const os of ["macos", "windows"]) {
      if (!mode[os + "Matrix"]) continue
      const tests = mode.platformTests[os]
      osLines.push(os + " test scope: " + (tests ? tests.length + " related files" : "full suite"))
    }
  process.stderr.write(osLines.join("\n") + "\n")
  if (summary) appendFileSync(summary, `- ${probeLine}\n${osLines.map((line) => `- ${line}\n`).join("")}`)
  process.stdout.write(`${JSON.stringify(mode)}\n`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2)
  if (argv.length === 1 && argv[0] === "run-related") runPlatformTests(JSON.parse(process.env.PLATFORM_TESTS))
  else classifyFromArgs(argv)
}
