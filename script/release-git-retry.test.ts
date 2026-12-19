/// <reference types="bun-types" />

// Release contract: publish.yml's "Prepare release state (generation)" step runs every remote git call through
// retry_git, so one stalled TLS handshake to github.com is retried instead of failing the release. These cases run the
// shipped helper against a fake git that fails a set number of times; sleep and (in one case) timeout are stubbed, so
// nothing waits and nothing reaches the network.

import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const helper = new URL("../.github/scripts/release-git-retry.sh", import.meta.url).pathname
const roots: string[] = []
afterAll(() => {
  for (const root of roots) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

const STALL = "fatal: unable to access 'https://github.com/owner/repo/': SSL connection timeout"
const LISTED = "0123456789abcdef0123456789abcdef01234567\trefs/heads/release/v9.9.9"

// Fails (exit 128, the stall's message) while fewer than FAIL_TIMES attempts have run, then lists one ref. Each attempt
// logs the trace variables it saw and its arguments.
const FAKE_GIT = `#!/usr/bin/env bash
n=$(( $(cat "$STATE/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$STATE/count"
echo "trace=\${GIT_TRACE:-} curl=\${GIT_CURL_VERBOSE:-} nodata=\${GIT_TRACE_CURL_NO_DATA:-} redact=\${GIT_TRACE_REDACT:-} args=$*" >> "$STATE/attempts"
if [ "$n" -le "$FAIL_TIMES" ]; then echo "partial output" ; echo "${STALL}" >&2; exit 128; fi
printf '%s\\t%s\\n' ${LISTED.split("\t").join(" ")}
`

// Stubs: sleep records its argument instead of waiting; STUB_TIMEOUT=1 makes the first time-limit call report a kill (124)
// without running the command, as the real limit does when it fires.
const STUBS = `sleep() { echo "$1" >> "$STATE/sleeps"; }
if [ -n "\${STUB_TIMEOUT:-}" ]; then
  release_git_time_limit() { echo "$1" >> "$STATE/limits"; if [ ! -e "$STATE/timed-out" ]; then : > "$STATE/timed-out"; return 124; fi; shift; "$@"; }
fi`

interface Outcome {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly attempts: readonly string[]
  readonly sleeps: readonly string[]
  readonly limits: readonly string[]
}

function lines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

function runRetry(failTimes: number, extra: Record<string, string> = {}): Outcome {
  const root = mkdtempSync(join(tmpdir(), "release-git-retry-"))
  roots.push(root)
  const bin = join(root, "bin")
  const state = join(root, "state")
  mkdirSync(bin)
  mkdirSync(state)
  writeFileSync(join(bin, "git"), FAKE_GIT)
  chmodSync(join(bin, "git"), 0o755)
  const script = `source "${helper}"\n${STUBS}\nretry_git "List release/v9.9.9" git ls-remote origin refs/heads/release/v9.9.9\n`
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: hermeticBashEnv(join(root, "tmp"), {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      STATE: state,
      FAIL_TIMES: String(failTimes),
      ...extra,
    }),
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    attempts: lines(join(state, "attempts")),
    sleeps: lines(join(state, "sleeps")),
    limits: lines(join(state, "limits")),
  }
}

const ARGS = "args=ls-remote origin refs/heads/release/v9.9.9"
const PLAIN = `trace= curl= nodata= redact= ${ARGS}`
const TRACED = `trace=1 curl=1 nodata=1 redact=1 ${ARGS}`

describe.skipIf(POSIX_WORKFLOW_ONLY)("retry_git bounds and retries a remote git call", () => {
  test("#given the first attempt succeeds #then it runs once, untraced, with no pause or warning", () => {
    const outcome = runRetry(0)
    expect(outcome.status).toBe(0)
    expect(outcome.stdout).toBe(`${LISTED}\n`)
    expect(outcome.attempts).toEqual([PLAIN])
    expect(outcome.sleeps).toEqual([])
    expect(outcome.stderr).not.toContain("::warning::")
  })

  test("#given two stalls #then the third attempt's output is the only output and retries are traced", () => {
    const outcome = runRetry(2)
    expect(outcome.status).toBe(0)
    expect(outcome.stdout).toBe(`${LISTED}\n`)
    expect(outcome.attempts).toEqual([PLAIN, TRACED, TRACED])
    expect(outcome.sleeps).toEqual(["5", "15"])
    expect(outcome.stderr).toContain("::warning::List release/v9.9.9: attempt 1/3 failed with exit 128.")
    expect(outcome.stderr).toContain("::warning::List release/v9.9.9: attempt 2/3 failed with exit 128.")
    expect(outcome.stderr).toContain(STALL)
    expect(outcome.stderr).not.toContain("::error::")
  })

  test("#given every attempt stalls #then it fails with git's status and error after three attempts", () => {
    const outcome = runRetry(3)
    expect(outcome.status).toBe(128)
    expect(outcome.stdout).toBe("")
    expect(outcome.attempts).toEqual([PLAIN, TRACED, TRACED])
    expect(outcome.sleeps).toEqual(["5", "15"])
    expect(outcome.stderr.split(STALL).length - 1).toBe(3)
    expect(outcome.stderr).toContain("::error::List release/v9.9.9 failed after 3 attempts (last exit 128)")
  })

  test("#given an attempt hits the time limit #then it is reported as a timeout and retried", () => {
    const outcome = runRetry(0, { STUB_TIMEOUT: "1" })
    expect(outcome.status).toBe(0)
    expect(outcome.stdout).toBe(`${LISTED}\n`)
    expect(outcome.limits).toEqual(["60", "60"])
    expect(outcome.attempts).toEqual([TRACED])
    expect(outcome.stderr).toContain("::warning::List release/v9.9.9: attempt 1/3 timed out after 60s.")
  })

  test("#given no timeout command on PATH (macOS) #then a stalled attempt is still cut off and reported", () => {
    const root = mkdtempSync(join(tmpdir(), "release-git-retry-notimeout-"))
    roots.push(root)
    const tools = join(root, "tools")
    mkdirSync(tools)
    for (const name of ["bash", "env", "cat", "mktemp", "rm", "sleep"]) {
      const found = ["/usr/bin", "/bin"].map((dir) => join(dir, name)).find((path) => existsSync(path))
      if (found !== undefined) symlinkSync(found, join(tools, name))
    }
    writeFileSync(join(tools, "git"), "#!/usr/bin/env bash\nexec sleep 30\n")
    chmodSync(join(tools, "git"), 0o755)
    const bash = join(tools, "bash")
    const script = `source "${helper}"\nif command -v timeout >/dev/null; then echo "timeout is on PATH" >&2; exit 3; fi\nretry_git "List release/v9.9.9" git ls-remote origin\n`
    const started = Date.now()
    const result = spawnSync(bash, ["-euo", "pipefail", "-c", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: hermeticBashEnv(join(root, "tmp"), {
        PATH: tools,
        RELEASE_GIT_ATTEMPT_SECONDS: "1",
        RELEASE_GIT_RETRY_PAUSES: "0",
      }),
    })
    expect(result.stderr).not.toContain("timeout is on PATH")
    expect(result.stderr).not.toContain("command not found")
    expect(result.status).toBe(124)
    expect(result.stderr).toContain("::warning::List release/v9.9.9: attempt 1/2 timed out after 1s.")
    expect(result.stderr).toContain("::error::List release/v9.9.9 failed after 2 attempts (last exit 124)")
    expect(Date.now() - started).toBeLessThan(15_000)
  })
})
