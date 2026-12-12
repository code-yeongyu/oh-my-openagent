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
let homeDir: string
let savedHome: string | undefined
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

async function startSession(retentionDays?: number, cwd: string = repoRoot): Promise<void> {
  const pi = new FakeExtensionAPI()
  const loadRetentionDays = retentionDays === undefined ? {} : { loadRetentionDays: () => retentionDays }
  await createEvidenceRetentionComponent({ ...loadRetentionDays, now: () => NOW }).register(pi, context())
  await pi.dispatch("session_start", { type: "session_start" }, { cwd })
}

beforeEach(() => {
  repoRoot = mkdtempSync(join(tmpdir(), "omo-evidence-retention-"))
  homeDir = mkdtempSync(join(tmpdir(), "omo-evidence-retention-home-"))
  savedHome = process.env["HOME"]
  process.env["HOME"] = homeDir
  logged = []
})

afterEach(() => {
  if (savedHome === undefined) delete process.env["HOME"]
  else process.env["HOME"] = savedHome
  rmSync(repoRoot, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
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

  it.each([
    ["a project config that cannot be parsed", () => writeProjectConfig(`{"evidence":{"retention_days":0},"task":`)],
    ["an invalid retention value", () => writeProjectConfig(JSON.stringify({ evidence: { retention_days: -1 } }))],
    ["a user config that cannot be read", () => mkdirSync(join(homeDir, ".omo", "omo.jsonc"), { recursive: true })],
  ])("#given %s #when a session starts #then nothing is removed and the skip is reported", async (_case, arrange) => {
    arrange()
    const old = evidenceFolder("20250101-expired", 400)

    await startSession()

    expect(existsSync(old)).toBe(true)
    expect(logged.map((entry) => entry.message)).toEqual([
      "omo-senpi evidence retention skipped: configuration unreadable",
    ])
  })

  it("#given a session started in the home directory #when it starts #then the home .omo/evidence is left untouched", async () => {
    const homeEvidence = join(homeDir, ".omo", "evidence", "20250101-expired")
    mkdirSync(homeEvidence, { recursive: true })
    const at = new Date(NOW - 400 * DAY_MS)
    utimesSync(homeEvidence, at, at)

    await startSession(30, homeDir)

    expect(existsSync(homeEvidence)).toBe(true)
    expect(logged).toEqual([])
  })
})

function writeProjectConfig(text: string): void {
  mkdirSync(join(repoRoot, ".omo"), { recursive: true })
  writeFileSync(join(repoRoot, ".omo", "omo.jsonc"), text)
}
