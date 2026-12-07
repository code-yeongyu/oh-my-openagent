#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { isRegenerableDevArtifact, REGENERABLE_DEV_ARTIFACTS } from "./regenerable-dev-artifacts.mjs"

// What publish.yml's prepare-release-state may change when it stamps a release. The release cut refuses a stamp that
// touches anything else (`--check`), ci-fast-path.mjs keeps a release-state pull request on Linux only when its whole
// diff is inside these lists, and `--check-stamp` proves a diff is a stamp by content, so the three cannot drift apart.

// Prose: assembled changelog and release fragments; nothing executes them.
const PROSE_PATHS = [/^CHANGELOG\.md$/, /^changes\.md$/, /^changes\//, /^packages\/[^/]+\/changes\.md$/]

// Hand-written files the stamp edits only by replacing the version: the content check below must find nothing else.
const VERSION_STAMPED_PATHS = [
  /^package\.json$/,
  /^bun\.lock$/,
  /^packages\/omo-native\/package\.json$/,
  /^packages\/oh-my-opencode-[^/]+\/package\.json$/,
  /^packages\/oh-my-openagent-wrapper\/package\.json$/,
  /^packages\/omo-senpi\/package\.json$/,
  /^packages\/omo-senpi\/plugin\/package\.json$/,
  /^packages\/omo-codex\/package\.json$/,
  /^packages\/omo-codex\/plugin\/package\.json$/,
  /^packages\/omo-codex\/plugin\/package-lock\.json$/,
  /^packages\/omo-codex\/plugin\/\.codex-plugin\/plugin\.json$/,
  /^packages\/omo-codex\/plugin\/components\/[^/]+\/package\.json$/,
  /^packages\/omo-codex\/plugin\/hooks\/[^/]+\.json$/,
  /^packages\/omo-codex\/plugin\/components\/[^/]+\/hooks\/hooks\.json$/,
]

// Native generated code that runs on macOS and Windows: only outputs a required Linux job rebuilds and compares.
// service-auth.generated.js:
// script/build-service-auth.test.ts "the native auth bundle matches its source" (test, ubuntu-latest). remote-sdk.generated.js
// and omo-sdk.generated.js: script/build-remote-sdk.test.ts "every bundle and its declarations match their source" (test,
// ubuntu-latest); their declaration trees carry no version, so a stamp never changes them.
const LINUX_VERIFIED_GENERATED_PATHS = [
  /^packages\/omo-native\/bin\/lib\/service-auth\.generated\.js$/,
  /^packages\/omo-native\/bin\/lib\/(?:remote|omo)-sdk\.generated\.js$/,
]

const matches = (patterns, path) => patterns.some((pattern) => pattern.test(path))

export function isReleaseStatePath(path) {
  return (
    !isRegenerableDevArtifact(path) &&
    (matches(PROSE_PATHS, path) || matches(VERSION_STAMPED_PATHS, path) || matches(LINUX_VERIFIED_GENERATED_PATHS, path))
  )
}

export const isGeneratedReleasePath = (path) => matches(LINUX_VERIFIED_GENERATED_PATHS, path)
export const isVersionStampedPath = (path) => matches(VERSION_STAMPED_PATHS, path)
export const isReleaseNotesPath = (path) => matches(PROSE_PATHS, path)

const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })

// Every `<commit>:<path>` blob a check reads, in one `git cat-file --batch`: a `git show` per manifest made the spawn
// count grow with the release inventory, and on a loaded Windows runner each git start costs hundreds of milliseconds
// (#16336). A missing path is absent from the map; any other non-blob is an error.
function readBlobs(specs) {
  const unique = [...new Set(specs)]
  const out = execFileSync("git", ["cat-file", "--batch"], {
    input: unique.map((spec) => `${spec}\n`).join(""),
    maxBuffer: 256 * 1024 * 1024,
  })
  const blobs = new Map()
  let offset = 0
  for (const spec of unique) {
    const end = out.indexOf(10, offset)
    const header = out.toString("utf8", offset, end)
    offset = end + 1
    if (header === `${spec} missing`) continue
    const [, type, size] = header.split(" ")
    if (type !== "blob") throw new Error(`git cat-file ${spec}: ${header}`)
    blobs.set(spec, out.toString("utf8", offset, offset + Number(size)))
    offset += Number(size) + 1
  }
  return blobs
}

const blobAt = (blobs, spec) => {
  const text = blobs.get(spec)
  if (text === undefined) throw new Error(`git cat-file ${spec}: missing`)
  return text
}

