// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createIsolationFeature, type IsolatedSpawnResult } from "../src/features/fallback-isolation.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

interface ToolDef {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown>
}
const toolCtx = { sessionID: "ses-test" }

let projectDir = ""
const workspaces = new Set<string>()

function makeCtx(): FeatureContext<Record<string, unknown>> {
  return {
    log: () => {},
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: join(projectDir, ".agent"), dataDir: join(projectDir, ".data"), projectDir },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function toolOf(reg: Registration, name: string): ToolDef {
  const raw: unknown = reg.tools?.[name]
  if (raw === null || typeof raw !== "object" || !("execute" in raw)) throw new Error(`missing tool ${name}`)
  return raw as ToolDef
}

async function spawn(args: Record<string, unknown>): Promise<IsolatedSpawnResult> {
  const reg = await createIsolationFeature().init(makeCtx())
  const result = (await toolOf(reg, "isolated_spawn").execute(args, toolCtx)) as IsolatedSpawnResult
  if (result.workspace.length > 0) workspaces.add(result.workspace)
  return result
}

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-isolation-test-"))
  projectDir = join(root, "project")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(projectDir, { recursive: true })
})

afterEach(async () => {
  for (const workspace of workspaces) {
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
  }
  workspaces.clear()
  if (projectDir.length > 0) await rm(dirname(projectDir), { recursive: true, force: true }).catch(() => {})
})

describe("#given isolated_spawn with a real contained workspace", () => {
  test("#when command touches a marker #then marker exists only in the workspace, not the project", async () => {
    // given / when
    const result = await spawn({ command: "pwd && touch marker.txt" })
    // then
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.isolationLevel).toBe("workspace+env")
    expect(result.stdout.trim()).toBe(result.workspace)
    expect(existsSync(join(result.workspace, "marker.txt"))).toBe(true)
    expect(existsSync(join(projectDir, "marker.txt"))).toBe(false)
  }, 30_000)

  test("#when parent env holds a secret #then the child env does not contain it", async () => {
    // given
    process.env["SECRET_X"] = "s3cr3t-value"
    try {
      // when
      const result = await spawn({ command: "env | grep SECRET_X || echo absent" })
      // then
      expect(result.ok).toBe(true)
      expect(result.stdout).toContain("absent")
      expect(result.stdout).not.toContain("s3cr3t-value")
      expect(result.stdout).not.toContain("SECRET_X")
    } finally {
      delete process.env["SECRET_X"]
    }
  }, 30_000)

  test("#when command sleeps past timeoutMs #then timedOut is true and ok is false", async () => {
    // given / when
    const result = await spawn({ command: "sleep 5", timeoutMs: 500 })
    // then
    expect(result.timedOut).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBeNull()
    expect(result.isolationLevel).toBe("workspace+env")
  }, 30_000)

  test("#when cwd escapes the workspace with ../ #then spawn is refused before running", async () => {
    // given / when
    const result = await spawn({ command: "touch marker.txt", cwd: "../escape-target" })
    // then
    expect(result.ok).toBe(false)
    expect(result.error).toBe("cwd_escape_refused")
    expect(result.workspace).toBe("")
    expect(existsSync(join(projectDir, "marker.txt"))).toBe(false)
    expect(existsSync(join(dirname(projectDir), "marker.txt"))).toBe(false)
  }, 30_000)

  test("#when cwd is a relative subdir inside the workspace #then the command runs there", async () => {
    // given / when
    const result = await spawn({ command: "pwd && touch marker.txt", cwd: "sub/dir" })
    // then
    expect(result.ok).toBe(true)
    expect(result.stdout.trim()).toBe(join(result.workspace, "sub", "dir"))
    expect(existsSync(join(result.workspace, "sub", "dir", "marker.txt"))).toBe(true)
    expect(existsSync(join(projectDir, "sub", "dir", "marker.txt"))).toBe(false)
  }, 30_000)

  test("#when legacy prompt arg is used #then it runs as the command", async () => {
    // given / when
    const result = await spawn({ prompt: "pwd" })
    // then
    expect(result.ok).toBe(true)
    expect(result.stdout.trim()).toBe(result.workspace)
  }, 30_000)

  test("#when no command is given #then it refuses honestly without a workspace", async () => {
    // given / when
    const result = await spawn({})
    // then
    expect(result.ok).toBe(false)
    expect(result.error).toBe("missing_command")
    expect(result.workspace).toBe("")
    expect(result.isolationLevel).toBe("workspace+env")
  }, 30_000)

  test("#when output exceeds the cap #then stdout is capped at 64KB", async () => {
    // given / when
    const result = await spawn({ command: "head -c 70000 /dev/zero | tr '\\0' 'x'" })
    // then
    expect(result.stdout.length).toBeLessThanOrEqual(64 * 1024)
    expect(result.stdout.length).toBeGreaterThan(0)
  }, 30_000)
})
