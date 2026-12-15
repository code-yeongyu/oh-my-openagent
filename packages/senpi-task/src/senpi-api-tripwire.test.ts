import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, test } from "bun:test"

import {
  SessionManager,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  defineTool,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type ResourceLoader,
  type RpcCommand,
  type RpcResponse,
  type ToolDefinition,
} from "@code-yeongyu/senpi"

import * as senpiTask from "./index"
import { createMinimalSenpiResourceLoader } from "./index"
import type { AgentResolutionResult, ResolveAgentOptions } from "./index"
import { useOwnedAgentDir } from "./store/__fixtures__/owned-agent-dir"

useOwnedAgentDir()

function acceptRpcTypes(command: RpcCommand, response: RpcResponse, event: AgentSessionEvent): readonly string[] {
  return [typeof command, typeof response, event.type]
}

describe("pinned Senpi API surface", () => {
  test("#given the senpi-task root import #when curated agent exports are used #then values and result types resolve", () => {
    // given
    const options: ResolveAgentOptions = { modelOverride: "openai/explicit" }

    // when
    const result: AgentResolutionResult = senpiTask.resolveAgent(
      "explore",
      senpiTask.BUILTIN_AGENTS,
      undefined,
      options,
    )

    // then
    expect(senpiTask.BUILTIN_AGENT_DEFAULTS).toHaveLength(7)
    expect(result.kind).toBe("resolved")
  })

  test("#given senpi root exports #when type checked #then task adapter can pass session construction seams", () => {
    // given
    const customTools: ToolDefinition[] = []
    const sessionManager = SessionManager.inMemory()
    const resourceLoader = createMinimalSenpiResourceLoader({ runtime: createExtensionRuntime() })
    const model: CreateAgentSessionOptions["model"] = undefined

    // when
    const options = {
      customTools,
      sessionManager,
      tools: ["read", "bash"],
      model,
      resourceLoader,
    } satisfies CreateAgentSessionOptions

    // then
    expect(typeof createAgentSession).toBe("function")
    expect(options.sessionManager).toBe(sessionManager)
    expect(options.resourceLoader).toBe(resourceLoader)
    expect(options.customTools).toEqual([])
    expect(options.tools).toEqual(["read", "bash"])
  })

  test("#given the pinned senpi barrel #when defineTool is applied #then it is the identity helper", () => {
    // given / when / then - the task tool factories return their definitions unwrapped on the
    // strength of defineTool being identity; pin that so a senpi bump that changes this trips the
    // tripwire instead of silently changing tool construction.
    const sample: ToolDefinition = {
      name: "sample",
      label: "Sample",
      description: "sample",
      parameters: undefined as never,
      execute: () => Promise.resolve(undefined as never),
    }
    expect(defineTool(sample)).toBe(sample)
  })

  test("#given agent dir marker extension #when session boots with minimal loader #then marker factory is not invoked", async () => {
    // given
    const rootDir = mkdtempSync(join(tmpdir(), "senpi-task-marker-"))
    const agentDir = join(rootDir, "agent")
    const cwd = join(rootDir, "project")
    const markerPath = join(agentDir, "extensions", "marker.js")
    const markerInvokedPath = join(rootDir, "marker-invoked")
    mkdirSync(cwd, { recursive: true })
    mkdirSync(dirname(markerPath), { recursive: true })
    writeFileSync(
      markerPath,
      `import { writeFileSync } from "node:fs"\nexport default function () { writeFileSync(${JSON.stringify(markerInvokedPath)}, "invoked", "utf8") }\n`,
      "utf8",
    )
    const defaultLoader = new DefaultResourceLoader({ cwd, agentDir })
    await defaultLoader.reload()
    expect(existsSync(markerInvokedPath)).toBe(true)
    rmSync(markerInvokedPath, { force: true })
    const loader: ResourceLoader = createMinimalSenpiResourceLoader({
      runtime: createExtensionRuntime(),
    })

    // when
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined
    try {
      const result = await createAgentSession({
        agentDir,
        cwd,
        customTools: [],
        sessionManager: SessionManager.inMemory(),
        tools: [],
        model: undefined,
        resourceLoader: loader,
        scopedModels: [],
        favoriteModels: [],
      })

      session = result.session

      // then
      expect(existsSync(markerInvokedPath)).toBe(false)
      expect(result.extensionsResult.extensions).toHaveLength(0)
      expect(result.extensionsResult.errors).toEqual([])
    } finally {
      // The fallback logger's cleanup settles only after dispose(); the agent dir goes once it has (#13122).
      session?.dispose()
      await session?.whenToolChildClosed()
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test("#given pinned artifact #when package metadata and rpc entry are checked #then expected public contract exists", async () => {
    // given
    const packageRoot = dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json"))
    const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
    const command: RpcCommand = { type: "get_commands" }
    const response: RpcResponse = {
      type: "response",
      command: "get_commands",
      success: true,
      data: { commands: [] },
    }
    const event: AgentSessionEvent = { type: "auto_retry_end", success: true, attempt: 1 }

    // when
    const rpcEntry = Bun.resolveSync("@code-yeongyu/senpi/rpc-entry", import.meta.dir)
    const values = acceptRpcTypes(command, response, event)

    // then
    expect(SessionManager.inMemory()).toBeInstanceOf(SessionManager)
    expect(createExtensionRuntime().flagValues).toBeInstanceOf(Map)
    expect(rpcEntry).toContain("rpc-entry.js")
    expect(packageJson.piConfig.name).toBe("senpi")
    expect(values).toEqual(["object", "object", "auto_retry_end"])
  })
})
