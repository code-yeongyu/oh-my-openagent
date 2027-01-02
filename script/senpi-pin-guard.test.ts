import { describe, expect, test } from "bun:test"
import {
  checkPrDiff,
  checkPublishPin,
  compareSenpiVersions,
  pinnedSenpi,
  newestContainedPin,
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

describe("newestContainedPin", () => {
  test("#given a newer deliberate step back #then the first pin lowers the release bar", () => {
    const log = [
      "Merge pull request #2 from owner/deps\n\nfix(deps): pin Senpi 2026.12.30-2 deliberately",
      "Merge pull request #1 from owner/deps\n\nchore(deps): pin Senpi 2026.12.30-10",
    ].join("\0")
    const lastPinned = newestContainedPin(log)
    expect(lastPinned).toBe("2026.12.30-2")
    expect(checkPublishPin({ shipping: "2026.12.30-2", lastPinned })).toBeNull()
  })

  test.each([
    'Revert "chore(deps): pin Senpi 2099.1.1"',
    "docs: how to pin senpi 2099.1.1",
    "test: pin senpi 2099.1.1 is refused",
    "tests(deps): pin senpi 2099.1.1",
    "ci(deps)!: pin senpi 2099.1.1",
    "style: pin senpi 2099.1.1",
    "revert(deps): pin senpi 2099.1.1",
  ])("#given a title about pins: %s #then neither merge nor squash counts it", (title) => {
    expect(
      newestContainedPin(`Merge pull request #2 from owner/pin-senpi-2099.1.1\n\n${title}\0${title} (#3)`),
    ).toBeNull()
    // PR validation retains its broader claim detection.
    expect(pinVersionNamedBy({ title, branch: "topic" })).toBe("2099.1.1")
  })

  test.each([
    ["chore(deps): reland pin Senpi 2026.12.17-7", "2026.12.17-7"],
    ["chore(deps): own the OmO Native badge and pin senpi 2026.8.11", "2026.8.11"],
  ])("#given the genuine historical pin %s #then it is retained", (title, version) => {
    expect(newestContainedPin(`Merge pull request #1 from owner/deps\n\n${title}`)).toBe(version)
  })

  test("#given a squash pin before an older merge #then the squash decides without reading later body mentions", () => {
    const log =
      "pin Senpi 2026.12.30-2 (#2)\n\nnotes: \x1e pin senpi 2099.1.1\0Merge pull request #1 from owner/deps\n\npin Senpi 2026.12.30-10"
    expect(newestContainedPin(log)).toBe("2026.12.30-2")
    expect(newestContainedPin("docs: investigate\n\npin senpi 2099.1.1")).toBeNull()
  })
})
