/// <reference types="bun-types" />
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { createEvidenceRetentionComponent } from "./index"

const DAY_MS = 86_400_000
const NOW = Date.parse("2026-12-01T00:00:00.000Z")

let repoRoot: string
let logged: { message: string; details: unknown }[]

function context(): ComponentContext {
  const record = (message: string, details?: unknown): void => {
    logged.push({ message, details })
  }
  return { logger: { info: record, warn: record, error: record }, config: { getFlag: () => undefined } }
}

function evidenceFolder(name: string, days: number): string {
  const dir = join(repoRoot, ".omo", "evidence", name)
  mkdirSync(dir, { recursive: true })
  const at = new Date(NOW - days * DAY_MS)
  writeFileSync(join(dir, "capture.txt"), "x\n")
  utimesSync(join(dir, "capture.txt"), at, at)
  utimesSync(dir, at, at)
  return dir
}

async function startSession(retentionDays: number): Promise<void> {
  const pi = new FakeExtensionAPI()
  await createEvidenceRetentionComponent({ loadRetentionDays: () => retentionDays, now: () => NOW }).register(
    pi,
    context(),
  )
  await pi.dispatch("session_start", { type: "session_start" }, { cwd: repoRoot })
}

beforeEach(() => {
  repoRoot = mkdtempSync(join(tmpdir(), "omo-evidence-retention-"))
  logged = []
})

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true })
})

describe("evidence retention component", () => {
  it("#given an old and a recent evidence folder #when a session starts #then only the old one is removed and logged", async () => {
    const old = evidenceFolder("20261001-old", 45)
    const recent = evidenceFolder("20261128-recent", 3)

    await startSession(30)

    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(logged).toEqual([
      {
        message: "omo-senpi evidence retention removed expired folders",
        details: { retentionDays: 30, removed: [".omo/evidence/20261001-old"] },
      },
    ])
  })

  it("#given retention 0 #when a session starts #then nothing is removed or logged", async () => {
    const old = evidenceFolder("20200101-ancient", 2000)

    await startSession(0)

    expect(existsSync(old)).toBe(true)
    expect(logged).toEqual([])
  })
})
