import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { checkTrackedOutputs } from "./check-tracked-outputs.mjs"

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), "omo-output-tracking-"))
  roots.push(root)
  git(root, "init", "--quiet")
  const write = (name, contents = "export {}\n") => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
    return path
  }
  return { root, write }
}

describe("checkTrackedOutputs", () => {
  test("#given outputs tracked and re-admitted by the ignore rules #when checked #then every output passes", () => {
    const { root, write } = repository()
    write(".gitignore", "/extensions/*\n!/extensions/omo.js\n!/extensions/omo-sidecar.js\n")
    const outputs = [write("extensions/omo.js"), write("extensions/omo-sidecar.js")]
    git(root, "add", ".")
    expect(checkTrackedOutputs(root, outputs)).toBeUndefined()
  })

  test("#given a generated output that is not in the index #when checked #then its path is reported untracked", () => {
    const { root, write } = repository()
    const main = write("extensions/omo.js")
    const sidecar = write("extensions/omo-sidecar.js")
    git(root, "add", "extensions/omo.js")
    expect(checkTrackedOutputs(root, [main, sidecar])).toEqual({
      ok: false,
      reason: "untracked-output",
      output: sidecar,
    })
  })

  test("#given a new output without its ignore re-admit line #when checked #then the ignore rule is reported", () => {
    const { root, write } = repository()
    write(".gitignore", "/extensions/*\n!/extensions/omo.js\n")
    const main = write("extensions/omo.js")
    const sidecar = write("extensions/omo-sidecar.js")
    git(root, "add", ".")
    expect(checkTrackedOutputs(root, [main, sidecar])).toEqual({ ok: false, reason: "ignored-output", output: sidecar })
  })

  test("#given an ignored output force-added to the index #when checked #then tracking does not hide the ignore rule", () => {
    const { root, write } = repository()
    write(".gitignore", "/extensions/*\n")
    const sidecar = write("extensions/omo-sidecar.js")
    git(root, "add", "-f", "extensions/omo-sidecar.js")
    expect(checkTrackedOutputs(root, [sidecar])).toEqual({ ok: false, reason: "ignored-output", output: sidecar })
  })

  test("#given paths with spaces and glob characters #when checked #then each path is matched literally", () => {
    const { root, write } = repository()
    const tracked = write("extensions/sidecar [1].mjs")
    const untracked = write("extensions/sidecar [2].mjs")
    git(root, "--literal-pathspecs", "add", "--", "extensions/sidecar [1].mjs")
    expect(checkTrackedOutputs(root, [tracked])).toBeUndefined()
    expect(checkTrackedOutputs(root, [tracked, untracked])).toEqual({
      ok: false,
      reason: "untracked-output",
      output: untracked,
    })
  })

  test("#given a linked worktree whose .git is a file #when checked #then that worktree's index is read", () => {
    const { root, write } = repository()
    write("extensions/omo.js")
    git(root, "add", ".")
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      "fixture",
    )
    const linked = join(root, "linked-worktree")
    git(root, "worktree", "add", "--quiet", "--detach", linked)
    expect(checkTrackedOutputs(linked, [join(linked, "extensions", "omo.js")])).toBeUndefined()
  })

  test("#given no git repository #when checked #then the git failure is thrown, never read as a pass", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-output-no-git-"))
    roots.push(root)
    const output = join(root, "omo.js")
    writeFileSync(output, "export {}\n")
    expect(() => checkTrackedOutputs(root, [output])).toThrow(/Cannot verify generated outputs: git/)
  })

  test("#given an output outside the repository #when checked #then it is refused", () => {
    const { root } = repository()
    expect(() => checkTrackedOutputs(root, [join(root, "..", "outside.mjs")])).toThrow(/outside the repository/)
  })
})