// A pin made before the canonical policy landed may still track generated Senpi/Codex outputs. Keep those bytes
// eligible for its release stamp, but only when the exact path already existed at that legacy pin.
export function legacyReleaseArtifactPaths(pin) {
  const policy = `${pin}:script/regenerable-dev-artifacts.mjs`
  if (readBlobs([policy]).has(policy)) return new Set()
  return new Set(
    git(["ls-tree", "-rz", "--name-only", pin, "--", ...REGENERABLE_DEV_ARTIFACTS])
      .split("\0")
      .filter(isRegenerableDevArtifact),
  )
}

const versionIn = (blobs, spec) => JSON.parse(blobAt(blobs, spec)).version

// The release metadata, not the stamp's own manifests, specifies what will
// be published. Inspect the pin's inventory too: deletion is not an opt-out.
export function versionRefusals(pin, stamp, version, nativeVersion) {
  if (!version || !nativeVersion) return ["missing expected release metadata versions"]
  const required = new Set([
    "package.json",
    "packages/omo-native/package.json",
    "packages/omo-senpi/package.json",
    "packages/omo-senpi/plugin/package.json",
    "packages/omo-codex/package.json",
    "packages/omo-codex/plugin/package.json",
    "packages/omo-codex/plugin/.codex-plugin/plugin.json",
  ])
  for (const commit of [pin, stamp]) {
    for (const path of git(["ls-tree", "-rz", "--name-only", commit, "--", "packages"]).split("\0")) {
      if (/^packages\/(?:oh-my-opencode-[^/]+|omo-codex\/plugin\/components\/[^/]+)\/package\.json$/.test(path))
        required.add(path)
    }
  }
  const wrapper = `${stamp}:${WRAPPER_MANIFEST}`
  const blobs = readBlobs([...[...required].map((path) => `${stamp}:${path}`), wrapper])
  const errors = []
  for (const path of required) {
    const expected = path === "packages/omo-native/package.json" ? nativeVersion : version
    if (versionIn(blobs, `${stamp}:${path}`) !== expected) errors.push(`${path}: expected release version ${expected}`)
  }
  for (const [name, value] of Object.entries(
    JSON.parse(blobAt(blobs, `${stamp}:package.json`)).optionalDependencies ?? {},
  )) {
    if (value !== version) errors.push(`package.json: expected optional dependency ${name} at ${version}`)
  }
  if (blobs.has(wrapper)) errors.push(...wrapperPinRefusals(JSON.parse(blobs.get(wrapper)), version))
  return errors
}

const WRAPPER_MANIFEST = "packages/oh-my-openagent-wrapper/package.json"

