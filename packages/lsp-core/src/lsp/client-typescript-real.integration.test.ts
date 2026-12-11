import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { LspClient } from "./client.js"
import type { Diagnostic } from "./types.js"

const require = createRequire(import.meta.url)

describe("real TypeScript diagnostics", () => {
  let root: string | undefined
  let client: LspClient | undefined

  const observations: Array<{ step: string; ms: number; codes: Diagnostic["code"][]; error: string | null }> = []
  const cleanExpression = (value: number): string => `const a = 1\nexport const b = a + ${value}\n`
  async function diagnostics(step: string, source: string) {
    if (!root || !client) throw new Error("TypeScript test fixture has not started")
    const file = join(root, "probe.ts")
    await writeFile(file, source)
    const start = performance.now()
    const result = await client.diagnostics(file)
    observations.push({
      step,
      ms: Math.round(performance.now() - start),
      codes: result.items.map((item) => item.code),
      error: result.transientError?.kind ?? null,
    })
    return result
  }

  beforeAll(async () => {
    const server = require.resolve("typescript-language-server/package.json")
    const cli = join(dirname(server), "lib", "cli.mjs")
    const tsserver = require.resolve("typescript-lsp-test-compiler/lib/tsserver.js")
    root = await realpath(await mkdtemp(join(tmpdir(), "omo-ts-lsp ")))
    client = new LspClient(root, {
      id: "typescript",
      command: ["node", cli, "--stdio"],
      extensions: [".ts"],
      priority: 0,
      env: { TMPDIR: root, TEMP: root, TMP: root },
      initialization: {
        disableAutomaticTypingAcquisition: true,
        tsserver: { path: tsserver, useSyntaxServer: "never" },
      },
    })
    await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}')
    await client.start()
    await client.initialize()

    // Start with a real error, then wait for the clean publish before exercising publish suppression.
    const warm = await diagnostics("warm", 'const a: number = "wrong"\n')
    expect(warm.items.map((item) => item.code)).toContain(2322)
    expect(await diagnostics("clear-warmup", cleanExpression(1))).toEqual({ items: [] })
  })

  afterAll(async () => {
    console.log(`LSP_TYPESCRIPT_REAL ${JSON.stringify({ platform: process.platform, observations })}`)
    try {
      await client?.stop()
    } finally {
      if (root) await rm(root, { recursive: true, force: true })
    }
  })

  test("stay fresh across warm clean edits and new errors", async () => {
    for (const value of [2, 3]) {
      expect(await diagnostics(`unchanged-clean-${value - 1}`, cleanExpression(value))).toEqual({ items: [] })
      expect(observations.at(-1)?.ms).toBeLessThan(3_000)
    }
    expect(
      (await diagnostics("new-expression-error", "const a: number = ;\n")).items.map((item) => item.code),
    ).toContain(1109)
    expect((await diagnostics("new-declaration-error", "const = 1;\n")).items.map((item) => item.code)).toContain(1134)
    expect(
      (await diagnostics("new-semantic-error", 'const a: number = "wrong"\n')).items.map((item) => item.code),
    ).toContain(2322)
    expect(await diagnostics("clear-error", cleanExpression(1))).toEqual({ items: [] })
  })
})
