/// <reference types="bun-types" />

// Release contract (#15542): publish.yml refuses a release while a ci:platform-red issue is open, unless the release is
// pinned to a source that predates every red the tracker records. The gate runs against a fake gh answering with the
// tracker's own line shapes (platform-red-first-red.sh) and a real git history, so ancestry decides, not a string match.
// A platform_red_waiver (#15695) waives one tracker only for a maintainer's unedited, recent comment naming the exact
// release source; the fake gh answers the comment and permission reads from per-case files.
import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const posixBashTest = test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "exit 0"]).status !== 0)
const root = mkdtempSync(join(tmpdir(), "platform-red-gate-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const repo = join(root, "repo")
mkdirSync(repo)
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim()
git("init", "-q", "-b", "dev")
const shas: string[] = []
for (let index = 0; index < 4; index++) {
  writeFileSync(join(repo, "f"), `${index}\n`)
  git("add", "f")
  git("commit", "-qm", `merge ${index}`)
  shas.push(git("rev-parse", "HEAD"))
}
const at = (index: number) => shas[index] ?? ""

interface Waiver {
  url?: string
  author?: string
  issue?: number
  createdHoursAgo?: number
  editedHoursAgo?: number
  block?: string
  actor?: string
}
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z")
const waiverBlock = (sha: string) =>
  [
    "```platform-red-waiver",
    `release_sha: ${sha}`,
    "base_run: https://github.com/o/p/actions/runs/7",
    "test: a",
    "test: b",
    "```",
  ].join("\n")

let cases = 0
// trackers maps each open ci:platform-red issue number to the red lines its body records.
function gate(trackers: Record<number, string[]> | string[] | null, releaseSha: string, waiver?: Waiver) {
  const dir = join(root, String(cases++))
  mkdirSync(dir)
  const open: Record<number, string[]> = Array.isArray(trackers) ? { 15784: trackers } : (trackers ?? {})
  writeFileSync(join(dir, "list.json"), JSON.stringify(Object.keys(open).map((number) => ({ number: Number(number) }))))
  for (const [number, lines] of Object.entries(open)) {
    const body = `A macOS/Windows job is red on dev at \`${at(3)}\`.\n\n${lines.join("\n")}`
    writeFileSync(join(dir, `view-${number}.json`), JSON.stringify({ body, comments: [] }))
  }
  for (const [login, role] of [
    ["lead", "admin"],
    ["maint", "maintain"],
    ["writer", "write"],
  ] as const) {
    writeFileSync(join(dir, `perm-${login}.json`), JSON.stringify({ role_name: role }))
  }
  const created = iso(waiver?.createdHoursAgo ?? 1)
  writeFileSync(
    join(dir, "comment-9.json"),
    JSON.stringify({
      user: { login: waiver?.author ?? "lead" },
      created_at: created,
      updated_at: waiver?.editedHoursAgo === undefined ? created : iso(waiver.editedHoursAgo),
      issue_url: `https://api.github.com/repos/o/p/issues/${waiver?.issue ?? 15784}`,
      body: `LEAD waiver: every strand was red on the base already.\n\n${waiver?.block ?? waiverBlock(releaseSha)}\n`,
    }),
  )
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/bin/bash",
      'for ((i = 1; i <= $#; i++)); do [ "${!i}" = --jq ] && { j=$((i + 1)); filter="${!j}"; }; done',
      'case "$1 $2" in',
      '  "issue list") f=list.json ;;',
      '  "issue view") f=view-$3.json ;;',
      '  "api repos/o/p/issues/comments/"*) f=comment-${2##*/}.json ;;',
      '  "api repos/o/p/collaborators/"*) l=${2#*/collaborators/}; f=perm-${l%/permission}.json ;;',
      "esac",
      'jq -r "$filter" "$FAKE_DIR/$f"',
      "",
    ].join("\n"),
  )
  chmodSync(join(dir, "gh"), 0o755)
  const run = spawnSync(
    "bash",
    [new URL("../.github/scripts/platform-red-release-gate.sh", import.meta.url).pathname],
    {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"]}`,
        FAKE_DIR: dir,
        GH_REPO: "o/p",
        RELEASE_SHA: releaseSha,
        PLATFORM_RED_WAIVER: waiver ? (waiver.url ?? "https://github.com/o/p/issues/15784#issuecomment-9") : "",
        ACTOR: waiver?.actor ?? "maint",
        TRIGGERING_ACTOR: waiver?.actor ?? "maint",
        PREPARED_RELEASE_SHA: "",
        GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      },
    },
  )
  const summary = join(dir, "summary.md")
  return {
    status: run.status,
    log: `${run.stdout}${run.stderr}`,
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  }
}

