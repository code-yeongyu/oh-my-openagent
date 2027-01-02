#!/usr/bin/env node
// Usage: upload-release-files.mjs <tag> <file>...
// Uploads what the release does not carry yet. A file people can already download is never replaced and never deleted:
// "gh release upload --clobber" deletes it first, even for equal bytes, and an interrupted run then leaves it missing.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createReadStream } from "node:fs"
import { basename } from "node:path"

const [tag, ...files] = process.argv.slice(2)
if (!tag || !files.length) throw Error("Usage: upload-release-files.mjs <tag> <file>...")
const releases = "repos/" + process.env.GITHUB_REPOSITORY + "/releases/"
// A hanging answer must not hold the release. A public file is a few hundred MB.
const answerMs = Number(process.env.GITHUB_ANSWER_TIMEOUT_SECONDS ?? 60) * 1000
// An upload takes about a minute and the job has 30: three attempts and their comparisons fit.
const uploadMs = Number(process.env.UPLOAD_TIMEOUT_SECONDS ?? 420) * 1000
const downloadMs = Number(process.env.PUBLIC_FILE_TIMEOUT_SECONDS ?? 300) * 1000

function github(...args) {
  const result = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: answerMs })
  if (result.status !== 0)
    throw Error("GitHub did not answer, run this job again: " + (result.error?.message || result.stderr).trim())
  return result.stdout
}

async function sha256(stream) {
  const hash = createHash("sha256")
  for await (const chunk of stream) hash.update(chunk)
  return "sha256:" + hash.digest("hex")
}

// GitHub states a checksum for every file it finished receiving. Without one, the public file itself is read.
async function publicSha256({ id, digest }) {
  if (/^sha256:[0-9a-f]{64}$/.test(digest)) return digest
  const args = ["api", "-H", "Accept: application/octet-stream", releases + "assets/" + id]
  const child = spawn("gh", args, { stdio: ["ignore", "pipe", "inherit"], timeout: downloadMs })
  const closed = once(child, "close")
  const sum = await sha256(child.stdout)
  return (await closed)[0] === 0 ? sum : undefined
}

function readRelease() {
  const { id } = JSON.parse(github(releases + "tags/" + tag))
  if (!Number.isSafeInteger(id) || id <= 0) throw Error("The release has no id")
  const pages = JSON.parse(github("--paginate", "--slurp", releases + id + "/assets?per_page=100"))
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw Error("Unreadable asset list")
  const assets = new Map()
  for (const asset of pages.flat()) {
    if (!asset.name || !Number.isSafeInteger(asset.id) || asset.id <= 0 || assets.has(asset.name))
      throw Error("Unreadable asset list")
    assets.set(asset.name, asset)
  }
  return assets
}

// Nothing is changed on the release before every public file has been compared.
async function compare(local) {
  const assets = readRelease()
  const missing = []
  const leftovers = []
  const changed = []
  const unreadable = []
  for (const [name, { path, sum }] of local) {
    const asset = assets.get(name)
    // "starter" is what an interrupted upload leaves behind: a taken name that nobody can download.
    if (asset?.state === "starter") leftovers.push(asset.id)
    if (!asset || asset.state === "starter") missing.push(path)
    else {
      const published = await publicSha256(asset)
      if (!published) unreadable.push(name)
      else if (published !== sum) changed.push(name)
    }
  }
  if (changed.length)
    throw Error(
      "These files are public with other bytes: " +
        changed.join(", ") +
        '. Use "Re-run failed jobs" of the run that built the public files; if that run\'s files are gone, a new version.',
    )
  if (unreadable.length)
    throw Error(
      "These public files have no checksum and could not be read: " +
        unreadable.join(", ") +
        ". Open them on the release page; when they download, run this job again.",
    )
  return { missing, leftovers }
}

try {
  const local = new Map()
  for (const path of files) local.set(basename(path), { path, sum: await sha256(createReadStream(path)) })
  for (let attempt = 1; ; attempt += 1) {
    const { missing, leftovers } = await compare(local)
    if (!missing.length) break
    if (attempt > 3) throw Error("Still missing after three uploads, run this job again: " + missing.join(", "))
    for (const id of leftovers) github("-X", "DELETE", releases + "assets/" + id)
    // Without --clobber gh refuses a name that was taken in the meantime. The next comparison decides about that file.
    const upload = spawnSync("gh", ["release", "upload", tag, ...missing], { stdio: "inherit", timeout: uploadMs })
    if (upload.status !== 0)
      console.error("::warning::Upload " + attempt + " did not finish; reading the release again")
  }
  console.log(tag + " carries all " + local.size + " files with the bytes of this run")
} catch (error) {
  console.error("::error::The files of " + tag + " are not complete. " + error.message.replaceAll("\n", " "))
  process.exitCode = 1
}
