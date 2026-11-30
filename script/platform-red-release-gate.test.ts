/// <reference types="bun-types" />

// Release contract (#15542): publish.yml refuses a release while a ci:platform-red issue is open, unless the release is
// pinned to a source that predates every red the tracker records. The gate runs against a fake gh answering with the
// tracker's own line shapes (platform-red-first-red.sh) and a real git history, so ancestry decides, not a string match.
import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

let cases = 0
function gate(trackerLines: string[] | null, releaseSha: string) {
  const dir = join(root, String(cases++))
  mkdirSync(dir)
  const body =
    trackerLines === null ? null : `A macOS/Windows job is red on dev at \`${at(3)}\`.\n\n${trackerLines.join("\n")}`
  writeFileSync(join(dir, "list.json"), JSON.stringify(body === null ? [] : [{ number: 15784 }]))
  writeFileSync(join(dir, "view.json"), JSON.stringify({ body: body ?? "", comments: [] }))
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/bin/bash",
      'for ((i = 1; i <= $#; i++)); do [ "${!i}" = --jq ] && { j=$((i + 1)); filter="${!j}"; }; done',
      'case "$1 $2" in "issue list") f=list.json ;; *) f=view.json ;; esac',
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
      },
    },
  )
  return { status: run.status, log: `${run.stdout}${run.stderr}` }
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
