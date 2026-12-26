import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "bun:test"

import { parseSeedCheckArgs } from "./check-mcp-seed-catalogs.ts"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import type { Workflow } from "./fixtures/publish-workflow-graph"
import { checkShippedCatalogs, runSeedCatalogCheck } from "./mcp-seed-catalog-check.ts"
import { parseShippedSeedCatalogs, toolListSha256 } from "./mcp-seed-catalog.ts"
import { LIVE_TOOLS, SHIPPED_TOOLS, shippedFor } from "./mcp-seed-catalog-test-fixtures.ts"
import { startMockMcpServer } from "./mcp-seed-catalog-test-support.ts"

function expectSingleWorkflowLines(output: readonly string[]): void {
  for (const line of output) {
    expect(/^::(notice|warning|error)::/.test(line), `unexpected output line: ${line}`).toBe(true)
    expect(line.includes("\n")).toBe(false)
    expect(line.includes("\r")).toBe(false)
  }
}

describe("workflow output escaping", () => {
  it("#given a JSON-RPC error message with %, CR and LF #when checked #then the server text is escaped on one warning line", async () => {
    const server = await startMockMcpServer({
      rawToolListBody: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32000, message: "upstream 100%(busy)\r\n::error::injected" },
      }),
    })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expectSingleWorkflowLines(run.output)
      const text = run.output.join("\n")
      expect(text).toContain("upstream 100%25(busy)%0D%0A::error::injected")
      expect(run.output.some((line) => line.startsWith("::error::injected"))).toBe(false)
    } finally {
      await server.close()
    }
  })

  it("#given a serverVersion with %, CR and LF #when checked #then the version is escaped on the warning line", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS, serverVersion: "1.1.0%\r\n::error::injected" })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expectSingleWorkflowLines(run.output)
      expect(run.output.join("\n")).toContain(
        "::warning::fixture: serverVersion changed: shipped 1.0.0 -> live 1.1.0%25%0D%0A::error::injected",
      )
    } finally {
      await server.close()
    }
  })

  it("#given a live tool name with %, CR and LF #when checked #then the tool name is escaped on the error line", async () => {
    const extra = { name: "extra%\r\n::error::injected", description: "Extra tool", inputSchema: { type: "object" } }
    const server = await startMockMcpServer({ tools: [...LIVE_TOOLS, extra] })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expectSingleWorkflowLines(run.output)
      expect(run.output.join("\n")).toContain(
        '::error::fixture: tool "extra%25%0D%0A::error::injected" is in the live list but missing from the shipped list',
      )
      expect(run.output.some((line) => line.startsWith("::error::injected"))).toBe(false)
    } finally {
      await server.close()
    }
  })
})

describe("shipped seed catalog file parsing", () => {
  const validEntry = () => ({
    fixture: {
      url: "https://example.invalid/mcp",
      serverVersion: "1.0.0",
      fetchedAt: 1_700_000_000_000,
      toolListSha256: toolListSha256(SHIPPED_TOOLS),
      tools: SHIPPED_TOOLS,
    },
  })

  it("#given a valid shipped file #when parsed #then the catalogs come back keyed by server", () => {
    const parsed = parseShippedSeedCatalogs(JSON.stringify(validEntry()), "test")
    expect(parsed.fixture?.tools.map((tool) => tool.name)).toEqual(["lookup", "search"])
  })

  it("#given a tool with an unknown field #when parsed #then it is refused", () => {
    const entry = validEntry()
    const bad = {
      ...entry,
      fixture: { ...entry.fixture, tools: [{ ...SHIPPED_TOOLS[0], title: "Lookup" }] },
    }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow('has unknown field "title"')
  })

  it("#given a stale toolListSha256 #when parsed #then it is refused", () => {
    const entry = validEntry()
    const bad = { ...entry, fixture: { ...entry.fixture, toolListSha256: "0".repeat(64) } }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow("toolListSha256")
  })

  it("#given duplicate tool names #when parsed #then it is refused", () => {
    const entry = validEntry()
    const duplicate = SHIPPED_TOOLS[0]
    if (duplicate === undefined) throw new Error("fixture missing")
    const bad = { ...entry, fixture: { ...entry.fixture, tools: [duplicate, duplicate] } }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow("duplicate tool name")
  })
})

