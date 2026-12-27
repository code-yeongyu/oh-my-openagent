import { describe, expect, onTestFinished, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"
import { remainingTestTime } from "../test-support/test-deadline"

// #14818: the release-state landing contract of the changelog gate, driven through the workflow's real entry point.
const runner = fileURLToPath(new URL("./check-pr-changelog.ts", import.meta.url))
const changelog = "# Changelog\n\n## [Unreleased]\n\n## [5.1.50] - 2026-10-23\n\nPublished.\n"
const repo = "code-yeongyu/oh-my-openagent"
const releaseBody = "Automated release-state PR for v5.1.51. This must merge before npm publication starts."

const gitEnv = { ...process.env, GIT_MASTER: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" }

// Every child is bounded by the test's own remaining budget, not a fixed stopwatch: a loaded Windows runner can take
// longer than 10 s for one cold git or gate run while the test itself still has time (#16703). spawnSync takes a
// whole number of milliseconds, and 0 would mean no bound at all.
const childBudget = () => Math.max(1, Math.floor(remainingTestTime()))

function file(path: string, body: string, mode = "100644") {
  return `M ${mode} inline ${path}\ndata ${Buffer.byteLength(body)}\n${body}\n`
}

// Build real commits in one fast-import stream, as in publish-release-state-landing.test.ts.
// The gate reads committed trees, so none of the intermediate branches needs a working-tree checkout.
function landingFixture({
  extraChangelogEdit = false,
  squash = false,
  mergeRef = false,
  devGainsFragment = false,
  published = false,
  tagged = false,
  overlap = false,
  baseEdits = "",
  stampEdits = "",
  edits = "",
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "release-landing-"))
  onTestFinished(() => removeTreeSync(root))
  const options = { cwd: root, env: gitEnv, windowsHide: true }
  execFileSync("git", ["init", "-q", "-b", "checked"], { ...options, timeout: childBudget() })
  let stream = ""
  let mark = 0
  const commit = (name: string, parents: number[], files: string) => {
    mark++
    stream += `commit refs/heads/${name}\nmark :${mark}\ncommitter t <t@example.invalid> 1700000000 +0000\n`
    stream += `data ${name.length}\n${name}\n`
    for (const [index, parent] of parents.entries()) stream += `${index ? "merge" : "from"} :${parent}\n`
    stream += files + "\n"
    return mark
  }

  // Two releases cut before either landed (#16697). The earlier release already consumed #1 on dev.
  const first = "First. ([#1](https://github.com/code-yeongyu/oh-my-openagent/pull/1))"
  const third = "Third. ([#3](https://github.com/code-yeongyu/oh-my-openagent/pull/3))"
  const entry = "## 2026-10-30 - Third"
  const previous = changelog.replace("5.1.50", "5.1.49")
  const section = (source: string, version: string, notes: string) =>
    source.replace("## [Unreleased]\n", `## [Unreleased]\n\n## [${version}] - 2026-10-31\n\n${notes}\n`)
  const earlier = section(previous, "5.1.50", first)
  const remaining = "changes/unreleased/3.md"
  const log = "packages/fixture/changes.md"
  const compiled = file(log, `# fixture\n\n${entry}\n\n`)
  const previousPin = overlap
    ? commit(
        "prior-pin",
        [],
        [
          file("package.json", JSON.stringify({ version: "5.1.49", files: ["packages/fixture/src"] })),
          file("CHANGELOG.md", previous),
          file("changes/unreleased/1.md", first),
          file(log, "# fixture\n"),
        ].join(""),
      )
    : undefined
  const pin = commit(
    "pin",
    previousPin ? [previousPin] : [],
    [
      file("package.json", JSON.stringify({ version: "5.1.49", files: ["packages/fixture/src"] })),
      file("packages/omo-senpi/plugin/extensions/omo.js", "export const version = '5.1.50'\n"),
      file("packages/fixture/changes.md", "# fixture\n"),
      file("CHANGELOG.md", overlap ? previous : changelog),
      file("changes/unreleased/1.md", overlap ? first : "Fragment. (#1)\n"),
      overlap ? file(remaining, `${third}\n\n<!-- changes-log: ${log} -->\n${entry}\n`) : "",
    ].join(""),
  )
  const stampFiles = [
    "D changes/unreleased/1.md\n",
    file(
      "CHANGELOG.md",
      changelog.replace("## [Unreleased]\n", "## [Unreleased]\n\n## [5.1.51] - 2026-10-31\n\nFragment. (#1)\n"),
    ),
    file("packages/fixture/changes.md", "# fixture\n\n## 2026-10-31 - Stamped\n"),
    file("packages/omo-senpi/plugin/extensions/omo.js", "export const version = '5.1.51'\n"),
  ].join("")
  const stamp = commit(
    "stamp",
    [pin],
    overlap
      ? file("package.json", JSON.stringify({ version: "5.1.51", files: ["packages/fixture/src"] })) +
          `D changes/unreleased/1.md\nD ${remaining}\n` +
          file("CHANGELOG.md", section(previous, "5.1.51", `${third}\n\n${first}`)) +
          compiled +
          stampEdits
      : stampFiles,
  )
  if (tagged) stream += `reset refs/tags/v5.1.51\nfrom :${stamp}\n\n`
  let prior: number | undefined
  if (previousPin) {
    prior = commit(
      "earlier",
      [previousPin],
      file("package.json", JSON.stringify({ version: "5.1.50", files: ["packages/fixture/src"] })) +
        "D changes/unreleased/1.md\n" +
        file("CHANGELOG.md", earlier),
    )
    stream += `reset refs/tags/v5.1.50\nfrom :${prior}\n\n`
  }
  let base = commit(
    "dev",
    prior ? [pin, prior] : [pin],
    file("changes/unreleased/2.md", "Next. (#2)\n") +
      file("packages/fixture/src/feature.js", "export const feature = 1\n") +
      (overlap
        ? file("package.json", JSON.stringify({ version: "5.1.50", files: ["packages/fixture/src"] })) +
          "D changes/unreleased/1.md\n" +
          file("CHANGELOG.md", earlier) +
          baseEdits
        : ""),
  )
  const landingFiles = overlap
    ? `D ${remaining}\n` + file("CHANGELOG.md", section(earlier, "5.1.51", third)) + compiled + edits
    : stampFiles + (extraChangelogEdit ? file("changes.md", "# Extra log\n") : "")
  let head = commit("landing", squash ? [base] : [base, stamp], landingFiles)
  if (published) {
    const later = file("changes/unreleased/4.md", "After publication. (#4)\n")
    base = commit("refresh", [base], later)
    head = commit("published", [head, base], later + edits)
  }
  if (devGainsFragment) base = commit("advanced", [base], file("changes/unreleased/3.md", "After the cut. (#3)\n"))
  const checkout = mergeRef ? commit("ci", [base, head], landingFiles + edits) : head
  stream += `reset refs/heads/checked\nfrom :${checkout}\n\nget-mark :${base}\nget-mark :${stamp}\nget-mark :${head}\n`
  const [baseSha, stampSha, headSha] = execFileSync("git", ["fast-import", "--quiet"], {
    ...options,
    timeout: childBudget(),
    input: stream,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/)
  if (!baseSha || !stampSha || !headSha) throw new Error("Missing landing fixture commit")
  return { root, base: baseSha, stamp: stampSha, head: headSha }
}

function runGate(root: string, env: Record<string, string>) {
  const result = spawnSync(process.execPath, [runner], {
    cwd: root,
    encoding: "utf8",
    timeout: childBudget(),
    env: {
      ...gitEnv,
      CHANGELOG_GATE_BASE_REF: "",
      CHANGELOG_GATE_LABELS: "[]",
      CHANGELOG_GATE_PR: "14848",
      CHANGELOG_GATE_BRANCH: "release/v5.1.51-land-stamp",
      CHANGELOG_GATE_ACTOR: "maintainer",
      CHANGELOG_GATE_RELEASE: "1",
      CHANGELOG_GATE_TITLE: "release: merge the v5.1.51 release state into dev",
      CHANGELOG_GATE_BODY: "Lands the stamp.",
      CHANGELOG_GATE_REPO: repo,
      ...env,
    },
  })
  if (result.error) throw result.error
  return result
}

const landedPr = (stamp: string, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    number: 14845,
    state: "OPEN",
    headSha: stamp,
    headRepo: repo,
    branch: "release/v5.1.51-source-state",
    title: "release: v5.1.51",
    body: releaseBody,
    ...overrides,
  })

describe("release-state landing", () => {
  test("a merge of the open release-state PR's unchanged stamp into the base is judged as that release PR", () => {
    const { root, base, stamp, head } = landingFixture()

    const result = runGate(root, {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_HEAD_SHA: head,
      CHANGELOG_GATE_LANDING_PR: landedPr(stamp),
    })

    // then: the landing passes both gates, and the base's post-pin fragment stays for the next release
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toMatch(/release-state landing[\s\S]*changelog-gate: PASS[\s\S]*package logs PASS/)
  })

  test.each([{ devGainsFragment: false }, { devGainsFragment: true }])(
    "on the merge ref the landing passes, devGainsFragment=$devGainsFragment",
    ({ devGainsFragment }) => {
      const fixture = landingFixture({ mergeRef: true, devGainsFragment })

      const result = runGate(fixture.root, {
        CHANGELOG_GATE_BASE: fixture.base,
        CHANGELOG_GATE_HEAD_SHA: fixture.head,
        CHANGELOG_GATE_LANDING_PR: landedPr(fixture.stamp),
      })

      // then: a fragment the base gained after the landing branch was cut belongs to the next release
      expect(result.status, result.stdout + result.stderr).toBe(0)
      expect(result.stdout).toMatch(/release-state landing[\s\S]*changelog-gate: PASS[\s\S]*package logs PASS/)
    },
  )

  test.each([
    {
      name: "the second parent is not the release PR's head",
      fixture: {},
      pr: { headSha: "f".repeat(40) },
      reason: /second parent/,
    },
    {
      name: "the merge adds a changelog edit the stamp does not make",
      fixture: { extraChangelogEdit: true },
      pr: {},
      reason: /beyond the stamp/,
    },
    {
      name: "the release PR is closed",
      fixture: {},
      pr: { state: "CLOSED" },
      reason: /is not open/,
    },
    {
      name: "the release PR comes from a fork",
      fixture: {},
      pr: { headRepo: "someone/oh-my-openagent" },
      reason: /not from this repository/,
    },
    {
      name: "the PR it names is not a release-state PR",
      fixture: {},
      pr: { title: "chore: stamp" },
      reason: /not a release-state PR/,
    },
    {
      name: "a squash has one parent",
      fixture: { squash: true },
      pr: {},
      reason: /not a two-parent merge/,
    },
  ])("not a landing when $name", ({ fixture, pr, reason }) => {
    const { root, base, stamp, head } = landingFixture(fixture)

    const result = runGate(root, {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_HEAD_SHA: head,
      CHANGELOG_GATE_LANDING_PR: landedPr(stamp, pr),
    })

    // then: the gate falls back to an ordinary PR and refuses its changelog edits
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toMatch(reason)
    expect(result.stdout).toMatch(/not a release-state landing[\s\S]*only the release PR may edit the changelog/)
  })

  test("without the landed PR's facts the gate fails closed", () => {
    const { root, base, head } = landingFixture()

    const result = runGate(root, {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_HEAD_SHA: head,
    })

    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toMatch(/only the release PR may edit the changelog/)
  })
})

// The published landing is itself the marked PR. A later refresh merges dev into it, so its second parent
// is now dev and there is no separate open PR to identify the stamp (#16661).
describe("published release-state PR", () => {
  test.each([
    { scenario: "refreshed PR head", mergeRef: false, pass: true },
    { scenario: "CI merge ref after dev advances again", mergeRef: true, pass: true },
    { scenario: "missing version tag", pass: false },
    { scenario: "stamp absent from PR ancestry", pass: false },
    {
      scenario: "changed shipped code",
      pass: false,
      edits: file("packages/fixture/src/feature.js", "export const feature = 2\n"),
    },
    {
      scenario: "changed package log",
      pass: false,
      edits: file("packages/fixture/changes.md", "Unexpected log edit\n"),
    },
    { scenario: "changed later fragment", pass: false, edits: file("changes/unreleased/2.md", "Changed. (#2)\n") },
    { scenario: "deleted all later fragments", pass: false, edits: "D changes/unreleased\n" },
    { scenario: "fork with the same marker", pass: false },
  ])("$scenario", ({ scenario, pass, mergeRef, edits }) => {
    const { root, base, head } = landingFixture({
      published: true,
      tagged: scenario !== "missing version tag",
      squash: scenario === "stamp absent from PR ancestry",
      mergeRef,
      devGainsFragment: mergeRef,
      edits,
    })

    const result = runGate(root, {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_HEAD_SHA: head,
      CHANGELOG_GATE_BRANCH: "release/v5.1.51-source-state",
      CHANGELOG_GATE_TITLE: "release: v5.1.51",
      CHANGELOG_GATE_BODY: releaseBody,
      CHANGELOG_GATE_RELEASE: scenario === "fork with the same marker" ? "0" : "1",
      CHANGELOG_GATE_LANDING_PR: "",
    })
    expect(result.status, result.stdout + result.stderr).toBe(pass ? 0 : 1)
    if (scenario === "changed later fragment")
      expect(result.stdout).toContain("release notes differ from the published stamp")
    if (pass) expect(result.stdout).toMatch(/changelog-gate: PASS[\s\S]*package logs PASS/)
  })
})

describe("overlapping published release cuts (#16697)", () => {
  test.each([
    { name: "replays only the remaining fragments", pass: true },
    { name: "replays on the CI merge ref", pass: true, mergeRef: true },
    { name: "rejects an edited earlier log", baseEdits: file("CHANGELOG.md", changelog) },
    { name: "rejects a changed cut fragment", baseEdits: file("changes/unreleased/3.md", "Changed") },
    { name: "rejects an unreproducible tag", stampEdits: file("changes.md", "Extra") },
    { name: "rejects a hand-edited changelog", edits: file("CHANGELOG.md", changelog) },
    { name: "rejects a hand-edited block", edits: file("packages/fixture/changes.md", "Changed") },
    { name: "rejects a changed later fragment", edits: file("changes/unreleased/2.md", "Changed") },
    { name: "rejects a new fragment", edits: file("changes/unreleased/4.md", "Extra") },
    { name: "rejects a deleted later fragment", edits: "D changes/unreleased/2.md\n" },
    { name: "rejects a stray, non-shipped file", edits: file("private-notes.md", "Outside the stamp") },
    { name: "rejects a changed file mode", edits: file("changes/unreleased/2.md", "Next. (#2)\n", "100755") },
  ])("$name", (scenario) => {
    const { root, base, head } = landingFixture({ ...scenario, overlap: true, tagged: true })
    const result = runGate(root, {
      CHANGELOG_GATE_BASE: base,
      CHANGELOG_GATE_HEAD_SHA: head,
      CHANGELOG_GATE_BRANCH: "release/v5.1.51-source-state",
      CHANGELOG_GATE_TITLE: "release: v5.1.51",
      CHANGELOG_GATE_BODY: releaseBody,
      CHANGELOG_GATE_LANDING_PR: "",
    })
    expect(result.status, result.stdout + result.stderr).toBe(scenario.pass ? 0 : 1)
    if (!scenario.pass) expect(result.stdout).toContain("release notes differ from the published stamp")
  })
})
