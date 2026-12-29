#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

// Keep the canonical inventory here: publish copies this checker out of the dispatch tree as a standalone file.
export const REGENERABLE_DEV_ARTIFACTS = [
  "packages/omo-codex/scripts/install-dist/",
  "packages/omo-senpi/bundle-inputs.json",
  "packages/omo-senpi/plugin/daemon-launch-spec.json",
  "packages/omo-senpi/plugin/extensions/",
  "packages/omo-senpi/plugin/runtime/agent-toolkit-sdk/",
  "packages/omo-senpi/plugin/runtime/bunshin-ts/",
  "packages/omo-senpi/plugin/runtime/omo-sdk/",
  "packages/omo-senpi/plugin/runtime/rollback-migrate.js",
  "packages/omo-senpi/plugin/runtime/thread-sdk/",
  "packages/omo-senpi/plugin/scripts/install.mjs",
]

export function isRegenerableDevArtifact(path) {
  return REGENERABLE_DEV_ARTIFACTS.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry))
}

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

const LEGACY_SDK_STAMP = "packages/omo-senpi/plugin/runtime/omo-sdk/stamp.json"
const LEGACY_SDK_CHUNK = /^packages\/omo-senpi\/plugin\/runtime\/omo-sdk\/chunk-[a-z0-9]+-[A-Za-z0-9_-]{16}\.js$/

// Only outputs covered by the legacy Linux checks, not the entire regenerable inventory.
const LEGACY_GENERATED_PATHS = [
  /^packages\/omo-senpi\/plugin\/extensions\/[^/]+\.m?js$/,
  /^packages\/omo-senpi\/plugin\/runtime\/(?:agent-toolkit-sdk|bunshin-ts|omo-sdk|thread-sdk)\/sdk\.js$/,
  /^packages\/omo-senpi\/plugin\/runtime\/omo-sdk\/(?:threads|config|account|sign-in)\.js$/,
  /^packages\/omo-senpi\/plugin\/runtime\/omo-sdk\/(?:enroll|custody|topics)\.js$/,
  /^packages\/omo-senpi\/plugin\/runtime\/rollback-migrate\.js$/,
  /^packages\/omo-senpi\/bundle-inputs\.json$/,
  /^packages\/omo-codex\/scripts\/install-dist\/install-local\.mjs$/,
]

// The committed config schemas the documented raw URL serves (#13256): only the release writes them (the stamp runs
// `bun script/build-schema.ts assets`), so they describe the last release. No code reads them at run time; the
// release-state pull request's build job (ubuntu) compares them with a fresh generator run, and
// verify-release-stamp-tree.mjs rebuilds them at a pinned stamp.
export const RELEASE_SCHEMA_FILES = ["assets/omo.schema.json", "assets/oh-my-opencode.schema.json"]

const matches = (patterns, path) => patterns.some((pattern) => pattern.test(path))

export const isReleaseSchemaPath = (path) => RELEASE_SCHEMA_FILES.includes(path)

export function isReleaseStatePath(path) {
  if (isRegenerableDevArtifact(path)) return false
  return (
    matches(PROSE_PATHS, path) ||
    matches(VERSION_STAMPED_PATHS, path) ||
    isGeneratedReleasePath(path) ||
    isReleaseSchemaPath(path)
  )
}

export const isGeneratedReleasePath = (path) => matches(LINUX_VERIFIED_GENERATED_PATHS, path)
export const isVersionStampedPath = (path) => matches(VERSION_STAMPED_PATHS, path)
export const isReleaseNotesPath = (path) => matches(PROSE_PATHS, path)

const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })

// A revision written as a full object id, with or without parent or tree suffixes, always names the same object. What was
// read through one is kept for the life of the process: a landing is proven against the same few commits again and again,
// and each repeat used to start its own git (#17704). Any other revision, a branch or HEAD, is read anew every time.
const isFixedRevision = (rev) => /^[0-9a-f]{40}(?:\^\d*|\^\{tree\})*$/.test(rev)

function remembering(read) {
  const known = new Map()
  return (rev, run = git) => {
    if (known.has(rev)) return known.get(rev)
    const value = read(rev, run)
    if (isFixedRevision(rev)) known.set(rev, value)
    return value
  }
}

