import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"

import {
  createAgentSession,
  createAgentSessionRuntime,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "../../senpi-test-runtime"
import { createMemoryIdentityContext } from "./context"
import { registerMemoryGuard } from "./guard"
import { componentContext } from "./memory.test-support"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

// #12466, review of #15248: on the PINNED senpi's Cursor exec path, the guard's replacement of a walk that met an
// identity created mid-walk must be what the exec frame answers. Synthetic identity only ("late-id").
const FOREIGN = "synthetic-foreign-line"
const PROVIDER = "cursor-exec-fixture"

type CursorExecHandlers = { readonly grep?: (args: unknown) => Promise<unknown> }

function assistantText(text: string) {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: PROVIDER,
    model: PROVIDER,
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  }
}
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

async function cursorGrepFrame(options: { readonly lateIdentityDuringWalk: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-guard-cursor-pinned-")))
  roots.push(root)
  const memoryRoot = join(root, "memory")
  const cwd = join(root, "project")
  const agentDir = join(root, "agent")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const ownPaths = buildIdentityPaths(memoryRoot, "global")
  mkdirSync(join(ownPaths.repo, "system"), { recursive: true })
  writeFileSync(join(ownPaths.repo, "system", "persona.md"), "synthetic own line\n")
  const own = createMemoryIdentityContext({
    identity: "global",
    identityPaths: ownPaths,
    binding: { identity: "global", repoPathHash: "hash", boundAt: 1 },
  })
  const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "always" })
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => registerMemoryGuard(pi as never, componentContext(), { getContext: () => own, resolveCwd: () => cwd }),
    ],
  })
  await loader.reload()
  // The provider streams the turn and, mid-stream, asks the exec handlers the session's agent hands it for a grep:
  // the Cursor provider's road into the pinned senpi's exec bridge, reached through the public session only.
  const frames: unknown[] = []
  const modelRuntime = ModelRuntime.createSync({ modelsPath: null })
  const registry = new ModelRegistry(modelRuntime)
  Reflect.apply(registry.registerProvider, registry, [
    PROVIDER,
    {
      api: "openai-completions",
      baseUrl: "file://cursor-exec-fixture",
      apiKey: "test-key",
      models: [
        {
          id: PROVIDER,
          name: PROVIDER,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 4096,
        },
      ],
      streamSimple(_model: unknown, _context: unknown, streamOptions?: { readonly execHandlers?: CursorExecHandlers }) {
        const turn = (async () => {
          const grepHandler = streamOptions?.execHandlers?.grep
          if (grepHandler === undefined) throw new Error("the pinned senpi handed the provider no Cursor exec grep")
          frames.push(await grepHandler({ toolCallId: "cursor-frame", pattern: "synthetic", path: memoryRoot }))
          return assistantText("done")
        })()
        return {
          result: () => turn,
          async *[Symbol.asyncIterator]() {
            const message = await turn
            yield { type: "done", reason: "stop", message }
          },
        }
      },
    },
  ])
  // Through the runtime, so teardown is the host's: its dispose emits session_shutdown, which clears what the session's
  // builtin extensions armed during the turn (a bare session.dispose() leaves their timers to fire on a stale ctx later
  // in the same test process).
  const runtime = await createAgentSessionRuntime(
    async (runtimeOptions) => {
      const created = await createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        modelRegistry: registry,
        model: registry.find(PROVIDER, PROVIDER),
        thinkingLevel: "off",
        resourceLoader: loader,
        sessionManager: runtimeOptions.sessionManager,
        sessionStartEvent: runtimeOptions.sessionStartEvent,
        autoTitleSessions: false,
      })
      await created.session.bindExtensions({})
      return {
        ...created,
        diagnostics: [],
        services: {
          cwd,
          agentDir,
          authStorage: registry.authStorage,
          modelRegistry: registry,
          modelRuntime,
          settingsManager,
          resourceLoader: loader,
          diagnostics: [],
        },
      }
    },
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  )
  const { session } = runtime
  const grep = session.getRegisteredTool("grep")
  if (grep === undefined) throw new Error("no grep tool")
  const realExecute = grep.execute.bind(grep)
  grep.execute = (...args: Parameters<typeof grep.execute>) => {
    // The identity appears after the tool_call check cleared the call, while the walk runs.
    if (options.lateIdentityDuringWalk) {
      const late = buildIdentityPaths(memoryRoot, "late-id")
      mkdirSync(join(late.repo, "system"), { recursive: true })
      writeFileSync(join(late.repo, "system", "persona.md"), `${FOREIGN}\n`)
    }
    return realExecute(...args)
  }
  try {
    await session.prompt("grep the memory root")
    return frames[0]
  } finally {
    await runtime.dispose()
  }
}

describe("memory guard on the pinned senpi's Cursor exec path (#12466)", () => {
  test("#given an allowed ancestor grep run through the Cursor exec bridge #when an identity is created during the walk #then the frame answers the deny and carries no foreign text", async () => {
    const frame = await cursorGrepFrame({ lateIdentityDuringWalk: true })

    expect(frame).toMatchObject({ role: "toolResult", isError: true })
    expect(JSON.stringify(frame)).toContain("cross-identity memory access denied")
    expect(JSON.stringify(frame)).not.toContain(FOREIGN)
  })

  test("#given the same grep #when no other identity appears #then the walk's own result passes through", async () => {
    const frame = await cursorGrepFrame({ lateIdentityDuringWalk: false })

    expect(frame).toMatchObject({ role: "toolResult", isError: false })
    expect(JSON.stringify(frame)).toContain("synthetic own line")
  })
})
