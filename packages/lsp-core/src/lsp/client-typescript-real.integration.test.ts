import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { expect, test } from "bun:test"

import { LspClient } from "./client.js"
import type { Diagnostic } from "./types.js"

const require = createRequire(import.meta.url)

test("real TypeScript diagnostics stay fresh across warm clean edits and new errors", async () => {
  const server = require.resolve("typescript-language-server/package.json")
  const cli = join(dirname(server), "lib", "cli.mjs")
  const tsserver = require.resolve("typescript-lsp-test-compiler/lib/tsserver.js")
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-ts-lsp ")))
  const file = join(root, "probe.ts")
  const client = new LspClient(root, {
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

  const observations: Array<{ step: string; ms: number; codes: Diagnostic["code"][]; error: string | null }> = []
  try {
    await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}')
    await client.start()
    await client.initialize()

    async function diagnostics(step: string, source: string) {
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

    // Start with a real error, then wait for the clean publish before exercising publish suppression.
    const cleanExpression = (value: number): string => `const a = 1\nexport const b = a + ${value}\n`
    const warmSource = 'const a: number = "wrong"\n'
    let warm = await diagnostics("warm", warmSource)
    if (warm.transientError?.kind === "freshness_timeout") warm = await diagnostics("warm-retry", warmSource)
    expect(warm.items.map((item) => item.code)).toContain(2322)
    expect(await diagnostics("clear-warmup", cleanExpression(1))).toEqual({ items: [] })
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
  } finally {
    console.log(`LSP_TYPESCRIPT_REAL ${JSON.stringify({ platform: process.platform, observations })}`)
    try {
      await client.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}, 30_000)