/** Every file of a commit: path to `{ mode, type, oid }`, in git's order. */
export const treeAt = remembering((rev, run) => {
  const files = new Map()
  for (const line of run(["ls-tree", "-rz", "--full-tree", rev]).split("\0")) {
    if (!line) continue
    const tab = line.indexOf("\t")
    const [mode, type, oid] = line.slice(0, tab).split(" ")
    let path = line.slice(tab + 1)
    // Names that are not valid UTF-8 can read alike. Each keeps an entry of its own, under a name no check accepts.
    while (files.has(path)) path += "\uFFFD"
    files.set(path, { mode, type, oid })
  }
  return files
})

/** A commit's tree and parents. */
export const commitAt = remembering((rev, run) => {
  const [tree, parents] = run(["show", "-s", "--format=%T%n%P", rev]).split("\n")
  return { tree, parents: parents.split(" ").filter(Boolean) }
})

const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** `git diff --no-renames --name-status base head`, from the two file lists. */
export function changesBetween(base, head, run = git) {
  const [before, after] = [treeAt(base, run), treeAt(head, run)]
  // Two names that are not valid UTF-8 can read alike, so a rename between them would not show. git compares the bytes.
  if ([...before.keys(), ...after.keys()].some((path) => path.includes("\uFFFD"))) {
    const fields = run(["diff", "--no-renames", "--name-status", "-z", base, head]).split("\0").filter(Boolean)
    return fields.flatMap((status, index) => (index % 2 ? [] : [{ status, path: fields[index + 1] }]))
  }
  const changes = []
  for (const [path, old] of before) {
    const now = after.get(path)
    if (now === undefined) changes.push({ status: "D", path })
    else if (now.mode.slice(0, 3) !== old.mode.slice(0, 3)) changes.push({ status: "T", path })
    else if (now.oid !== old.oid || now.mode !== old.mode) changes.push({ status: "M", path })
  }
  for (const path of after.keys()) if (!before.has(path)) changes.push({ status: "A", path })
  return changes.sort((a, b) => byBytes(a.path, b.path))
}

const knownBlobs = new Map()

// The object a `<commit>:<path>` names, through the commit's file list; undefined when that list cannot say.
function fixedObject(spec) {
  if (/^[0-9a-f]{40}$/.test(spec)) return { oid: spec }
  const colon = spec.indexOf(":")
  const rev = spec.slice(0, colon)
  const path = spec.slice(colon + 1)
  if (colon < 0 || !isFixedRevision(rev)) return undefined
  const files = treeAt(rev)
  const file = files.get(path)
  if (file?.type === "blob") return { oid: file.oid }
  for (const other of files.keys()) if (other.startsWith(`${path}/`)) return undefined
  return { oid: undefined }
}

// Every `<commit>:<path>` or blob id a check reads, in at most one `git cat-file --batch`: a `git show` per manifest made
// the spawn count grow with the release inventory, and on a loaded Windows runner each git start costs hundreds of
// milliseconds (#16336). A missing path is absent from the map; any other non-blob is an error.
export function readBlobs(specs) {
  const unique = [...new Set(specs)]
  const objects = new Map(unique.map((spec) => [spec, fixedObject(spec)]))
  const requests = new Set()
  for (const [spec, object] of objects) {
    if (object === undefined) requests.add(spec)
    else if (object.oid !== undefined && !knownBlobs.has(object.oid)) requests.add(object.oid)
  }
  const read = catFiles([...requests])
  for (const [spec, object] of objects) {
    if (object?.oid !== undefined && read.has(object.oid)) knownBlobs.set(object.oid, read.get(object.oid))
  }
  const blobs = new Map()
  for (const spec of unique) {
    const object = objects.get(spec)
    const text = object === undefined ? read.get(spec) : knownBlobs.get(object.oid)
    if (text !== undefined) blobs.set(spec, text)
  }
  return blobs
}

