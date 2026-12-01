#!/usr/bin/env node

import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { isReleaseStatePath } from "./release-state-paths.mjs"

const generatedReleaseMerge =
  /^Merge pull request #[0-9]+ from code-yeongyu\/release\/v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?-source-state$/
const releaseStateHeadRef = /^release\/v.+-source-state$/
// Pull requests run Linux only (#13802). The one opt-in label, a release-state head (publish.yml accepts that
// pull request's own run as the release's platform validation), pushes and merge groups run macOS and Windows.
// No changed path selects the platform matrix: the post-merge push to dev proves every OS.
const fullMatrixLabel = "ci:full-matrix"
// ci.yml's workflow_dispatch `platforms` input: every leg, or every leg except the Linux ones (#15542).
const ciPlatforms = new Set(["all", "non-linux"])
// The label costs macOS/Windows runners, so it is honored only for a diff that can change how a non-Linux runner
// behaves, a diff too long to list (it may hide one), or an explicit reason line in the PR body. Anything else is
// refused, never guessed from keywords.
const platformReasonLine = /^Platform-reason:[ \t]*\S.*$/m
// The pulls/files API lists at most this many files; a larger pull request counts as platform-sensitive when labelled.
const apiFileListCap = 3000
const platformSensitiveExactPaths = new Set([
  ".github/workflows/ci.yml",
  ".github/workflows/ci-full-matrix-label.yml",
  ".github/workflows/publish-platform.yml",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "postinstall.mjs",
  "script/build-binaries.ts",
  "script/build-omo-native.ts",
  "script/ci-fast-path.mjs",
  "script/ci-leg-tests-guard.mjs",
  "script/root-test-serial-quarantine.ts",
  "packages/openclaw-core/src/reply-listener-process.ts",
])
const platformSensitivePrefixes = [
  "crates/",
  "bin/",
  ".github/actions/",
  ".github/scripts/",
  "packages/git-bash-mcp/",
  "packages/omo-codex/src/install/",
  "packages/omo-native/",
  "packages/omo-codex/scripts/install-",
  // Native process readers: win32 (kernel32) and darwin (libproc) branches that Linux CI never runs.
  "packages/senpi-task/src/platform/",
  "script/qa/desktop/macos/",
  "script/qa/desktop/windows/",
]
const platformPackagePath = /^packages\/oh-my-opencode-(?:darwin|linux|windows)-/
const platformBasename = /windows|win32|darwin|macos|\.platform\./

function isPlatformSensitivePath(path) {
  if (platformSensitiveExactPaths.has(path)) return true
  if (platformSensitivePrefixes.some((prefix) => path.startsWith(prefix))) return true
  if (platformPackagePath.test(path) || path.endsWith(".ps1")) return true
  return platformBasename.test(path.slice(path.lastIndexOf("/") + 1).toLowerCase())
}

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

function parseLabels(value) {
  const parsed = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.some((label) => typeof label !== "string")) {
    throw new Error(`expected a JSON array of label names, received ${value}`)
  }
  return parsed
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

