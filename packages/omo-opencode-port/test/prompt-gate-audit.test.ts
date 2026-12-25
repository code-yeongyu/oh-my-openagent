// given / when / then
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const SRC = join(import.meta.dir, "..", "src")
const GATE = join(SRC, "kernel", "prompt-gate.ts")
const RAW_PROMPT = /session\.(prompt|promptAsync)\s*\(/

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith(".ts")) out.push(p)
  }
  return out
}

describe("prompt gate audit (ARCH §8.1)", () => {
  test("#given all src files #when scanning for raw session.prompt #then only the gate calls it", () => {
    const offenders = walk(SRC)
      .filter((p) => p !== GATE && !p.includes("/testing/"))
      .filter((p) => RAW_PROMPT.test(readFileSync(p, "utf8")))
      .map((p) => p.replace(SRC, "src"))
    expect(offenders).toEqual([])
  })

  test("#given gate file #when scanning #then it is the single dispatch site", () => {
    expect(RAW_PROMPT.test(readFileSync(GATE, "utf8"))).toBe(true)
  })

  // Excluded-surface verification lives in census.test.ts (registration claims),
  // not source grep: lifecycle.ts legitimately names them in its exclusion regex.
})
