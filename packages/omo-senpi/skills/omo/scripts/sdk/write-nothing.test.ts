import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { createSkillSourceCopyFilter } from "@oh-my-opencode/shared-skills/skill-source-filter"
import type { OmoSdkPort } from "./ports.ts"

// Package contract (#11373): the skills tree ships inside the signed desktop bundle, so running a bundled
// script must leave that tree byte-identical. This runs every helper from a shipped-style copy.
const skillRoot = join(import.meta.dir, "..", "..")
const workRoot = mkdtempSync(join(tmpdir(), "omo-skill-writes-"))
const shippedRoot = join(workRoot, "omo")

beforeAll(() => {
  cpSync(skillRoot, shippedRoot, { recursive: true, filter: createSkillSourceCopyFilter(skillRoot) })
})

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true })
})

function listTree(root: string): Map<string, string> {
  const entries = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else entries.set(relative(root, path), createHash("sha256").update(readFileSync(path)).digest("hex"))
    }
  }
  walk(root)
  return entries
}

const refusal = { kind: "error", error: { code: "internal_error", message: "fake", next_action: "none" } } as const
const sdk: OmoSdkPort = {
  config: {
    status: async () => refusal,
    explain: async () => refusal,
    modelSwaps: async () => refusal,
    revert: async () => refusal,
    check: async () => ({ kind: "ok", value: { findings: [] } }),
    edit: async () => ({
      kind: "error",
      error: { code: "unchanged", message: "unchanged", next_action: "nothing to do" },
    }),
  },
}

test("#given the shipped copy #when every helper runs from it #then the copy holds no test file and stays byte-identical", async () => {
  // given
  const before = listTree(shippedRoot)
  const omo: typeof import("./index.ts") = await import(join(shippedRoot, "scripts", "sdk", "index.ts"))

  // when
  omo.loadOmoSdk({ createOmoSdk: () => sdk }, {})
  await omo.reviewedEdit(sdk, {
    file: "omo_project",
    edits: [{ path: "categories.quick.model", value: "openai/gpt-5.5" }],
  })

  // then
  expect([...before.keys()].filter((path) => path.endsWith(".test.ts"))).toEqual([])
  expect(before.has(join("scripts", "sdk", "index.ts"))).toBe(true)
  expect(listTree(shippedRoot)).toEqual(before)
})
