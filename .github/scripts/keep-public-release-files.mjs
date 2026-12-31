#!/usr/bin/env node
// Usage: keep-public-release-files.mjs <tag> <directory about to be uploaded>
// A file people can already download from a release is never replaced by other bytes: whoever checked it once would find
// another program under the same name. Equal bytes pass, so a rerun with the first run's files goes through.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, readdirSync } from "node:fs"
import { join } from "node:path"

const [tag, directory] = process.argv.slice(2)
if (!tag || !directory) throw Error("Usage: keep-public-release-files.mjs <tag> <directory>")
const releases = "repos/" + process.env.GITHUB_REPOSITORY + "/releases/"

function github(...args) {
  const result = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw Error("GitHub did not answer: " + (result.error?.message || result.stderr).trim())
  return JSON.parse(result.stdout)
}

async function sha256(path) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return "sha256:" + hash.digest("hex")
}

try {
  const { id } = github(releases + "tags/" + tag)
  if (!Number.isSafeInteger(id) || id <= 0) throw Error("The release has no id")
  const pages = github("--paginate", "--slurp", releases + id + "/assets?per_page=100")
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw Error("Unreadable asset list")
  const published = new Map()
  for (const { name, state, digest } of pages.flat()) {
    if (typeof name !== "string" || !name || published.has(name)) throw Error("Unreadable asset list")
    // "starter" is what an interrupted upload leaves behind. Nobody can download it, and the upload replaces it.
    if (state === "starter") continue
    published.set(name, digest)
  }
  const refused = []
  for (const name of readdirSync(directory).toSorted()) {
    if (!published.has(name)) continue
    const digest = published.get(name)
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) refused.push(name + " (GitHub states no checksum for the public file)")
    else if (digest !== (await sha256(join(directory, name)))) refused.push(name + " (other bytes)")
  }
  if (refused.length) throw Error("These files are public and would change: " + refused.join(", "))
  console.log("No public file of " + tag + " changes (" + published.size + " on the release)")
} catch (error) {
  console.error("::error::Nothing was uploaded to " + tag + ". " + error.message.replaceAll("\n", " "))
  console.error(
    'Use "Re-run failed jobs" of the first run: it keeps that run\'s files. A new build needs a new version.',
  )
  process.exitCode = 1
}
