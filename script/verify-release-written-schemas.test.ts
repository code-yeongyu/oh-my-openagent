/// <reference types="bun-types" />

// Release contract (#13256): ci.yml compares the committed assets/*.schema.json with a fresh generator run exactly when a
// pull request's own diff changes them, at the PR's head commit, whatever the branch is called.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const verifier = fileURLToPath(new URL("./verify-release-written-schemas.ts", import.meta.url))
const repo = mkdtempSync(join(tmpdir(), "release-written-schemas-"))
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim()
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}
const schema = "assets/omo.schema.json"
let lastRelease = ""

beforeAll(() => {
  git("init", "-q", "-b", "dev")
  git("config", "core.autocrlf", "false")
  // The generator writes both schemas from schema-source.txt into the directory it is given.
  write(
    "script/build-schema.ts",
    `import fs from 'node:fs';
    const dir=process.argv[2]??'dist';fs.mkdirSync(dir,{recursive:true});
    const s=fs.readFileSync('schema-source.txt','utf8');
    fs.writeFileSync(dir+'/omo.schema.json',s);fs.writeFileSync(dir+'/oh-my-opencode.schema.json',s);`,
  )
  write("schema-source.txt", "v1\n")
  write(schema, "v1\n")
  write("assets/oh-my-opencode.schema.json", "v1\n")
  git("add", "-A")
  git("commit", "-qm", "release: v1")
  lastRelease = git("rev-parse", "HEAD")
})
afterAll(() => rmSync(repo, { recursive: true, force: true }))

// The pull request's merge ref: its head (built by `change` on `branch` from `from`) merged into the base tip `into`.
function mergeRef(branch: string, from: string, change: () => void, into: string): string {
  git("checkout", "-q", "--detach", from)
  git("checkout", "-q", "-B", branch)
  change()
  git("add", "-A")
  git("commit", "-qm", branch)
  git("checkout", "-q", "--detach", into)
  git("merge", "-q", "--no-ff", "--no-edit", branch)
  return git("rev-parse", "HEAD")
}

function verify(merge: string) {
  return spawnSync("bun", [verifier, merge], { cwd: repo, encoding: "utf8" })
}

function devWithSourceChange(): string {
  git("checkout", "-q", "--detach", lastRelease)
  write("schema-source.txt", "v2\n")
  git("commit", "-qam", "dev changes the schema source")
  return git("rev-parse", "HEAD")
}

test("#given an ordinary PR on a release/* branch that leaves the schemas alone #then it is not compared, though dev's source moved", () => {
  const dev = devWithSourceChange()
  const run = verify(mergeRef("release/fix-notes", dev, () => write("notes.md", "x\n"), dev))
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).toContain("does not change assets/*.schema.json")
})

test("#given a landing on a non-release branch that commits stale schema bytes #then it fails and names the file", () => {
  const dev = devWithSourceChange()
  const run = verify(mergeRef("land/v2", dev, () => write(schema, "stale\n"), dev))
  expect(run.status).toBe(1)
  expect(run.stderr).toContain(`${schema} differ from a fresh`)
})

// A pinned stamp landed on a dev that gained a config key after the pin (publish.yml's landing): parents (base, stamp).
// stampWritesSchemas false: the pin already carries the released schemas, so the stamp only moves versions, and dev
// committed its unreleased schema bytes with the new key (v5.1.111 over #10378).
function landing(landedSchemas: string, { stampWritesSchemas = true } = {}): string {
  git("checkout", "-q", "--detach", lastRelease)
  write("package.json", '{ "name": "fixture", "version": "1.0.0" }\n')
  write("packages/omo-native/package.json", '{ "name": "omo-ai", "version": "1.0.0" }\n')
  write("schema-source.txt", "v2\n")
  if (!stampWritesSchemas) {
    write(schema, "v2\n")
    write("assets/oh-my-opencode.schema.json", "v2\n")
  }
  git("add", "-A")
  git("commit", "-qm", "the pinned release source")
  const pin = git("rev-parse", "HEAD")
  write("package.json", '{ "name": "fixture", "version": "2.0.0" }\n')
  write("packages/omo-native/package.json", '{ "name": "omo-ai", "version": "2.0.0" }\n')
  write(schema, "v2\n")
  write("assets/oh-my-opencode.schema.json", "v2\n")
  git("commit", "-qam", "release stamp v2")
  const stamp = git("rev-parse", "HEAD")
  git("checkout", "-q", "--detach", pin)
  write("schema-source.txt", "v2 plus an unreleased key\n")
  if (!stampWritesSchemas) {
    write(schema, "v2 plus an unreleased key\n")
    write("assets/oh-my-opencode.schema.json", "v2 plus an unreleased key\n")
  }
  git("commit", "-qam", "dev adds a config key after the pin")
  const base = git("rev-parse", "HEAD")
  git("merge", "-q", "--no-ff", "--no-commit", stamp)
  write(schema, landedSchemas)
  write("assets/oh-my-opencode.schema.json", landedSchemas)
  git("add", "-A")
  git("commit", "-qm", "Land release v2 on dev")
  const landed = git("rev-parse", "HEAD")
  git("checkout", "-q", "--detach", base)
  git("merge", "-q", "--no-ff", "--no-edit", landed)
  return git("rev-parse", "HEAD")
}

test("#given a pinned landing that keeps the stamp's schemas #then it passes although dev gained a config key after the pin", () => {
  const run = verify(landing("v2\n"))
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).toContain("equal to a fresh")
})

test("#given a landing of a stamp that left the schemas alone #then it keeps the stamp's schemas and passes over dev's committed unreleased ones", () => {
  const run = verify(landing("v2\n", { stampWritesSchemas: false }))
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).toContain("equal to a fresh")
})

test("#given a pinned landing checked out at depth 2 as CI does #then the stamp is still found and its kept schemas pass", () => {
  const merge = landing("v2\n")
  git("branch", "-f", "pr-merge", merge)
  git("config", "uploadpack.allowAnySHA1InWant", "true")
  const clone = mkdtempSync(join(tmpdir(), "release-written-schemas-shallow-"))
  try {
    execFileSync("git", ["clone", "-q", "--no-local", "--depth", "2", "--branch", "pr-merge", `file://${repo}`, clone])
    const run = spawnSync(process.execPath, [verifier, merge], { cwd: clone, encoding: "utf8" })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain("equal to a fresh")
  } finally {
    rmSync(clone, { recursive: true, force: true })
  }
})

test("#given a pinned landing whose schemas were rebuilt on the newer dev #then it fails: they would publish unreleased config", () => {
  const run = verify(landing("v2 plus an unreleased key\n"))
  expect(run.status).toBe(1)
  expect(run.stderr).toContain("differ from the landed release stamp")
})

test("#given a release stamp whose schemas match its own head #then it passes although the base gained a source change after it", () => {
  const dev = devWithSourceChange()
  const stamp = () => {
    write(schema, "v2\n")
    write("assets/oh-my-opencode.schema.json", "v2\n")
  }
  git("checkout", "-q", "--detach", dev)
  write("schema-source.txt", "v3\n")
  git("commit", "-qam", "dev moves on after the stamp")
  const movedBase = git("rev-parse", "HEAD")
  const run = verify(mergeRef("release/v2-source-state", dev, stamp, movedBase))
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).toContain("equal to a fresh")
  expect(
    git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree ")),
  ).toHaveLength(1)
})
