import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { engineDependencyDir } from "./engine-dependency.js"

const DEVIN_CATCHALL_RETRY_PATTERN = "there is an issue with this request, please try a different model"

const UNBUNDLED_RETRY_RELATIVE = join("dist", "utils", "retry.js")
const BUNDLED_RETRY_ANCHOR = '"subscription_sharing_user_unavailable"]),DEFAULT_MAX_AGENT_RETRY_DELAY_MS='
const BUNDLED_RETRY_REPLACEMENT = `"subscription_sharing_user_unavailable","${DEVIN_CATCHALL_RETRY_PATTERN}"]),DEFAULT_MAX_AGENT_RETRY_DELAY_MS=`

function writeIfChanged(path, contents) {
  if (readFileSync(path, "utf8") !== contents) writeFileSync(path, contents)
}

function patchUnbundledRetry(path) {
  if (!existsSync(path)) return false
  const source = readFileSync(path, "utf8")
  if (source.includes(DEVIN_CATCHALL_RETRY_PATTERN)) return true
  const anchor = /(^[ \t]*)["']subscription_sharing_user_unavailable["'],(\r?\n)([ \t]*\]\);)/m.exec(source)
  if (anchor === null) throw new Error(`omo-ai: unsupported Senpi ${path}`)
  const [, indent, newline, closing] = anchor
  const replacement = `${indent}"${DEVIN_CATCHALL_RETRY_PATTERN}",${newline}${closing}`
  writeIfChanged(path, source.replace(anchor[0], `${anchor[0].slice(0, -closing.length)}${replacement}`))
  return true
}

function javascriptFiles(root) {
  if (!existsSync(root)) return []
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (entry.endsWith(".js")) files.push(path)
    }
  }
  walk(root)
  return files
}

function patchBundledRetry(path) {
  const source = readFileSync(path, "utf8")
  if (source.includes(DEVIN_CATCHALL_RETRY_PATTERN)) return "already-patched"
  if (!source.includes(BUNDLED_RETRY_ANCHOR)) return "not-applicable"
  writeIfChanged(path, source.replace(BUNDLED_RETRY_ANCHOR, BUNDLED_RETRY_REPLACEMENT))
  return "patched"
}

/**
 * The pinned engine predates senpi#9660. Its CLI runs from bundled chunks, while SDK consumers can
 * reach the separate pi-ai copy, so both forms receive the same one-string classifier bridge.
 * A newer engine that already carries the upstream sentence is left byte-identical; an existing
 * classifier whose shape is unknown fails loud instead of being silently half-patched.
 */
export function prepareDevinRetryEngine(senpiRoot) {
  const piAiRoot = engineDependencyDir(senpiRoot, "@earendil-works/pi-ai")
  let sawRetrySurface = piAiRoot === undefined ? false : patchUnbundledRetry(join(piAiRoot, UNBUNDLED_RETRY_RELATIVE))

  const bundleFiles = javascriptFiles(join(senpiRoot, "dist", "bundle"))
  const bundledResults = bundleFiles.map((path) => patchBundledRetry(path))
  const bundledSurface = bundledResults.filter((result) => result !== "not-applicable").length
  if (bundleFiles.length > 0 && bundledSurface === 0) {
    const anchors = bundleFiles.filter((path) =>
      readFileSync(path, "utf8").includes("subscription_sharing_user_unavailable"),
    )
    if (anchors.length > 0) throw new Error(`omo-ai: unsupported Senpi bundled retry classifier in ${anchors[0]}`)
  }
  sawRetrySurface = bundledSurface > 0 || sawRetrySurface
  return sawRetrySurface
}
