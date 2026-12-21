import { afterEach, describe, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
const require = createRequire(import.meta.url)
const senpiPackagePath = require.resolve("@code-yeongyu/senpi/package.json")
const senpiCodemodePath = require.resolve("@code-yeongyu/senpi-codemode", {
  paths: [dirname(senpiPackagePath)],
})
const senpiCodemode = (await import(senpiCodemodePath)).default
import {
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionAPI,
} from "@code-yeongyu/senpi"
import { registerComputerEvalBinding, type ComputerEvalBindingHost } from "./eval-binding"
import type { ComputerEvalBindingScope } from "./eval-binding"

type Admission = (name: string, input: unknown, scope: ComputerEvalBindingScope) => Promise<{ release(): void }>
type EvalResult = {
  readonly content?: readonly { readonly text?: string }[]
  readonly details?: { readonly isError?: boolean; readonly value?: unknown }
}
type Runtime = Awaited<ReturnType<typeof createAgentSessionRuntime>>

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function firstCell(runtime: Runtime, language: "js" | "py"): Promise<EvalResult> {
  const code =
    language === "js" ? 'print(await computer({ action: "first-js" }))' : 'print(computer({"action": "first-py"}))'
  return runtime.session.executeTool("eval", {
    language,
    code,
    summary: "computer binding smoke",
  }) as Promise<EvalResult>
}

async function createRuntime(admit: Admission | undefined): Promise<{
  readonly runtime: Runtime
  readonly agentDir: string
  readonly getRuntimeLoads: () => number
  readonly getReleases: () => number
}> {
  let sessionId = ""
  let runtimeLoads = 0
  const releases = 0
  const factory = (api: ExtensionAPI): void => {
    const host = api as unknown as ComputerEvalBindingHost
    const hostContext = {
      cwd: process.cwd(),
      model: undefined,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionDir: () => process.cwd(),
      },
    }
    senpiCodemode(host as never, { complete: async () => ({ stopReason: "stop", content: [] }) } as never)
    registerComputerEvalBinding(
      host,
      {
        load: async () => {
          runtimeLoads += 1
          return {
            computerTool: {
              execute: async (_name: string, input: Readonly<Record<string, unknown>>) => ({
                details: { value: `accepted:${String(input.action)}` },
              }),
            },
          } as never
        },
      },
      () => hostContext,
      () => true,
      admit,
    )
  }
  const cwd = process.cwd()
  const agentDir = mkdtempSync(join(tmpdir(), "omo-o1-safe-agent-"))
  tempDirs.push(agentDir)
  const runtime = await createAgentSessionRuntime(
    async ({ cwd: sessionCwd, agentDir: sessionAgentDir, sessionManager }) => {
      const services = await createAgentSessionServices({
        cwd: sessionCwd,
        agentDir: sessionAgentDir,
        settingsManager: SettingsManager.inMemory({}),
        resourceLoaderOptions: {
          extensionFactories: [factory],
          noSkills: true,
          noThemes: true,
          noContextFiles: true,
          noPromptTemplates: true,
        },
      })
      return {
        ...(await createAgentSessionFromServices({ services, sessionManager })),
        services,
        diagnostics: [],
      }
    },
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  )
  sessionId = runtime.session.sessionId
  await runtime.session.bindExtensions({})
  return {
    runtime,
    agentDir,
    getRuntimeLoads: () => runtimeLoads,
    getReleases: () => releases,
  }
}

describe("computer binding with the installed Senpi package", () => {
  test.each([
    ["js", "py"],
    ["py", "js"],
  ] as const)("runs approved first cells in %s then %s order", async (first, second) => {
    let approvedReleases = 0
    const runtime = await createRuntime(async (_name, _input, _scope) => ({
      release() {
        approvedReleases += 1
      },
    }))
    try {
      expect(runtime.runtime.session.getAllTools().some((tool) => tool.name === "computer")).toBe(false)
      await expect(runtime.runtime.session.executeTool("computer", {})).rejects.toThrow()
      await expect(runtime.runtime.session.executeTool("computer_actions", {})).rejects.toThrow()
      await expect(runtime.runtime.session.executeTool("tool.computer", {})).rejects.toThrow()
      for (const language of [first, second]) {
        const result = await firstCell(runtime.runtime, language)
        expect(result.details?.isError).not.toBe(true)
        expect(result.content?.[0]?.text).toMatch(/accepted:first-(js|py)/)
      }
      expect(runtime.getRuntimeLoads()).toBe(2)
      expect(approvedReleases).toBe(2)
    } finally {
      await runtime.runtime.dispose()
    }
  })

  test("returns explicit denial and does not load the runtime", async () => {
    const runtime = await createRuntime(async () => {
      throw new Error("consent required")
    })
    try {
      const result = await firstCell(runtime.runtime, "js")
      expect(result.details?.isError).toBe(true)
      expect(result.content?.[0]?.text).toMatch(/consent required/i)
      expect(runtime.getRuntimeLoads()).toBe(0)
    } finally {
      await runtime.runtime.dispose()
    }
  })

  test("fails closed when admission is unavailable", async () => {
    const runtime = await createRuntime(undefined)
    try {
      const result = await firstCell(runtime.runtime, "py")
      expect(result.details?.isError).toBe(true)
      expect(result.content?.[0]?.text).toMatch(/admission is unavailable/i)
      expect(runtime.getRuntimeLoads()).toBe(0)
    } finally {
      await runtime.runtime.dispose()
    }
  })

  test("aborts a pending admission and releases a late grant", async () => {
    let resolveAdmission!: (grant: { release(): void }) => void
    let admissionEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      admissionEntered = resolve
    })
    let lateReleases = 0
    const runtime = await createRuntime(async (_name, _input, scope) => {
      void scope
      admissionEntered()
      return new Promise((resolve) => {
        resolveAdmission = resolve
      })
    })
    try {
      const call = firstCell(runtime.runtime, "js")
      await entered
      await runtime.runtime.dispose()
      let lateRelease!: () => void
      const released = new Promise<void>((resolve) => {
        lateRelease = resolve
      })
      resolveAdmission({
        release: () => {
          lateReleases += 1
          lateRelease()
        },
      })
      const result = await call
      expect(result.details?.isError).toBe(true)
      await released
      expect(lateReleases).toBe(1)
      expect(runtime.getRuntimeLoads()).toBe(0)
    } finally {
      await runtime.runtime.dispose()
    }
  })
})
