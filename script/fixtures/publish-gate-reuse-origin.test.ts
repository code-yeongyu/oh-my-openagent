import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGitOrigin } from "./publish-gate-reuse-origin"

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("#given the hermetic git env #when a checkout commits, fetches and pushes #then git starts no detached maintenance or gc that could outlive the test (#15495)", () => {
  const root = mkdtempSync(join(tmpdir(), "publish-origin-maintenance-"))
  scratch.push(root)
  const fixture = createGitOrigin(root)
  const checkout = join(root, "checkout")
  fixture.initCheckout(checkout)
  const trace = join(root, "trace2.json")
  const env = { ...fixture.gitEnv, GIT_TRACE2_EVENT: trace }
  const git = (args: readonly string[]): void => {
    const result = spawnSync("git", args, { cwd: checkout, env, encoding: "utf8" })
    expect({ args, status: result.status, stderr: result.stderr }).toEqual({ args, status: 0, stderr: "" })
  }

  git(["fetch", "-q", "origin"])
  writeFileSync(join(checkout, "note.txt"), "note\n")
  git(["add", "note.txt"])
  git(["-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-q", "-m", "note"])
  git(["push", "-q", "origin", "HEAD:refs/heads/maintenance-probe"])

  const children = readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter((event) => event.event === "child_start")
    .map((event) => event.argv ?? [])
  // git >= 2.47 names the detach in the child's argv; an older git runs `gc --auto` and detaches it per gc.autoDetach.
  const gcAutoDetach = spawnSync("git", ["config", "--get", "gc.autoDetach"], { cwd: checkout, env, encoding: "utf8" })
    .stdout.trim()
  const detached = children.filter(
    (argv) => argv.includes("--detach") || (argv.includes("gc") && argv.includes("--auto") && gcAutoDetach !== "false"),
  )
  expect(detached).toEqual([])
})
