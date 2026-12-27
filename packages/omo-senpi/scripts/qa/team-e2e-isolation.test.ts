import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { createSandbox, seedDaemonMockProvider, seedSandbox } from "./drive.mjs"
import { CONFLICT_SCRIPT } from "./isolation-e2e-scenarios.mjs"
import { SCENARIOS } from "./task-tui-scenarios.mjs"
import { crashReplacementScript } from "./team-e2e-scripts.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const teamMockProviderEntry = join(scriptDir, "team-e2e-mock-provider.ts")

const cleanupRoots: string[] = []

afterEach(() => {
  for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupRoots.push(dir)
  return dir
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>

function runEvalCell(code: string) {
  const polls: Array<ReturnType<typeof Promise.withResolvers<string>>> = []
  const pollAt = (index: number) => {
    let entry = polls[index]
    if (entry === undefined) {
      entry = Promise.withResolvers<string>()
      polls[index] = entry
    }
    return entry
  }
  let scheduled = 0
  const pollTimer = (callback: () => void, ms: number) => {
    pollAt(scheduled).resolve("polling")
    scheduled += 1
    return setTimeout(callback, ms)
  }
  const done = new AsyncFunction("setTimeout", code)(pollTimer)
  return { done, polled: (index: number) => pollAt(index).promise }
}

describe("sandbox daemon mock provider isolation", () => {
  it("#given a fresh sandbox #when seedSandbox runs on POSIX #then agentDir is not group- or world-writable", () => {
    if (process.platform === "win32") return
    const sandbox = createSandbox()
    cleanupRoots.push(sandbox.root)

    seedSandbox(sandbox)

    const mode = statSync(sandbox.agentDir).mode & 0o777
    expect(mode & 0o022).toBe(0)
  })

  it("#given the team mock provider copied into a sandbox plugin #when imported outside the repo #then it registers omo-mock without relative repo imports", async () => {
    const sandbox = createSandbox()
    cleanupRoots.push(sandbox.root)
    seedSandbox(sandbox)

    const sandboxPlugin = seedDaemonMockProvider(sandbox, teamMockProviderEntry, "omo-qa-team-e2e-mock-provider.ts")
    const copiedEntry = join(sandboxPlugin, "omo-qa-team-e2e-mock-provider.ts")
    expect(existsSync(copiedEntry)).toBe(true)

    const spec = JSON.parse(readFileSync(join(sandboxPlugin, "daemon-launch-spec.json"), "utf8")) as {
      core: { extensions: string[] }
    }
    expect(spec.core.extensions).toContain("./omo-qa-team-e2e-mock-provider.ts")

    const settings = JSON.parse(readFileSync(join(sandbox.agentDir, "settings.json"), "utf8")) as {
      packages: string[]
    }
    expect(settings.packages).toEqual([sandboxPlugin])

    const registered: string[] = []
    const mod = (await import(pathToFileURL(copiedEntry).href)) as {
      default: (pi: { registerProvider: (id: string, provider: unknown) => void }) => void
    }
    mod.default({
      registerProvider(id: string) {
        registered.push(id)
      },
    })
    expect(registered).toEqual(["omo-mock"])
  })
})

describe("eval-only driver scripts", () => {
  it("#given crashReplacementScript #when waiting for unread removal and processed commit #then both holds are eval cells that settle on the filesystem transitions", async () => {
    const root = makeTempDir("team-crash-replace-")
    const unreadPath = join(root, "msg.json")
    const processedPath = join(root, "processed.json")
    writeFileSync(unreadPath, "{}\n")

    const script = crashReplacementScript(unreadPath, processedPath)
    const toolCalls = script.quick.filter((step: { type: string }) => step.type === "tool_call") as Array<{
      name: string
      arguments: { language?: string; code?: string }
    }>
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls.map((step) => step.name)).toEqual(["eval", "eval"])

    const waitAbsent = runEvalCell(toolCalls[0]?.arguments.code ?? "")
    expect(await Promise.race([waitAbsent.polled(1), waitAbsent.done.then(() => "settled")])).toBe("polling")
    rmSync(unreadPath)
    expect(await waitAbsent.done).toBe("released")

    const waitPresent = runEvalCell(toolCalls[1]?.arguments.code ?? "")
    expect(await Promise.race([waitPresent.polled(1), waitPresent.done.then(() => "settled")])).toBe("polling")
    writeFileSync(processedPath, "{}\n")
    expect(await waitPresent.done).toBe("released")
  })

  it("#given isolation CONFLICT_SCRIPT #when its child step runs #then it uses eval and writes conflicting hello.txt files", async () => {
    const toolCalls = CONFLICT_SCRIPT.childSteps.filter(
      (step: { type: string }) => step.type === "tool_call",
    ) as Array<{
      name: string
      arguments: { language?: string; code?: string }
    }>
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]?.name).toBe("eval")

    const root = makeTempDir("isolation-conflict-cell-")
    const cloneDir = join(root, "clone")
    const parentDir = join(root, "parent")
    mkdirSync(cloneDir, { recursive: true })
    mkdirSync(parentDir, { recursive: true })

    const prevCwd = process.cwd()
    const prevParent = process.env.OMO_QA_PARENT_REPO
    process.chdir(cloneDir)
    process.env.OMO_QA_PARENT_REPO = parentDir
    try {
      const code = toolCalls[0]?.arguments.code ?? ""
      await new AsyncFunction(code)()
    } finally {
      process.chdir(prevCwd)
      if (prevParent === undefined) delete process.env.OMO_QA_PARENT_REPO
      else process.env.OMO_QA_PARENT_REPO = prevParent
    }

    expect(readFileSync(join(cloneDir, "hello.txt"), "utf8")).toBe("child version\n")
    expect(readFileSync(join(parentDir, "hello.txt"), "utf8")).toBe("parent version\n")
  })

  it("#given task-tui active and team-active scenarios #when listing child tool calls #then none calls top-level bash", () => {
    for (const scenario of [SCENARIOS.active, SCENARIOS["team-active"]]) {
      const names = scenario.childSteps
        .filter((step: { type: string }) => step.type === "tool_call")
        .map((step: { name: string }) => step.name)
      expect(names.length).toBeGreaterThan(0)
      expect(names).not.toContain("bash")
      expect(names.every((name: string) => name === "eval")).toBe(true)
    }
  })
})
