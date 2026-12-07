import { execFileSync } from "node:child_process"
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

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

export function listBuiltDevArtifacts(root) {
  const files = []
  function visit(relative) {
    const absolute = join(root, relative)
    const stat = lstatSync(absolute, { throwIfNoEntry: false })
    if (stat?.isDirectory()) {
      for (const name of readdirSync(absolute)) visit(`${relative}/${name}`)
    } else if (stat?.isFile()) {
      files.push(relative)
    }
  }
  for (const entry of REGENERABLE_DEV_ARTIFACTS) visit(entry.replace(/\/$/, ""))
  return files.sort()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tracked = execFileSync("git", ["ls-files", "--full-name", "-z", "--", ...REGENERABLE_DEV_ARTIFACTS], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(isRegenerableDevArtifact)
  if (tracked.length > 0) {
    console.error(`Regenerable artifacts must not be tracked:\n${[...new Set(tracked)].join("\n")}`)
    process.exitCode = 1
  }
}
