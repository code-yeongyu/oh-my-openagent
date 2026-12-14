#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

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

// The changed hunks of one file between the pull request's base and the checked-out merge commit, or undefined when
// the step names no range (the probe then reads the whole file).
function diffReader(baseSha, headSha) {
  if (!baseSha || !headSha) return () => undefined
  return (path) => {
    try {
      return execFileSync("git", ["diff", "--no-color", "-U3", baseSha, headSha, "--", path], { encoding: "utf8" })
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

// A runtime-touching path can change what a test observes. It is reported in
// the CI summary; it never selects the OS matrix.
export function isRuntimePath(path) {
  if (isWebPath(path) || isProsePath(path)) return false
  return !repositoryMetadata.some((pattern) => pattern.test(path))
}

// Paths whose behavior is known to diverge on Windows or macOS (#16456). A pull request touching one runs the full
// OS matrix before merge; #16435 changed memfs hook scripts, passed the Linux-only PR run and broke Windows on dev.
const platformSensitivePaths = [
  // MemFS: git hook script generators, hook/secret-scanner parity and the hooks-path contract (#16435).
  /^packages\/memory-core\/src\/memfs\//,
  // Memory git boundary: git spawning, exec environment, win32 executable lookup, repo lock sweeps.
  /^packages\/memory-core\/src\/git\//,
  // Memory resilient fs: rename contention and remove-tree retries on EBUSY/EPERM.
  /^packages\/memory-core\/src\/fs\//,
  // Lock helpers anywhere (locks/, lock.ts, config-lock.ts, lock-scans.ts, lock/dacl.rs): O_EXCL, rename and ACLs differ.
  /(?:^|\/)(?:(?:[^/]*-)?locks?(?:-[^/]*)?\.(?:[cm]?[jt]s|rs)$|locks?\/)/,
  // Platform-split tests and their bunfig (*.windows.test.ts, *.posix.test.ts, *.platform.test.ts, *.windows.toml).
  /\.(?:windows|posix|platform|win32|darwin)\.[^/]+$/,
  // Shell and hook payloads: POSIX shell, PowerShell and cmd scripts.
  /\.(?:sh|bash|ps1|cmd|bat)$/,
  // Codex hook manifests: each entry carries a POSIX `command` and a `commandWindows` PowerShell line.
  /^packages\/omo-codex\/plugin\/hooks\//,
  // Shared process boundary: spawn, Git Bash discovery, which, shell/hook command execution, process sweep.
  /^packages\/utils\/src\/(?:runtime|command-executor|process-sweep)\//,
  // The OpenCode copies of the shell/hook command executor and the windowsHide spawn wrapper.
  /^packages\/omo-opencode\/src\/shared\/(?:command-executor\/|spawn-with-windows-hide\.ts$)/,
  // The senpi-task RPC child-process runner (spawn, stdio framing, process-tree kill).
  /^packages\/senpi-task\/src\/runners\/rpc(?:-host)?\//,
  // The memory worker process supervisor.
  /^packages\/omo-senpi\/src\/components\/memory\/worker\//,
]

export function isPlatformSensitivePath(path) {
  return platformSensitivePaths.some((pattern) => pattern.test(path))
}

// Fail-safe for a path the list does not name: a hand-written source file that spawns a process, branches on the
// platform or calls an fs operation whose semantics differ on Windows (rename/rm/unlink over open handles, symlink
// privileges, chmod) selects the full matrix too. Test files are not probed (their temp-fixture fs calls would send
// most pull requests to the full matrix); generated bundles mirror sources that are classified on their own path.
// Only the platform signal is narrowed to the changed hunks with their three context lines (#16412): a file that
// branches on process.platform somewhere else is not platform work when this change does not touch that code. A file
// that imports child_process or calls an fs operation whose semantics differ on Windows is probed whole, as before:
// a hand-written call-span scanner missed aliased calls, edits inside multi-line arguments, removed calls and regex
// literals (#16589 review), and the narrowing it bought was 6 of 96 PRs.
const probedSource = /\.(?:[cm]?[jt]s|tsx)$/
const unprobedPath =
  /\.test\.|\.test-support\.|(?:^|\/)(?:test|tests|__tests__|__fixtures__|fixtures|dist|install-dist)\/|\.generated\.|^packages\/omo-senpi\/plugin\//
const spawnSignal =
  /\bfrom\s+["'](?:node:)?child_process["']|\b(?:require|import)\(\s*["'](?:node:)?child_process["']\s*\)|\bBun\.(?:spawn|spawnSync|\$)\b/
const platformSignal = /\bprocess\.platform\b/
const fsImportSignal =
  /\bfrom\s+["'](?:node:)?fs(?:\/promises)?["']|\brequire\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/
const divergentFsCall = /\b(?:rename|rm|rmdir|unlink|symlink|link|chmod)(?:Sync)?\s*\(/

// The hunk bodies of a unified diff: changed and context lines, without the file and hunk headers.
function hunkLines(diff) {
  const lines = []
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (inHunk && /^[+ -]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"))
      lines.push(line.slice(1))
  }
  return lines.join("\n")
}

function touchesPlatformBoundary(path, readChangedFile, readChangedDiff) {
  if (!probedSource.test(path) || unprobedPath.test(path)) return false
  const content = readChangedFile(path)
  if (content === undefined) return false
  const diff = readChangedDiff(path)
  const changed = diff === undefined ? content : hunkLines(diff)
  return (
    spawnSignal.test(content) ||
    platformSignal.test(changed) ||
    (fsImportSignal.test(content) && divergentFsCall.test(content))
  )
}

// One rule for every event (#16077): a pull request runs the Linux legs; a push (dev, master) and a dispatched run
// (publish.yml pins the release source that way, #15094) run Linux, macOS and Windows. The one exception (#16456): a
// pull request whose diff touches a platform-sensitive path, or whose diff is unavailable, runs the full matrix too.
// No label or branch name changes the matrix. A red push run on dev is answered by auto-revert.yml.
// A push to dev runs the Linux legs on every commit (#10362); ci-platform.yml calls this workflow as a platform run on
// the newest dev commit, which runs all three platforms and covers every commit since the last one it judged.
export function classifyCiMode({
  eventName,
  ref = "",
  platformRun = false,
  headCommitMessage,
  changedPaths,
  diffAvailable,
  mergeParentCount,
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

  const runHeavy = classificationEvent === "push" || !webOnly
  const fullMatrix =
    platformRun ||
    (classificationEvent === "push"
      ? !(eventName === "push" && ref === "refs/heads/dev")
      : !diffAvailable ||
        changedPaths.some(
          (path) => isPlatformSensitivePath(path) || touchesPlatformBoundary(path, readChangedFile, readChangedDiff),
        ))
  // A dev push runs the light set (lint, typecheck, build, bundle and payload checks) on every commit; the Linux test
  // jobs run with the platform matrix on the newest commit, in ci-platform.yml (#16412). Every other heavy run tests.
  const runTests = runHeavy && (classificationEvent !== "push" || fullMatrix)
  // A web-only pull request runs no root test job, so the root tests that read docs/** or packages/web/** run on their
  // own (#16739, script/ci-web-doc-tests.ts).
  const webDocTests = !runHeavy

  return {
    generatedReleasePush,
    webOnly,
    runHeavy,
    runTests,
    fullMatrix,
    runtimeTouching,
    webDocTests,
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArguments(process.argv.slice(2))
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
  // Which input the platform probe used, so a silent fallback to whole files shows on every run (#16412).
  const probe = { hunks: 0, wholeFile: 0 }
  const mode = classifyCiMode({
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
      if (diff === undefined) probe.wholeFile += 1
      else probe.hunks += 1
      return diff
    },
  })
  const range = baseSha && headSha ? `${baseSha.slice(0, 10)}..${headSha.slice(0, 10)}` : "none"
  const probeLine = `Platform probe: ${probe.hunks} changed source file(s) read from their hunks, ${probe.wholeFile} from the whole file (diff range ${range}).`
  process.stderr.write(`${probeLine}\n`)
  const summary = process.env["GITHUB_STEP_SUMMARY"]
  if (summary) appendFileSync(summary, `- ${probeLine}\n`)
  process.stdout.write(`${JSON.stringify(mode)}\n`)
}
