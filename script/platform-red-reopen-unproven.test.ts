/// <reference types="bun-types" />

// Release contract (#15542, #15784): publish.yml refuses a release while a ci:platform-red issue is open, so only
// close-when-green's proof may close it. Any other close (a closing keyword in a merged pull request, a person) is
// reopened. These cases run the real script against a fake gh that answers from recorded issue events and comments.
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const posixBashTest = test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "exit 0"]).status !== 0)
const root = mkdtempSync(join(tmpdir(), "platform-red-reopen-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const proof =
  "Every macOS/Windows job this issue tracks ran its tests and passed on `dev` in the latest push run of its own workflow, at or after the commit it was red at:"

interface Case {
  readonly closer: { readonly login: string; readonly commit: string | null }
  readonly lastComment: { readonly login: string; readonly body: string }
  readonly unreadable?: boolean
}

function run(name: string, input: Case) {
  const dir = join(root, name)
  const bin = join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const events = [
    { event: "labeled", created_at: "2026-11-30T09:00:00Z", commit_id: null, actor: { login: "github-actions[bot]" } },
    { event: "closed", created_at: "2026-11-30T10:45:14Z", commit_id: null, actor: { login: "someone" } },
    { event: "reopened", created_at: "2026-11-30T10:47:35Z", commit_id: null, actor: { login: "someone" } },
    {
      event: "closed",
      created_at: "2026-11-30T13:08:38Z",
      commit_id: input.closer.commit,
      actor: { login: input.closer.login },
    },
  ]
  const comments = [
    {
      created_at: "2026-11-30T09:00:00Z",
      user: { login: "github-actions[bot]" },
      body: "A macOS/Windows job turned red",
    },
    { created_at: "2026-11-30T13:08:37Z", user: { login: input.lastComment.login }, body: input.lastComment.body },
  ]
  writeFileSync(join(dir, "events.json"), JSON.stringify(events))
  writeFileSync(join(dir, "comments.json"), JSON.stringify(comments))
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/bash",
      'echo "$*" >> "$FAKE_DIR/calls"',
      '[ "$1" = issue ] && exit 0',
      '[ -n "$UNREADABLE" ] && { echo "gh: HTTP 502" >&2; exit 1; }',
      'for ((i = 1; i <= $#; i++)); do [ "${!i}" = --jq ] && { j=$((i + 1)); filter="${!j}"; }; done',
      'case "$*" in *"/events"*) file=events.json ;; *) file=comments.json ;; esac',
      'jq -r "$filter" "$FAKE_DIR/$file"',
      "",
    ].join("\n"),
  )
  chmodSync(join(bin, "gh"), 0o755)
  writeFileSync(join(dir, "calls"), "")
  const result = spawnSync(
    "bash",
    [new URL("../.github/scripts/platform-red-reopen-unproven.sh", import.meta.url).pathname],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        FAKE_DIR: dir,
        GH_REPO: "owner/project",
        ISSUE: "15784",
        UNREADABLE: input.unreadable ? "1" : "",
      },
    },
  )
  const reopen = readFileSync(join(dir, "calls"), "utf8")
    .split("\n")
    .find((call) => call.startsWith("issue reopen 15784"))
  return { status: result.status, reopen, stderr: result.stderr }
}

describe("#given a ci:platform-red tracker that was just closed", () => {
  posixBashTest(
    "#when a merged pull request's closing keyword closed it #then it is reopened naming that commit",
    () => {
      const { status, reopen, stderr } = run("keyword", {
        closer: { login: "integrator", commit: "6fa73660e8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        lastComment: { login: "github-actions[bot]", body: "A macOS/Windows job is still red" },
      })
      expect(status).toBe(0)
      expect(reopen).toContain("commit `6fa73660e8`")
    },
  )

  posixBashTest("#when a person closed it without the proof #then it is reopened", () => {
    const { reopen } = run("person", {
      closer: { login: "someone", commit: null },
      lastComment: { login: "someone", body: "closing for the release gate" },
    })
    expect(reopen).toContain("someone closed this tracker")
  })

  posixBashTest("#when close-when-green closed it with its proof comment #then it stays closed", () => {
    const { status, reopen } = run("proved", {
      closer: { login: "github-actions[bot]", commit: null },
      lastComment: { login: "github-actions[bot]", body: `${proof}\n\n- \`test-windows-1 (a)\`: passed` },
    })
    expect(status).toBe(0)
    expect(reopen).toBeUndefined()
  })

  posixBashTest("#when someone else pasted the proof sentence #then it is still reopened", () => {
    const { reopen } = run("forged", {
      closer: { login: "someone", commit: null },
      lastComment: { login: "someone", body: proof },
    })
    expect(reopen).toBeDefined()
  })

  posixBashTest("#when the issue events cannot be read #then the step fails and nothing is reopened", () => {
    const { status, reopen } = run("unreadable", {
      closer: { login: "someone", commit: null },
      lastComment: { login: "someone", body: "x" },
      unreadable: true,
    })
    expect(status).not.toBe(0)
    expect(reopen).toBeUndefined()
  })
})
