#!/usr/bin/env node
// Decides whether dev-pinned-platforms.yml dispatches ci.yml's macOS/Windows legs on the current dev head (#15542).
// The Linux legs of every landed head run on InstaBox and a dev push runs no macOS/Windows legs, so this pinned run is
// dev's only macOS/Windows run. It fires only when dev moved since the last pinned run, no pinned run is still going, and
// the last pinned run started at least the minimum interval ago, which bounds dev's hosted platform minutes.
//
// usage: node script/dev-pinned-platforms.mjs --dev-sha <sha> --pinned-refs <json array of ref names>
//          --active-pinned-branches <json array of branch names> --last-pinned-at <ISO time or "">
//          --min-interval-minutes <n> --now <ISO time>
// prints {"dispatch": bool, "reason": string, "ref": string, "stale": [ref names safe to delete]}

import { pathToFileURL } from "node:url"

const pinnedPrefix = "refs/heads/dev-platforms/"

function decidePinnedDispatch({ devSha, pinnedRefs, activePinnedBranches, lastPinnedAt, minIntervalMinutes, now }) {
  if (!/^[0-9a-f]{40}$/.test(devSha)) throw new Error(`dev sha must be 40 hex characters, received ${devSha}`)
  const ref = `${pinnedPrefix}${devSha}`
  const active = new Set(activePinnedBranches.map((branch) => `refs/heads/${branch}`))
  const stale = pinnedRefs.filter((pinned) => pinned.startsWith(pinnedPrefix) && pinned !== ref && !active.has(pinned))
  const skip = (reason) => ({ dispatch: false, reason, ref, stale })
  if (pinnedRefs.includes(ref)) return skip(`dev has not moved since its pinned run at ${devSha}`)
  if (active.size > 0) return skip(`a pinned run is still going (${[...active].join(", ")})`)
  if (lastPinnedAt !== undefined) {
    const waitedMinutes = (now - lastPinnedAt) / 60_000
    if (waitedMinutes < minIntervalMinutes)
      return skip(
        `the last pinned run started ${Math.floor(waitedMinutes)} min ago (interval ${minIntervalMinutes} min)`,
      )
  }
  return { dispatch: true, reason: `dev moved to ${devSha}`, ref, stale }
}

function parseArguments(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (key === undefined || value === undefined || !key.startsWith("--"))
      throw new Error("expected --key value arguments")
    values.set(key.slice(2), value)
  }
  return values
}

function isoTime(name, text) {
  const time = Date.parse(text ?? "")
  if (Number.isNaN(time)) throw new Error(`--${name} must be an ISO time`)
  return time
}

function stringArray(name, text) {
  const value = JSON.parse(text ?? "null")
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Error(`--${name} must be a JSON string array`)
  return value
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArguments(process.argv.slice(2))
  const minIntervalMinutes = Number(args.get("min-interval-minutes"))
  if (!Number.isInteger(minIntervalMinutes) || minIntervalMinutes < 0)
    throw new Error("--min-interval-minutes must be a whole number of minutes")
  const last = args.get("last-pinned-at") ?? ""
  const decision = decidePinnedDispatch({
    devSha: args.get("dev-sha") ?? "",
    pinnedRefs: stringArray("pinned-refs", args.get("pinned-refs")),
    activePinnedBranches: stringArray("active-pinned-branches", args.get("active-pinned-branches")),
    lastPinnedAt: last === "" ? undefined : isoTime("last-pinned-at", last),
    minIntervalMinutes,
    now: isoTime("now", args.get("now")),
  })
  process.stdout.write(`${JSON.stringify(decision)}\n`)
}