const introduced = `- [test-windows-1 (a)](https://x/actions/runs/1/job/2) on \`windows-latest\`: first red after merging #2 at \`${at(2).slice(0, 10)}\` ([run](https://x)); green at the commit before (\`${at(1).slice(0, 10)}\`)`
const ranged = `- [test-windows-1 (a)](https://x/actions/runs/1/job/2) on \`windows-latest\`: first red on the pinned dev run at \`${at(3).slice(0, 10)}\` ([run](https://x)); the cause is one of the merges in https://github.com/o/p/compare/${at(1)}...${at(3)} (last green run at \`${at(1).slice(0, 10)}\`)`

describe("#given the release gate", () => {
  posixBashTest("#when no tracker is open #then the release passes", () => {
    expect(gate(null, "").status).toBe(0)
  })

  posixBashTest("#when a tracker is open and the release is the dev head #then it is refused", () => {
    expect(gate([introduced], "").status).not.toBe(0)
  })

  posixBashTest(
    "#when the pinned source predates the merge that turned the job red #then it passes and logs the exemption",
    () => {
      const { status, log } = gate([introduced], at(1))
      expect(status).toBe(0)
      expect(log).toContain("exempt")
    },
  )

  posixBashTest("#when the pinned source contains the merge that turned the job red #then it is refused", () => {
    expect(gate([introduced], at(2)).status).not.toBe(0)
  })

  posixBashTest("#when the red is a range and the source is its last green commit #then it passes", () => {
    expect(gate([ranged], at(1)).status).toBe(0)
  })

  posixBashTest("#when the red is a range and the source is inside it #then it is refused", () => {
    expect(gate([ranged], at(2)).status).not.toBe(0)
  })

  posixBashTest("#when a red's start is unknown #then it is refused", () => {
    const unknown = `- [test-windows-1 (a)](https://x/actions/runs/1/job/2) on \`windows-latest\`: first red after merging #2 at \`${at(2).slice(0, 10)}\` ([run](https://x)); no green run in the last 30 runs`
    expect(gate([unknown], at(0)).status).not.toBe(0)
  })
})

describe("#given a platform_red_waiver on a release whose source carries the red", () => {
  posixBashTest(
    "#when a maintainer's unedited comment names the exact source #then that tracker is waived and logged",
    () => {
      const { status, log, summary } = gate([introduced], at(2), {})
      expect(status).toBe(0)
      expect(log).toContain("#15784: waived")
      expect(summary).toContain("https://github.com/o/p/issues/15784#issuecomment-9")
      expect(summary).toContain(at(2))
      expect(summary).toContain("2 test name(s)")
    },
  )

  posixBashTest.each([
    ["the comment names another source", { block: waiverBlock(at(1)) }, "names release source"],
    ["the comment's author is not admin or maintain", { author: "writer" }, "writer has repository role 'write'"],
    ["the dispatcher is not admin or maintain", { actor: "writer" }, "writer has repository role 'write'"],
    [
      "the comment is on a tracker that is no longer open",
      { url: "https://github.com/o/p/issues/15700#issuecomment-9", issue: 15700 },
      "#15700 is not an open ci:platform-red issue",
    ],
    ["the comment was edited after it was posted", { editedHoursAgo: 0 }, "was edited"],
    ["the comment is older than 7 days", { createdHoursAgo: 24 * 8 }, "valid for 7 days"],
    ["the block names no test", { block: waiverBlock(at(2)).replace(/\ntest: .*/g, "") }, "names no test"],
  ])("#when %s #then the release is refused", (_case, waiver, reason) => {
    const { status, log } = gate([introduced], at(2), waiver)
    expect(status).not.toBe(0)
    expect(log).toContain(`platform_red_waiver refused: `)
    expect(log).toContain(reason)
  })

  posixBashTest("#when a second open tracker is not waived #then its red still refuses the release", () => {
    const { status, log } = gate({ 15784: [introduced], 15800: [introduced] }, at(2), {})
    expect(status).not.toBe(0)
    expect(log).toContain("#15784: waived")
    expect(log).toContain("#15800 is red from")
  })
})
