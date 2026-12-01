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
  baseRun?: {
    head: string
    conclusion: string
    event?: string
    branch?: string
    path?: string
    repo?: string
    trigger?: string
  }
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
  const baseRun = waiver?.baseRun ?? { head: at(0), conclusion: "failure" }
  writeFileSync(
    join(dir, "run-7.json"),
    JSON.stringify({
      head_sha: baseRun.head,
      conclusion: baseRun.conclusion,
      event: baseRun.event ?? "workflow_dispatch",
      head_branch: baseRun.branch ?? `dev-platforms/${baseRun.head}`,
      triggering_actor: { login: baseRun.trigger ?? "lead" },
      head_repository: { full_name: baseRun.repo ?? "o/p" },
      path: baseRun.path ?? ".github/workflows/ci.yml",
    }),
  )
  writeFileSync(join(dir, "issue-comments.json"), "[]")
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/bin/bash",
      'filter="" path="" method=GET body=""',
      "for ((i = 1; i <= $#; i++)); do",
      '  j=$((i + 1)); next="${!j:-}"',
      '  case "${!i}" in',
      '    --jq) filter="$next" ;;',
      '    --method) method="$next" ;;',
      '    repos/*) path="${!i}" ;;',
      '    -f) [[ "$next" == body=* ]] && body="${next#body=}" ;;',
      "  esac",
      "done",
      'case "$1 $2" in',
      '  "issue list") f=list.json ;;',
      '  "issue view") f=view-$3.json ;;',
      "  *)",
      '    if [ "$method" = POST ]; then printf "%s\\n" "$body" >> "$FAKE_DIR/posted.md"; exit 0; fi',
      '    case "$path" in',
      "      */issues/comments/*) f=comment-${path##*/}.json ;;",
      "      */issues/*/comments) f=issue-comments.json ;;",
      "      */collaborators/*) l=${path#*/collaborators/}; f=perm-${l%/permission}.json ;;",
      "      */actions/runs/*) f=run-${path##*/}.json ;;",
      "    esac ;;",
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
        GITHUB_OUTPUT: join(dir, "output"),
        RUN_URL: "https://github.com/o/p/actions/runs/4242",
      },
    },
  )
  const summary = join(dir, "summary.md")
  return {
    dir,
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
    [
      "the base run is in another repository",
      { block: waiverBlock(at(2)).replace("github.com/o/p/", "github.com/x/y/") },
      "needs exactly one base_run",
    ],
  ])("#when %s #then the release is refused", (_case, waiver, reason) => {
    const { status, log } = gate([introduced], at(2), waiver)
    expect(status).not.toBe(0)
    expect(log).toContain(`platform_red_waiver refused: `)
    expect(log).toContain(reason)
  })

  posixBashTest.each([
    ["ran on a commit newer than the release source", { head: at(3), conclusion: "failure" }, "not a strict ancestor"],
    ["ran on the release source itself", { head: at(2), conclusion: "failure" }, "not a strict ancestor"],
    ["succeeded", { head: at(0), conclusion: "success" }, "concluded 'success'"],
    ["was cancelled", { head: at(0), conclusion: "cancelled" }, "concluded 'cancelled'"],
    [
      "is a pull request run",
      { head: at(0), conclusion: "failure", event: "pull_request" },
      "not a dev push, schedule",
    ],
    [
      "is a push on another branch",
      { head: at(0), conclusion: "failure", event: "push", branch: "feature" },
      "not on dev",
    ],
    [
      "is a dispatch on another branch",
      { head: at(0), conclusion: "failure", branch: "release-ci/x" },
      "not a pinned dev run",
    ],
    ["is another workflow", { head: at(0), conclusion: "failure", path: ".github/workflows/x.yml" }, "not ci.yml"],
    ["ran in another repository", { head: at(0), conclusion: "failure", repo: "x/y" }, "ran in x/y"],
  ])(
    "#when the base run %s #then it is not pre-release evidence and the release is refused",
    (_case, baseRun, reason) => {
      const { status, log } = gate([introduced], at(2), { baseRun })
      expect(status).not.toBe(0)
      expect(log).toContain("::error::waiver base_run not a pre-release red")
      expect(log).toContain(reason)
    },
  )

  // #15970: job_test pairs are handed to the release push proof as waiver_platform; the proof judges them.
  const withPairs = (pairs: string[]) => waiverBlock(at(2)).replace("test: b", `test: b\n${pairs.join("\n")}`)

  posixBashTest("#when the block names job_test pairs #then they reach the push proof with the base run's head", () => {
    const block = withPairs(["job_test: test-windows-2 (a) :: script/x.test.ts > s > #given t"])
    const { status, dir } = gate([introduced], at(2), { block })
    expect(status).toBe(0)
    expect(JSON.parse(gateOutputs(dir)["waiver_platform"] ?? "null")).toEqual({
      releaseSha: at(2),
      baseSha: at(0),
      baseRun: "7",
      pairs: [{ job: "test-windows-2 (a)", test: "script/x.test.ts > s > #given t" }],
    })
  })

  posixBashTest.each([
    ["more than 30 job_test pairs", Array.from({ length: 31 }, (_, i) => `job_test: j :: t${i}`), "more than 30"],
    ["a job_test line without its job", ["job_test: only a test"], "not release_sha, base_run, test or job_test"],
  ])("#when the block has %s #then the release is refused", (_case, pairs, reason) => {
    const { status, log } = gate([introduced], at(2), { block: withPairs(pairs) })
    expect(status).not.toBe(0)
    expect(log).toContain(reason)
  })

  posixBashTest.each([
    ["a push on dev", { head: at(0), conclusion: "failure", event: "push", branch: "dev" }],
    ["a scheduled run on dev", { head: at(0), conclusion: "failure", event: "schedule", branch: "dev" }],
  ])("#when the base run is %s #then it is dev's own evidence and admitted", (_case, baseRun) => {
    expect(gate([introduced], at(2), { baseRun }).status).toBe(0)
  })

  posixBashTest(
    "#when a pinned dev run was dispatched by someone without maintain #then the release is refused",
    () => {
      const { status, log } = gate([introduced], at(2), {
        baseRun: { head: at(0), conclusion: "failure", trigger: "writer" },
      })
      expect(status).not.toBe(0)
      expect(log).toContain("writer has repository role 'write'")
    },
  )

  posixBashTest("#when a second open tracker is not waived #then its red still refuses the release", () => {
    const { status, log } = gate({ 15784: [introduced], 15800: [introduced] }, at(2), {})
    expect(status).not.toBe(0)
    expect(log).toContain("#15784: waived")
    expect(log).toContain("#15800 is red from")
  })
})

