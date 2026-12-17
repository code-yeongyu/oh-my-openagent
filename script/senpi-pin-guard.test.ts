import { describe, expect, test } from "bun:test"
import {
  checkPrDiff,
  checkPublishPin,
  compareSenpiVersions,
  lastPinInSource,
  pinnedSenpi,
  pinVersionNamedBy,
} from "./senpi-pin-guard.ts"

const manifest = (version: string) => JSON.stringify({ devDependencies: { "@code-yeongyu/senpi": version } })
// bun.lock shape: the root resolution is packages["@code-yeongyu/senpi"]; a nested copy sits under "<parent>/@code-yeongyu/senpi".
const lockEntry = (version: string) => `["@code-yeongyu/senpi@${version}", "", {}, "sha512-x"]`
const lock = (root: string, nested?: string) =>
  `{\n  "lockfileVersion": 1,\n  "packages": {\n    "@code-yeongyu/senpi": ${lockEntry(root)},\n${nested === undefined ? "" : `    "sub/@code-yeongyu/senpi": ${lockEntry(nested)},\n`}  },\n}\n`

describe("pinVersionNamedBy", () => {
  test("reads the version a pin PR names in its title or branch", () => {
    expect(pinVersionNamedBy({ title: "chore(deps): pin Senpi 2026.12.15-5", branch: "x" })).toBe("2026.12.15-5")
    expect(pinVersionNamedBy({ title: "deps", branch: "chore/pin-senpi-2026.12.15" })).toBe("2026.12.15")
    expect(pinVersionNamedBy({ title: "fix(ci): retry", branch: "fix/retry" })).toBeNull()
  })
})

describe("compareSenpiVersions", () => {
  test("orders the date and the same-day release suffix numerically", () => {
    expect(compareSenpiVersions("2026.12.15-5", "2026.12.15-3")).toBeGreaterThan(0)
    expect(compareSenpiVersions("2026.12.15-10", "2026.12.15-9")).toBeGreaterThan(0)
    expect(compareSenpiVersions("2026.12.15", "2026.12.15-1")).toBeLessThan(0)
    expect(compareSenpiVersions("2026.12.9-4", "2026.12.15")).toBeLessThan(0)
    expect(compareSenpiVersions("2026.12.15-3", "2026.12.15-3")).toBe(0)
  })
})

describe("checkPrDiff", () => {
  const base = {
    title: "fix: thing",
    branch: "fix/thing",
    changedFiles: 3,
    headManifest: manifest("2026.12.15-3"),
    headLock: lock("2026.12.15-3"),
  }

  test("refuses a PR that changes no files (#16931)", () => {
    expect(checkPrDiff({ ...base, changedFiles: 0 }).join("\n")).toContain("changes no files")
  })

  test("passes an ordinary non-empty PR", () => {
    expect(checkPrDiff(base)).toEqual([])
  })

  test("refuses a pin PR whose package.json still pins the old version", () => {
    const errors = checkPrDiff({ ...base, title: "chore(deps): pin Senpi 2026.12.15-5" })
    expect(errors.join("\n")).toContain("package.json pins @code-yeongyu/senpi 2026.12.15-3")
  })

  test("refuses a pin PR whose bun.lock does not resolve the named version", () => {
    const errors = checkPrDiff({
      ...base,
      title: "chore(deps): pin Senpi 2026.12.15-5",
      headManifest: manifest("2026.12.15-5"),
    })
    expect(errors.join("\n")).toContain("bun.lock")
  })

  test("passes a pin PR that moves package.json and bun.lock to the named version", () => {
    expect(
      checkPrDiff({
        ...base,
        title: "chore(deps): pin Senpi 2026.12.15-5",
        headManifest: manifest("2026.12.15-5"),
        headLock: lock("2026.12.15-5"),
      }),
    ).toEqual([])
  })

  test("refuses a pin PR whose bun.lock root stays old while only a nested copy resolves the named version", () => {
    const errors = checkPrDiff({
      ...base,
      title: "chore(deps): pin Senpi 2026.12.15-5",
      headManifest: manifest("2026.12.15-5"),
      headLock: lock("2026.12.15-3", "2026.12.15-5"),
    })
    expect(errors.join("\n")).toContain("bun.lock resolves the root @code-yeongyu/senpi to 2026.12.15-3")
  })

  test("passes a pin PR whose bun.lock root resolves the named version while a nested copy is older", () => {
    expect(
      checkPrDiff({
        ...base,
        title: "chore(deps): pin Senpi 2026.12.15-5",
        headManifest: manifest("2026.12.15-5"),
        headLock: lock("2026.12.15-5", "2026.12.15-3"),
      }),
    ).toEqual([])
  })
})

describe("pinnedSenpi", () => {
  test("reads the pin from devDependencies (the root package.json) or dependencies", () => {
    expect(pinnedSenpi(manifest("2026.12.15-5"))).toBe("2026.12.15-5")
    expect(pinnedSenpi(JSON.stringify({ dependencies: { "@code-yeongyu/senpi": "2026.12.16" } }))).toBe("2026.12.16")
  })
})

describe("lastPinInSource", () => {
  const pin = (version: string, mergedAt: string, mergeCommit: string) => ({
    title: `chore(deps): pin Senpi ${version}`,
    branch: `chore/pin-senpi-${version}`,
    mergedAt,
    mergeCommit,
  })
  const older = pin("2026.12.16-8", "2026-12-16T23:10:00Z", "aaa")
  const newer = pin("2026.12.16-10", "2026-12-17T00:40:00Z", "bbb")

  test("ignores a pin PR merged after the release source (#17025)", () => {
    const last = lastPinInSource([newer, older], (sha) => sha === "aaa")
    expect(last?.version).toBe("2026.12.16-8")
    expect(checkPublishPin({ shipping: "2026.12.16-8", lastPinned: last?.version ?? null })).toBeNull()
  })

  test("still refuses a source that contains a newer pin PR but ships the old pin (#16931)", () => {
    const last = lastPinInSource([older, newer], () => true)
    expect(last?.version).toBe("2026.12.16-10")
    expect(checkPublishPin({ shipping: "2026.12.16-8", lastPinned: last?.version ?? null })).toContain(
      "older than 2026.12.16-10",
    )
  })

  test("skips entries that name no version and returns null when the source contains none", () => {
    const unnamed = {
      title: "pin senpi follow-up",
      branch: "fix/x",
      mergedAt: "2026-12-18T00:00:00Z",
      mergeCommit: "ccc",
    }
    expect(lastPinInSource([unnamed, older], () => true)?.version).toBe("2026.12.16-8")
    expect(lastPinInSource([older, newer], () => false)).toBeNull()
  })
})

describe("checkPublishPin", () => {
  test("refuses to ship a pin older than the last merged pin PR named", () => {
    expect(checkPublishPin({ shipping: "2026.12.15-3", lastPinned: "2026.12.15-5" })).toContain(
      "older than 2026.12.15-5",
    )
  })

  test("allows the named pin or a newer one, and no pin PR at all", () => {
    expect(checkPublishPin({ shipping: "2026.12.15-5", lastPinned: "2026.12.15-5" })).toBeNull()
    expect(checkPublishPin({ shipping: "2026.12.16", lastPinned: "2026.12.15-5" })).toBeNull()
    expect(checkPublishPin({ shipping: "2026.12.15-3", lastPinned: null })).toBeNull()
  })
})