function catFiles(names) {
  const blobs = new Map()
  if (!names.length) return blobs
  const out = execFileSync("git", ["cat-file", "--batch"], {
    input: names.map((name) => `${name}\n`).join(""),
    maxBuffer: 256 * 1024 * 1024,
  })
  let offset = 0
  for (const name of names) {
    const end = out.indexOf(10, offset)
    const header = out.toString("utf8", offset, end)
    offset = end + 1
    if (header === `${name} missing`) continue
    const [, type, size] = header.split(" ")
    if (type !== "blob") throw new Error(`git cat-file ${name}: ${header}`)
    blobs.set(name, out.toString("utf8", offset, offset + Number(size)))
    offset += Number(size) + 1
  }
  return blobs
}

const blobAt = (blobs, spec) => {
  const text = blobs.get(spec)
  if (text === undefined) throw new Error(`git cat-file ${spec}: missing`)
  return text
}

// A pre-policy pin refreshes the verified artifacts it already tracks. Its SDK chunks are the exception: their
// names carry the version-dependent build stamp (#15857), so exact verification replays additions and deletions.
export function legacyReleaseArtifactPaths(pin, candidates = [], run = git) {
  const entries = treeAt(pin, run)
  if (entries.has("script/regenerable-dev-artifacts.mjs")) return new Set()
  const paths = new Set([...entries.keys()].filter((path) => matches(LEGACY_GENERATED_PATHS, path)))
  if (entries.has(LEGACY_SDK_STAMP)) {
    paths.add(LEGACY_SDK_STAMP)
    for (const path of [...entries.keys(), ...candidates]) if (LEGACY_SDK_CHUNK.test(path)) paths.add(path)
  }
  return paths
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
    for (const path of treeAt(commit).keys()) {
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
  const changes = changesBetween(base, head)
  const legacyArtifacts = legacyReleaseArtifactPaths(base, changes.map(({ path }) => path))
  const nativeManifest = "packages/omo-native/package.json"
  const stamped = changes
    .filter(({ status, path }) => status === "M" && isVersionStampedPath(path))
    .map(({ path }) => path)
  const blobs = readBlobs(
    ["package.json", nativeManifest, ...stamped].flatMap((path) => [`${base}:${path}`, `${head}:${path}`]),
  )
  const rootVersion = versionIn(blobs, `${base}:package.json`)
  const rootStamp = versionIn(blobs, `${head}:package.json`)
  const nativeVersion = versionIn(blobs, `${base}:${nativeManifest}`)
  const nativeStamp = versionIn(blobs, `${head}:${nativeManifest}`)
  const refusals = []
  for (const { status, path } of changes) {
    if (legacyArtifacts.has(path)) {
      if (status !== "M" && !(LEGACY_SDK_CHUNK.test(path) && (status === "A" || status === "D")))
        refusals.push(`${path}: ${status}, a legacy stamp only refreshes existing artifacts except for SDK chunk rotation`)
    } else if (!isReleaseStatePath(path)) refusals.push(`${path}: outside RELEASE_STATE_PATHS`)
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

// Only a verified projection can land an older stamp. Unlike --check-versions (which remains strict for the
// published source), this compares against the newer base: no manifest, schema or generated byte can move.
export function olderLandingRefusals(base, head, projection) {
  if (!projection.older) return ["not an older release"]
  if (projection.remaining.length === 0) {
    if (!projection.coverage.length) return ["no proven fragment coverage"]
    return commitAt(base).tree === commitAt(head).tree ? [] : ["a fully covered landing must keep the exact base tree"]
  }
  return changesBetween(base, head)
    .filter(({ path }) => !isReleaseNotesPath(path))
    .map(({ path }) => `${path}: an older release can land only its remaining notes`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, base, head] = process.argv.slice(2)
  let refusals
  if (mode === "--select-regenerated") {
    // NUL-separated paths in and out.
    const paths = readFileSync(0, "utf8").split("\0").filter(Boolean)
    const legacyArtifacts = base ? legacyReleaseArtifactPaths(base, paths) : new Set()
    const regenerated = paths.filter(
      (path) => (isReleaseStatePath(path) || legacyArtifacts.has(path)) && !isReleaseNotesPath(path),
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
    // NUL-separated paths on stdin. Legacy pins may also rotate their SDK chunks.
    const paths = readFileSync(0, "utf8").split("\0").filter(Boolean)
    const legacyArtifacts = base ? legacyReleaseArtifactPaths(base, paths) : new Set()
    refusals = paths
      .filter((path) => !isReleaseStatePath(path) && !legacyArtifacts.has(path))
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
