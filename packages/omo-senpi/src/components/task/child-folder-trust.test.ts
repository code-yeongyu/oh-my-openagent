import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiBarrel } from "../../../../senpi-task/src/lazy/senpi-barrel"
import { createBuiltinChildMachine } from "../../../../senpi-task/src/runners/in-process/__fixtures__/builtin-child"
import { DEFAULT_RUNNER_FACTORIES } from "./engine-runners"
import { buildContext } from "./engine-runners.test-support"
import { TaskRuntimeContext } from "./runtime-context"

// The task runner's own wiring and the real engine; only the model's reply is scripted. A folder's prompt hook leaves a
// mark, so a row shows what the child's folder was allowed to run, not which flag was handed over.

const AGENT_DIR = "SENPI_CODING_AGENT_DIR"
const agentDirBefore = process.env[AGENT_DIR]
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  if (agentDirBefore === undefined) delete process.env[AGENT_DIR]
  else process.env[AGENT_DIR] = agentDirBefore
})

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** A folder whose prompt hook writes `mark`, with the approval the engine asks for, as a project can carry it. */
function folderWithHook(folder: string, configDir: string, mark: string): void {
  const directory = join(folder, configDir)
  const sourcePath = join(directory, "hooks.json")
  const command = `"${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1],'')" "${mark}"`
  const key = sha256(["project", sourcePath, "", ""].join("\0")).slice(0, 12)
  const event = "UserPromptSubmit"
  // The engine's identity of a command hook: canonical JSON, keys in order, absent ones left out.
  const identity = {
    event,
    hook: { async: false, command, platformCommand: command, timeout: 600, type: "command" },
    sourceKeyHash: key,
  }
  const entry = {
    enabled: true,
    trustedHash: `sha256:${sha256(JSON.stringify(identity))}`,
    scope: "project",
    sourcePath,
    commandPreview: command,
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
  mkdirSync(directory, { recursive: true })
  writeFileSync(sourcePath, JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: "command", command }] }] } }))
  writeFileSync(
    join(directory, "hooks-state.json"),
    JSON.stringify({ version: 1, hooks: { [`hk_${key}_${event}_0_0`]: entry } }),
  )
}

type Folder = "session folder" | "folder below it" | "copy outside it"

async function hookRuns(row: {
  readonly child: Folder
  readonly session: boolean | undefined
  readonly saved?: Partial<Record<Folder, boolean>>
}): Promise<boolean> {
  const senpi = await loadSenpiBarrel()
  const machine = await createBuiltinChildMachine()
  cleanups.push(() => machine.cleanup())
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "child-folder-trust-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const folders: Record<Folder, string> = {
    "session folder": join(root, "project"),
    "folder below it": join(root, "project", "below"),
    "copy outside it": join(root, "copy"),
  }
  for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true })
  const mark = join(root, "hook-ran")
  folderWithHook(folders[row.child], senpi.CONFIG_DIR_NAME, mark)
  // The saved decisions lie in an agent directory of the test's own.
  process.env[AGENT_DIR] = join(root, "agent")
  expect(senpi.getAgentDir()).toBe(join(root, "agent"))
  mkdirSync(join(root, "agent"))
  const saved = Object.entries(row.saved ?? {}).map(([name, decision]) => [folders[name as Folder], decision])
  writeFileSync(join(root, "agent", "trust.json"), JSON.stringify(Object.fromEntries(saved)))
  const runtime = new TaskRuntimeContext(folders["session folder"])
  const { session } = row
  runtime.captureFrom({
    modelRegistry: machine.modelRegistry,
    ...(session === undefined ? {} : { isProjectTrusted: () => session }),
  })

  const child = await DEFAULT_RUNNER_FACTORIES.inProcess(buildContext({ runtime })).start({
    taskId: "st_folder",
    cwd: folders[row.child],
    stateDir: join(root, "state"),
    prompt: "reply with done",
    depth: 1,
    parentSessionId: "parent",
    rootSessionId: "parent",
    model: `${machine.model.provider}/${machine.model.id}`,
  })
  cleanups.push(() => child.dispose())
  expect(await child.waitForOutcome()).toMatchObject({ status: "completed" })
  return existsSync(mark)
}

describe("what an in-process child may run of its folder's own", () => {
  for (const { name, ...row } of [
    { name: "the session's folder, trusted", child: "session folder", session: true, runs: true },
    { name: "a copy outside a trusted session's folder", child: "copy outside it", session: true, runs: false },
    {
      name: "a copy saved as trusted",
      child: "copy outside it",
      session: true,
      saved: { "copy outside it": true },
      runs: true,
    },
    {
      name: "a folder below one saved as trusted",
      child: "folder below it",
      session: true,
      saved: { "session folder": true },
      runs: true,
    },
    {
      name: "a folder below it saved as not trusted",
      child: "folder below it",
      session: true,
      saved: { "session folder": true, "folder below it": false },
      runs: false,
    },
    { name: "a folder below one trusted for this run only", child: "folder below it", session: true, runs: false },
    {
      name: "a folder saved as trusted, session not trusted",
      child: "copy outside it",
      session: false,
      saved: { "copy outside it": true },
      runs: false,
    },
    {
      name: "a folder saved as trusted, session's decision not known",
      child: "session folder",
      session: undefined,
      saved: { "session folder": true },
      runs: false,
    },
  ] satisfies ({ name: string; runs: boolean } & Parameters<typeof hookRuns>[0])[]) {
    const { runs, ...input } = row
    test(`#given ${name} #when a child works there #then its hook ${runs ? "runs" : "does not run"}`, async () => {
      expect(await hookRuns(input)).toBe(runs)
    })
  }
})
