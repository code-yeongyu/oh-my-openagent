#!/usr/bin/env node
// Usage: keep-public-release-files.mjs <tag> <directory about to be uploaded>
// A file people can already download from a release is never replaced by other bytes: whoever checked it once would find
// another program under the same name. Equal bytes pass, so a rerun with the first run's files goes through.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createReadStream, readdirSync } from "node:fs"
import { join } from "node:path"

const [tag, directory] = process.argv.slice(2)
if (!tag || !directory) throw Error("Usage: keep-public-release-files.mjs <tag> <directory>")
const releases = "repos/" + process.env.GITHUB_REPOSITORY + "/releases/"

function github(...args) {
  const result = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0)
    throw Error("GitHub did not answer, run this job again: " + (result.error?.message || result.stderr).trim())
  return JSON.parse(result.stdout)
}

async function sha256(stream) {
  const hash = createHash("sha256")
  for await (const chunk of stream) hash.update(chunk)
  return "sha256:" + hash.digest("hex")
}

// GitHub states a checksum for every file it finished receiving. Without one, the public file itself is read: up to
// 300 MB, which takes seconds on a hosted runner. A download that hangs must not hold the release.
const downloadMs = Number(process.env.PUBLIC_FILE_TIMEOUT_SECONDS ?? 300) * 1000

async function publicSha256({ id, digest }) {
  if (/^sha256:[0-9a-f]{64}$/.test(digest)) return digest
  if (!Number.isSafeInteger(id) || id <= 0) return undefined
  const args = ["api", "-H", "Accept: application/octet-stream", releases + "assets/" + id]
  const child = spawn("gh", args, { stdio: ["ignore", "pipe", "inherit"], timeout: downloadMs })
  const closed = once(child, "close")
  const sum = await sha256(child.stdout)
  return (await closed)[0] === 0 ? sum : undefined
}

try {
  const { id } = github(releases + "tags/" + tag)
  if (!Number.isSafeInteger(id) || id <= 0) throw Error("The release has no id")
  const pages = github("--paginate", "--slurp", releases + id + "/assets?per_page=100")
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw Error("Unreadable asset list")
  const published = new Map()
  for (const asset of pages.flat()) {
    const { name, state } = asset
    if (typeof name !== "string" || !name || published.has(name)) throw Error("Unreadable asset list")
    // "starter" is what an interrupted upload leaves behind. Nobody can download it, and the upload replaces it.
    if (state === "starter") continue
    published.set(name, asset)
  }
  const changed = []
  const unreadable = []
  for (const name of readdirSync(directory).toSorted()) {
    if (!published.has(name)) continue
    const sum = await publicSha256(published.get(name))
    if (!sum) unreadable.push(name)
    else if (sum !== (await sha256(createReadStream(join(directory, name))))) changed.push(name)
  }
  if (changed.length)
    throw Error(
      "These files are public with other bytes: " +
        changed.join(", ") +
        '. Use "Re-run failed jobs" of the run that built the public files, or give the new build a new version.',
    )
  if (unreadable.length)
    throw Error(
      "These public files have no checksum and could not be read: " +
        unreadable.join(", ") +
        ". Open them on the release page; when they download, run this job again.",
    )
  console.log("No public file of " + tag + " changes (" + published.size + " on the release)")
} catch (error) {
  console.error("::error::Nothing was uploaded to " + tag + ". " + error.message.replaceAll("\n", " "))
  process.exitCode = 1
}
