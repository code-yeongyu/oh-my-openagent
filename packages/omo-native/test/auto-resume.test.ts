import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { sessionDirectory, withAutoResume } from "../bin/lib/auto-resume.js"

const roots: string[] = []
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-auto-resume-"))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function seedSession(agentDir: string, cwd: string, name = "2026-12-14T00-00-00Z_01a.jsonl"): void {
  const dir = sessionDirectory(agentDir, cwd)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), "{}\n")
}

describe("withAutoResume", () => {
  test("#given this project has a session #when the TUI launches #then it continues that session", () => {
    const agentDir = root()
    seedSession(agentDir, "/work/project")
    expect(withAutoResume(["--omo-side-panel", "--tui-mode", "fullscreen"], { agentDir, cwd: "/work/project", env: {} })).toContain("--continue")
  })

  test("#given no session #when the TUI launches #then it starts fresh", () => {
    const agentDir = root()
    expect(withAutoResume(["--omo-side-panel"], { agentDir, cwd: "/work/empty", env: {} })).toEqual(["--omo-side-panel"])
  })

  test("#given an explicit session choice or a non-TUI command #when launched #then nothing is added", () => {
    const agentDir = root()
    seedSession(agentDir, "/work/project")
    expect(withAutoResume(["--session", "abc"], { agentDir, cwd: "/work/project", env: {} })).toEqual(["--session", "abc"])
    expect(withAutoResume(["doctor"], { agentDir, cwd: "/work/project", env: {} })).toEqual(["doctor"])
    expect(withAutoResume(["--version"], { agentDir, cwd: "/work/project", env: {} })).toEqual(["--version"])
  })

  test("#given a prompt after the CLI separator #when the session continues #then the option precedes the separator", () => {
    const agentDir = root()
    seedSession(agentDir, "/work/project")
    const args = withAutoResume(["--omo-side-panel", "--", "Summarize this project"], {
      agentDir,
      cwd: "/work/project",
      env: {},
    })
    expect(args).toEqual(["--omo-side-panel", "--continue", "--", "Summarize this project"])
  })

  test("#given the opt-out flag #when launched #then it starts on the startup screen", () => {
    const agentDir = root()
    seedSession(agentDir, "/work/project")
    const args = withAutoResume(["--omo-side-panel"], { agentDir, cwd: "/work/project", env: { OMO_AUTO_RESUME: "0" } })
    expect(args).toEqual(["--omo-side-panel"])
  })
})