// oh-my-openagent pins its payload exactly: a wrapper at the release version whose pin names another version would
// install a payload from a different release.
export function wrapperPinRefusals(manifest, version) {
  const errors = []
  if (manifest.version !== version) errors.push(`${WRAPPER_MANIFEST}: expected release version ${version}`)
  if (manifest.dependencies?.["oh-my-opencode"] !== version) {
    errors.push(`${WRAPPER_MANIFEST}: expected dependency oh-my-opencode at exactly ${version}`)
  }
  return errors
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// bun.lock as a release stamp writes it, by text: never re-resolved, so nothing but the versions moves.
// - The resolved entries of the previous release's own platform packages (`"oh-my-opencode-<platform>":
//   ["oh-my-opencode-<platform>@<previous version>", ...]`) are dropped: a lock refreshed after that release was on npm
//   holds them (the 5.1.90 merge-back), and the new version is not published yet, so a re-resolve drops them (5.1.91's
//   stamp at 4dd5a371 was refused for it). Only those entries, only at the previous root version.
// - Bun records both release lines in one file; stable versions can be identical, so the native entry moves on its own.
function stampedLock(original, { rootVersion, rootStamp, nativeVersion, nativeStamp }) {
  const ownPlatform = new RegExp(
    `^    "(oh-my-opencode-[a-z0-9-]+)": \\["\\1@${escapeRegExp(rootVersion)}", [^\\n]*\\],\\n\\n?`,
    "gm",
  )
  const lock = original.replace(ownPlatform, "")
  const nativeEntry = /("packages\/omo-native":\s*\{\s*"name":\s*"omo-ai",\s*"version":\s*")([^"]+)(")/
  const match = nativeEntry.exec(lock)
  if (!match || match[2] !== nativeVersion) return lock.replaceAll(rootVersion, rootStamp)
  return (
    lock.slice(0, match.index).replaceAll(rootVersion, rootStamp) +
    match[1] +
    nativeStamp +
    match[3] +
    lock.slice(match.index + match[0].length).replaceAll(rootVersion, rootStamp)
  )
}

// Every reason base..head is not a release stamp; empty when it is one. Renames are listed as a delete plus an add, so a
// source file moved into a listed path still shows its deletion.
export function stampRefusals(base, head) {
  const fields = git(["diff", "--no-renames", "--name-status", "-z", base, head]).split("\0").filter(Boolean)
  const legacyArtifacts = legacyReleaseArtifactPaths(base)
  const nativeManifest = "packages/omo-native/package.json"
  const stamped = []
  for (let index = 0; index < fields.length; index += 2) {
    if (fields[index] === "M" && matches(VERSION_STAMPED_PATHS, fields[index + 1])) stamped.push(fields[index + 1])
  }
  const blobs = readBlobs(
    ["package.json", nativeManifest, ...stamped].flatMap((path) => [`${base}:${path}`, `${head}:${path}`]),
  )
  const rootVersion = versionIn(blobs, `${base}:package.json`)
  const rootStamp = versionIn(blobs, `${head}:package.json`)
  const nativeVersion = versionIn(blobs, `${base}:${nativeManifest}`)
  const nativeStamp = versionIn(blobs, `${head}:${nativeManifest}`)
  const refusals = []
  for (let index = 0; index < fields.length; index += 2) {
    const [status, path] = [fields[index], fields[index + 1]]
    if (!isReleaseStatePath(path) && !legacyArtifacts.has(path)) refusals.push(`${path}: outside RELEASE_STATE_PATHS`)
    else if (legacyArtifacts.has(path) && status !== "M")
      refusals.push(`${path}: ${status === "A" ? "added" : "deleted"}, a legacy stamp only refreshes existing artifacts`)
    else if (!matches(VERSION_STAMPED_PATHS, path)) continue
    else if (status !== "M") refusals.push(`${path}: ${status === "A" ? "added" : "deleted"}, a stamp only edits it`)
    else {
      const original = blobAt(blobs, `${base}:${path}`)
      let expected
      if (path === nativeManifest) expected = original.replaceAll(nativeVersion, nativeStamp)
      else if (path === "bun.lock")
        expected = stampedLock(original, { rootVersion, rootStamp, nativeVersion, nativeStamp })
      else expected = original.replaceAll(rootVersion, rootStamp)
      if (blobAt(blobs, `${head}:${path}`) !== expected) refusals.push(`${path}: changes more than the version`)
    }
  }
  return refusals
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, base, head] = process.argv.slice(2)
  let refusals
  if (mode === "--select-regenerated") {
    // A current landing refreshes Native outputs; a legacy pin's artifact outputs are selected only so the landing can
    // take their deletion from the post-cutover base. NUL-separated paths in and out.
    const legacyArtifacts = base ? legacyReleaseArtifactPaths(base) : new Set()
    const regenerated = readFileSync(0, "utf8")
      .split("\0")
      .filter(
        (path) =>
          path.length > 0 &&
          (isReleaseStatePath(path) || legacyArtifacts.has(path)) &&
          !isReleaseNotesPath(path),
      )
    process.stdout.write(regenerated.map((path) => `${path}\0`).join(""))
    process.exit(0)
  }
  if (mode === "--stamp-lock") {
    // bun.lock on stdin, the stamped lock on stdout: <previous root> <root> <previous native> <native> follow the mode.
    const [rootVersion, rootStamp, nativeVersion, nativeStamp] = process.argv.slice(3)
    if (!rootVersion || !rootStamp || !nativeVersion || !nativeStamp)
      throw new Error(
        "usage: release-state-paths.mjs --stamp-lock <previous root> <root> <previous native> <native> < bun.lock",
      )
    process.stdout.write(stampedLock(readFileSync(0, "utf8"), { rootVersion, rootStamp, nativeVersion, nativeStamp }))
    process.exit(0)
  }
  if (mode === "--check") {
    // NUL-separated paths on stdin. A legacy base may refresh only generated outputs already tracked there.
    const legacyArtifacts = base ? legacyReleaseArtifactPaths(base) : new Set()
    refusals = readFileSync(0, "utf8")
      .split("\0")
      .filter((path) => path.length > 0 && !isReleaseStatePath(path) && !legacyArtifacts.has(path))
      .map((path) => `${path}: outside RELEASE_STATE_PATHS`)
  } else if (mode === "--check-versions" && base !== undefined && head !== undefined) {
    refusals = versionRefusals(base, head, process.argv[5], process.argv[6])
  } else if (mode === "--check-stamp" && base !== undefined && head !== undefined) {
    refusals = stampRefusals(base, head)
  } else {
    throw new Error(
      "usage: release-state-paths.mjs --check [legacy-base] < paths | --select-regenerated [legacy-pin] < paths | --check-stamp <pin> <stamp> | --check-versions <pin> <stamp> <version> <native-version>",
    )
  }
  if (refusals.length > 0) {
    process.stderr.write(`Not a release stamp (script/release-state-paths.mjs):\n${refusals.join("\n")}\n`)
    process.exit(1)
  }
}
