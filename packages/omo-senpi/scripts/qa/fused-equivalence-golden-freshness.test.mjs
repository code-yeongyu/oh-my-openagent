import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { readRuntimeBuildId } from "./fused-equivalence-support.mjs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const goldenRoot = join(scriptDir, "fused-equivalence-golden")
const repoRoot = join(scriptDir, "..", "..", "..", "..")
const SENPI = "@code-yeongyu/senpi"
const MAX_LAG_DAYS = 7
const MS_PER_DAY = 86_400_000

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))

// senpi versions are release dates: 2026.11.15-2 is the second cut of 2026-11-15
function releaseDay(version) {
  const match = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-\d+)?$/.exec(version ?? "")
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / MS_PER_DAY : undefined
}

function recordedSenpiVersion(platform) {
  const { runtimes } = readJson(join(goldenRoot, platform, "baseline.json"))
  return runtimes.child
    .split(" ")
    .find((part) => part.startsWith(`${SENPI}@`))
    ?.slice(SENPI.length + 1)
}

describe("EQ.omo goldens", () => {
  test(`#given every platform with recorded goldens #when its baseline is read #then its senpi version is within ${MAX_LAG_DAYS} days of the pinned one`, () => {
    // given: CI compares the linux-x64 goldens only, so another platform's files can keep an older engine's prompt unnoticed
    const pinned = readJson(join(repoRoot, "package.json")).devDependencies[SENPI]
    const platforms = readdirSync(goldenRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    // when
    const stale = platforms.flatMap((platform) => {
      const recorded = recordedSenpiVersion(platform)
      const lag = Math.abs(releaseDay(pinned) - releaseDay(recorded))
      return lag <= MAX_LAG_DAYS
        ? []
        : [`${platform}: recorded with senpi ${recorded}, pinned ${pinned} (${lag} days apart)`]
    })

    // then
    expect(platforms.length).toBeGreaterThan(0)
    expect(stale).toEqual([])
  })

  test("#given the linux-x64 goldens CI compares #when each one's recorded engine is read #then it is exactly the pinned senpi", () => {
    // given: E21-E24 record the engine version in each session header, so a pin bump without a re-record fails CI's
    // EQ.omo compare after merge (#17024 kept 2026.12.17 goldens under a 2026.12.17-2 pin, reverted by #17030)
    const pinned = readJson(join(repoRoot, "package.json")).devDependencies[SENPI]
    const platformDir = join(goldenRoot, "linux-x64")
    const cases = readdirSync(platformDir).filter((name) => /^E\d+\.json$/.test(name))

    // when
    const recorded = {
      "baseline.json": recordedSenpiVersion("linux-x64"),
      ...Object.fromEntries(
        cases.map((name) => [
          name,
          [...readFileSync(join(platformDir, name), "utf8").matchAll(/"engineVersion": "([^"]*)"/g)].map((m) => m[1]),
        ]),
      ),
    }

    // then: on a mismatch, re-record with the pin-bump-goldens workflow's commands
    expect(cases.length).toBeGreaterThan(0)
    expect(recorded).toEqual({
      "baseline.json": pinned,
      ...Object.fromEntries(
        cases.map((name) => [name, recorded[name].length > 0 ? recorded[name].map(() => pinned) : [pinned]]),
      ),
    })
  })

  test("#given the goldens mask the senpi runtime build id #when runtime-build.json is read #then it names the pinned senpi and the installed package's build id", () => {
    // given: the build id is recorded once here instead of in every case golden, so a pin bump changes this file only
    const recordPath = join(goldenRoot, "runtime-build.json")
    const pinned = readJson(join(repoRoot, "package.json")).devDependencies[SENPI]

    // when
    const installed = readRuntimeBuildId(join(repoRoot, "node_modules", ...SENPI.split("/")))
    const expected = `${JSON.stringify({ senpi: pinned, buildId: installed }, null, 1)}\n`

    // then: on a mismatch, write exactly `expected` to recordPath; the case goldens stay as they are
    expect(installed).toBeDefined()
    expect(readFileSync(recordPath, "utf8")).toBe(expected)
  })
})