export function classifyCiMode({
  eventName,
  headCommitMessage,
  changedPaths,
  diffAvailable,
  mergeParentCount,
  headRef = "",
  labels = [],
  body = "",
  changedFiles = 0,
  basePlatformGreen = false,
  ref = "",
  platforms = "all",
  draft = false,
}) {
  if (!ciPlatforms.has(platforms))
    throw new Error(`platforms must be one of ${[...ciPlatforms].join(", ")}, received ${platforms}`)
  // Queue commits never use generated-release push policy. A dispatched run validates one exact commit for a release
  // (publish.yml pins its source SHA that way, #15094), so it runs everything a push runs.
  const classificationEvent =
    eventName === "merge_group" ? "pull_request" : eventName === "workflow_dispatch" ? "push" : eventName
  const subject = headCommitMessage.split("\n", 1)[0] ?? ""
  // Provenance is machine-derived, never prose alone: an actual merge commit
  // (exactly two parents) whose subject matches the generated release shape.
  const isRealMerge = mergeParentCount === 2
  const generatedReleasePush =
    classificationEvent === "push" && diffAvailable && isRealMerge && generatedReleaseMerge.test(subject)
  const webOnly = diffAvailable && changedPaths.length > 0 && changedPaths.every(isWebPath)
  const runtimeTouching = !diffAvailable || changedPaths.some(isRuntimePath)
  const labelled = classificationEvent === "pull_request" && labels.includes(fullMatrixLabel)
  // A draft pull request cannot merge, so its label waits for ready_for_review instead of holding the account's few hosted
  // macOS/Windows slots on every draft push; the label stays and the ready event runs the full matrix.
  const labelDeferredForDraft = labelled && eventName === "pull_request" && draft
  // A diff that cannot be fully listed may hide a platform path, so the label is honored (fails toward the full matrix).
  const labelHonoredOverFileCap = labelled && changedFiles > apiFileListCap
  const labelHonored =
    labelled &&
    !labelDeferredForDraft &&
    (!diffAvailable ||
      labelHonoredOverFileCap ||
      changedPaths.some(isPlatformSensitivePath) ||
      platformReasonLine.test(body))
  // A release-state pull request is the release's platform validation, unless its base already is: the base's dev push
  // run ran its macOS/Windows legs green (basePlatformGreen) and the pull request changes only what the release stamp
  // writes. Then the macOS/Windows legs would retest the base's code with a new version number, so it stays on Linux.
  const releaseStateOnGreenBase =
    eventName === "pull_request" &&
    releaseStateHeadRef.test(headRef) &&
    basePlatformGreen &&
    diffAvailable &&
    changedPaths.length > 0 &&
    changedPaths.every(isReleaseStatePath)
  // A dev push runs neither its Linux legs (the dev-postmerge/linux InstaBox run covers every landed head) nor its
  // macOS/Windows legs: dev-pinned-platforms.yml dispatches those on a pinned dev head at a bounded cadence (#15542).
  // Master pushes and release dispatches keep both.
  const devPush = eventName === "push" && ref === "refs/heads/dev"
  const fullMatrix =
    eventName === "merge_group" ||
    (classificationEvent === "push" && !devPush) ||
    (releaseStateHeadRef.test(headRef) && !releaseStateOnGreenBase) ||
    labelHonored
  const runHeavy = eventName === "merge_group" || !(generatedReleasePush || webOnly)
  // A dispatch asking for the non-linux platforms (the scheduled pinned dev head) skips the Linux legs too.
  const linuxLegs = !devPush && platforms !== "non-linux"

  return {
    generatedReleasePush,
    releaseStateOnGreenBase,
    webOnly,
    runHeavy,
    linuxLegs,
    // A pull request runs the light Linux checks only: the whole suite is the lane's own run before merge plus the
    // post-merge run of every landed dev head, so PRs never queue heavy legs on the shared hosted pool (#15898).
    linuxHeavy: runHeavy && linuxLegs && eventName !== "pull_request",
    fullMatrix,
    runtimeTouching,
    labelRefused: labelled && !fullMatrix && !labelDeferredForDraft,
    labelDeferredForDraft,
    labelHonoredOverFileCap,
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

  const mode = classifyCiMode({
    eventName,
    headCommitMessage,
    changedPaths: readChangedPaths(readFileSync(0)),
    diffAvailable: parseBoolean(diffAvailable),
    mergeParentCount: parseMergeParents(mergeParents),
    headRef: args.get("head-ref") ?? "",
    labels: parseLabels(args.get("labels") ?? "[]"),
    body: args.has("body-file") ? readFileSync(args.get("body-file"), "utf8") : "",
    changedFiles: Number(args.get("changed-files") ?? "0"),
    basePlatformGreen: parseBoolean(args.get("base-platform-green") ?? "false"),
    ref: args.get("ref") ?? "",
    platforms: args.get("platforms") || "all",
    draft: parseBoolean(args.get("draft") || "false"),
  })
  process.stdout.write(`${JSON.stringify(mode)}\n`)
}
