import { expect, test } from "bun:test"
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { supervisorDeadline } from "./supervisor-deadline"

const attempt = { attempt: 1, hardDeadlineAt: 2_000 }

test("the two enforcers share one deadline only for the admitted attempt", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-run-deadline-"))
  try {
    const supervisor = supervisorDeadline(dir, attempt)
    const bootstrap = supervisorDeadline(dir, attempt)
    expect(bootstrap.fired()).toBe(false)
    supervisor.record()
    expect(bootstrap.fired()).toBe(true)
    bootstrap.record()
    expect(supervisorDeadline(dir, attempt).fired()).toBe(true)
    expect(supervisorDeadline(dir, { ...attempt, attempt: 2 }).fired()).toBe(false)
    expect(supervisorDeadline(dir, { ...attempt, hardDeadlineAt: 2_001 }).fired()).toBe(false)
    const names = readdirSync(dir)
    expect(names).toHaveLength(1)
    const marker = statSync(join(dir, names[0] ?? ""))
    expect(marker.size).toBe(0)
    if (process.platform !== "win32") expect(marker.mode & 0o077).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an inaccessible deadline record is not evidence of an in-time exit", () => {
  const deadline = supervisorDeadline("invalid\0directory", attempt)
  expect(() => deadline.record()).toThrow()
  expect(() => deadline.fired()).toThrow()
})