// The record job (publish.yml record-platform-red-waiver) runs from the parsed workflow against the same fake gh, fed
// the gate's own GITHUB_OUTPUT, so the posted body is what the gate admitted, not a fixture.
type WorkflowStep = { name?: string; run?: string }
type WorkflowJob = { if?: string; permissions?: Record<string, string>; steps?: WorkflowStep[] }
const publish = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as { jobs: Record<string, WorkflowJob> }
const recordJob = publish.jobs["record-platform-red-waiver"]

function gateOutputs(dir: string) {
  const lines = readFileSync(join(dir, "output"), "utf8").split("\n")
  const values: Record<string, string> = {}
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ""
    const heredoc = /^(\w+)<<(.+)$/.exec(line)
    if (heredoc) {
      const end = lines.indexOf(heredoc[2] ?? "", index + 1)
      values[heredoc[1] ?? ""] = lines.slice(index + 1, end).join("\n")
      index = end
    } else if (line.includes("=")) {
      values[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1)
    }
  }
  return values
}

function record(dir: string, platformWaived = "") {
  const outputs = gateOutputs(dir)
  writeFileSync(join(dir, "record.sh"), recordJob?.steps?.[0]?.run ?? "exit 9")
  const run = spawnSync("bash", [join(dir, "record.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"]}`,
      FAKE_DIR: dir,
      GH_REPO: "o/p",
      WAIVER_ISSUE: outputs["waiver_issue"] ?? "",
      WAIVER_RECORD: outputs["waiver_record"] ?? "",
      PLATFORM_WAIVED: platformWaived,
      RUN_ID: "4242",
    },
  })
  const posted = join(dir, "posted.md")
  return { status: run.status, posted: existsSync(posted) ? readFileSync(posted, "utf8") : "" }
}

describe("#given an admitted platform_red_waiver #when the parent run records its use", () => {
  posixBashTest(
    "#then one tracker comment names the source, publish run, base run and tests, and a rerun adds none",
    () => {
      const admitted = gate([introduced], at(2), {})
      expect(admitted.status).toBe(0)
      expect(gateOutputs(admitted.dir)["waiver_issue"]).toBe("15784")
      const first = record(admitted.dir)
      expect(first.status).toBe(0)
      expect(first.posted).toContain(`Release source: \`${at(2)}\``)
      expect(first.posted).toContain("Publish run: https://github.com/o/p/actions/runs/4242")
      expect(first.posted).toContain(
        `Base run: https://github.com/o/p/actions/runs/7 (\`failure\` at \`${at(0)}\`; workflow_dispatch on \`dev-platforms/${at(0)}\` by \`lead\`)`,
      )
      expect(first.posted).toContain("accepted by the push proof:\nnone needed")
      expect(first.posted).toContain("  - `a`\n  - `b`")
      writeFileSync(join(admitted.dir, "issue-comments.json"), JSON.stringify([{ body: first.posted }]))
      const rerun = record(admitted.dir)
      expect(rerun.status).toBe(0)
      expect(rerun.posted.split("<!-- platform-red-waiver-use run=4242 -->")).toHaveLength(2)
    },
  )

  posixBashTest(
    "#then the platform failures listed are the proof's accepted pairs, never the comment's job_test lines",
    () => {
      const block = waiverBlock(at(2)).replace("test: b", "test: b\njob_test: test-windows-2 (a) :: from the comment")
      const admitted = gate([introduced], at(2), { block })
      const posted = record(admitted.dir, "- `test-windows-2 (a)`: `accepted by the proof`").posted
      expect(posted).toContain("accepted by the push proof:\n- `test-windows-2 (a)`: `accepted by the proof`")
      expect(posted).not.toContain("from the comment")
    },
  )

  // Release contract (#15970): the tracker record and the release notes list only what the release push proof accepted.
  // This pins the wiring that carries it, and runs the notes step's own body.
  test("#then the proof's accepted pairs flow from source_ci to the record job and the release notes", () => {
    const gateReuse = publish.jobs["gate-reuse"] as WorkflowJob & { outputs?: Record<string, string> }
    expect(gateReuse.outputs?.["platform_waived"]).toBe("${{ steps.source_ci.outputs.platform_waived }}")
    const sourceCi = gateReuse.steps?.find(
      (step) => step.name === "Require successful CI for prepared release source",
    ) as WorkflowStep & {
      env?: Record<string, string>
    }
    expect(sourceCi.env?.["PLATFORM_WAIVER"]).toBe("${{ steps.platform_red.outputs.waiver_platform }}")
    expect(sourceCi.run).toContain('accepted="$(require_push_validation "$REPOSITORY" "$push_run" "$PLATFORM_WAIVER")"')
    expect(sourceCi.run).toContain('record_platform_waived "$accepted"')
    expect(sourceCi.run).toContain('release_ci_deciding_reds "$RED" "${PLATFORM_WAIVER:-}"')
    const recordEnv = (recordJob?.steps?.[0] as WorkflowStep & { env?: Record<string, string> }).env
    expect(recordEnv?.["PLATFORM_WAIVED"]).toBe("${{ needs.gate-reuse.outputs.platform_waived }}")
  })

  posixBashTest("#then the release notes list the accepted pairs, or say the waiver was not needed", () => {
    const release = publish.jobs["release"] as WorkflowJob & { needs?: string[] }
    expect(release.needs).toContain("gate-reuse")
    const step = release.steps?.find((entry) => entry.name === "Generate changelog") as WorkflowStep & {
      env?: Record<string, string>
    }
    expect(step.env?.["PLATFORM_WAIVED"]).toBe("${{ needs.gate-reuse.outputs.platform_waived }}")
    expect(Object.keys(step.env ?? {})).not.toContain("WAIVER_RECORD")
    expect(step.env?.["PLATFORM_WAIVER_ISSUE"]).toBe("${{ needs.gate-reuse.outputs.platform_red_waiver_issue }}")
    const dir = mkdtempSync(join(root, "notes-"))
    writeFileSync(
      join(dir, "bun"),
      '#!/bin/bash\n[ "$2" = script/print-release-notes.ts ] && echo "## 5.1.91 notes"\nexit 0\n',
    )
    chmodSync(join(dir, "bun"), 0o755)
    const notes = (waived: string, issue: string) => {
      const body = (step.run ?? "").replaceAll("/tmp/", `${dir}/`)
      const run = spawnSync("bash", ["-c", body], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env["PATH"]}`,
          VERSION: "5.1.91",
          PLATFORM_WAIVED: waived,
          PLATFORM_WAIVER_ISSUE: issue,
        },
      })
      expect(run.status, run.stderr).toBe(0)
      return readFileSync(join(dir, "changelog.md"), "utf8")
    }
    expect(notes("- `test-windows-2 (a)`: `t`", "15784")).toContain(
      "## Known macOS/Windows test failures waived for this release\n\n- `test-windows-2 (a)`: `t`",
    )
    expect(notes("", "15784")).toContain(
      "A platform waiver on #15784 was admitted, but the release CI passed without it.",
    )
    expect(notes("", "")).toBe("## 5.1.91 notes\n")
  })

  // Release security contract: only the parent posts (the child re-admits the same waiver), and only this job may write
  // issues; the gate's own job keeps read.
  test("#then only the parent's record job holds issues: write", () => {
    expect(recordJob?.if).toContain("inputs.prepared_release_sha == ''")
    expect(recordJob?.permissions).toEqual({ issues: "write" })
    expect(publish.jobs["gate-reuse"]?.permissions?.["issues"]).toBe("read")
  })
})