describe("release source without shipped seed catalogs", () => {
  const withRepository = async (check: (repoRoot: string) => Promise<void>): Promise<void> => {
    const repoRoot = mkdtempSync(join(tmpdir(), "seed-catalog-source-"))
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { stdio: "ignore" })
      git("init", "-q")
      writeFileSync(join(repoRoot, "README.md"), "before the seed catalogs\n")
      git("add", "README.md")
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        "before",
      )
      await check(repoRoot)
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  }

  it("#given a source from before the seed catalogs #when checked #then it passes and says there is nothing to compare", async () => {
    await withRepository(async (repoRoot) => {
      const run = await runSeedCatalogCheck({ sourceRef: "HEAD", repoRoot })
      expect(run.exitCode).toBe(0)
      expect(run.results).toEqual([])
      expect(run.output).toHaveLength(1)
    })
  })

  it("#given a source commit that is not there #when checked #then it fails instead of passing unchecked", async () => {
    await withRepository(async (repoRoot) => {
      await expect(runSeedCatalogCheck({ sourceRef: "0".repeat(40), repoRoot })).rejects.toThrow("fetch that commit")
    })
  })
})

describe("check-mcp-seed-catalogs CLI arguments", () => {
  it("#given --source and --timeout-ms #when parsed #then both values are returned", () => {
    expect(parseSeedCheckArgs(["--source", "origin/dev", "--timeout-ms", "2500"])).toEqual({
      sourceRef: "origin/dev",
      timeoutMs: 2500,
    })
  })

  it("#given --warn-only #when parsed #then a difference only warns", () => {
    expect(parseSeedCheckArgs(["--source", "origin/dev", "--warn-only"])).toEqual({
      sourceRef: "origin/dev",
      warnOnly: true,
    })
  })

  it("#given an unknown argument #when parsed #then it throws", () => {
    expect(() => parseSeedCheckArgs(["--bogus"])).toThrow("unknown argument")
  })

  it("#given --source without a value #when parsed #then it throws", () => {
    expect(() => parseSeedCheckArgs(["--source"])).toThrow("--source needs a git ref")
  })
})

// Runs the shipped step with bun replaced by a function that prints its arguments.
describe.skipIf(POSIX_WORKFLOW_ONLY)("the check in publish.yml", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"),
  ) as Workflow
  const step = workflow.jobs["release-metadata"]?.steps?.find((candidate) =>
    candidate.run?.includes("script/check-mcp-seed-catalogs.ts"),
  )

  it.each([
    { label: "an ordinary release", inputs: {}, warnOnly: false },
    { label: "the tagged child", inputs: { prepared_release_sha: "a".repeat(40) }, warnOnly: true },
    { label: "an emergency release", inputs: { emergency_prs: "15700" }, warnOnly: true },
    { label: "a LazyCodex-only release", inputs: { lazycodex_only: "true" }, warnOnly: true },
  ])("#given $label #when the step runs #then a changed list only warns: $warnOnly", ({ inputs, warnOnly }) => {
    const given: Record<string, string | undefined> = { lazycodex_only: "false", ...inputs }
    const env = Object.fromEntries(
      Object.entries(step?.env ?? {}).map(([name, value]) => {
        const input = /^\$\{\{ inputs\.(\w+) \}\}$/.exec(String(value))?.[1]
        return [name, input === undefined ? "source-ref" : (given[input] ?? "")]
      }),
    )
    const temp = mkdtempSync(join(tmpdir(), "seed-check-step-"))
    try {
      const run = spawnSync("bash", ["-eo", "pipefail", "-c", `bun() { echo "$*"; }\n${step?.run}`], {
        encoding: "utf8",
        env: hermeticBashEnv(temp, env),
      })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout.trim()).toBe(
        `script/check-mcp-seed-catalogs.ts --source source-ref${warnOnly ? " --warn-only" : ""}`,
      )
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})
