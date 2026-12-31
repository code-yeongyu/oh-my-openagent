import { beforeAll, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import type { AgentSession, ToolInfo } from "@code-yeongyu/senpi"

import { BUILTIN_AGENTS, CURATED_READONLY_AGENT_NAMES } from "../../agents/builtin"
import { agentToolPolicy } from "../../agents/agent-tool-policy"
import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { assistant } from "../__fixtures__/in-process-fallback-session"
import { createBuiltinChildMachine, openBoundSession } from "./__fixtures__/builtin-child"
import { loadSubscriptionAdapter, type SubscriptionAdapter } from "./__fixtures__/subscription-adapter"
import { buildChildSessionOptions } from "./child-options"

// Real engine sessions and the pinned subscription adapter; only the model's replies are scripted.
const AGENTS = [...CURATED_READONLY_AGENT_NAMES]
const REQUEST = { program: "gh", args: ["--version"] }

function parameterNames(tool: ToolInfo): readonly string[] {
  const properties: unknown = Reflect.get(tool.parameters, "properties")
  return typeof properties === "object" && properties !== null ? Object.keys(properties) : []
}

describe("the curated agents' restricted tool, as their model is offered it (#18356)", () => {
  let adapter: SubscriptionAdapter
  beforeAll(async () => {
    adapter = await loadSubscriptionAdapter()
  })

  for (const provider of ["ordinary", "Claude subscription"] as const) {
    test.each(AGENTS)(
      `#given a %s child on a ${provider} model #when it calls gh_curl #then its own schema and arguments reach execution without a shell`,
      async (agent) => {
        // given
        const results: unknown[] = []
        let request: Record<string, unknown> = REQUEST
        const machine = await createBuiltinChildMachine((messages) => {
          const answers = messages.filter((message) => message.role === "toolResult")
          if (answers.length > 0) {
            results.push(...answers)
            return assistant("child-succeeds", "stop", "done")
          }
          return {
            ...assistant("child-succeeds", "toolUse", ""),
            content: [{ type: "toolCall", id: "request", name: "gh_curl", arguments: request }],
          }
        })
        let session: AgentSession | undefined
        try {
          writeFileSync(join(machine.agentDir, "settings.json"), JSON.stringify({ permissionPreset: "workspace" }))
          const options = buildChildSessionOptions({
            spec: {
              ...machine.spec(`st_${agent}`, "succeeds"),
              agentType: agent,
              ...agentToolPolicy(BUILTIN_AGENTS[agent]),
            },
            sessionManager: (await loadSenpiBarrel()).SessionManager.inMemory(machine.cwd),
            sharedParentTools: [],
            uiOnlyToolNames: [],
          })
          session = await openBoundSession(options)
          const active = new Set(session.getActiveToolNames())
          const tools = session.getAllTools().filter((tool) => active.has(tool.name))
          const restricted = tools.find((tool) => tool.name === "gh_curl")
          expect(restricted).toBeDefined()
          if (restricted === undefined) throw new Error(`${agent} is offered no gh_curl tool`)
          expect(Reflect.get(restricted.parameters, "required")).toEqual(["program", "args"])
          expect(session.getAllTools().map((tool) => tool.name)).not.toContain("bash")
          expect(session.getAllTools().some((tool) => parameterNames(tool).includes("command"))).toBe(false)

          // when: exercise the engine's name/schema/argument routing before the real tool executes.
          if (provider === "Claude subscription") {
            const resolved = adapter.resolveSdkTools({ tools })
            expect(resolved.customTools).toContain(restricted)
            expect(resolved.sdkTools).not.toContain("Bash")
            const calledAs = adapter.mapPiToolNameToSdk(restricted.name, resolved.customToolNameToSdk)
            expect(calledAs).toBe("mcp__custom-tools__gh_curl")
            const arrivesAt = adapter.mapSdkToolNameToPi(calledAs, resolved.customToolNameToPi)
            expect(arrivesAt).toBe("gh_curl")
            const mapped = adapter.mapToolArgs(arrivesAt, REQUEST)
            expect(mapped).toEqual(REQUEST)
            request = mapped
          }
          await session.prompt("Run the version request.")

          // then
          expect(results).toMatchObject([
            {
              toolName: "gh_curl",
              isError: false,
              content: [{ type: "text", text: expect.stringContaining("gh version") }],
            },
          ])
        } finally {
          session?.dispose()
          await session?.whenToolChildClosed()
          machine.cleanup()
        }
      },
    )
  }

  test.each(AGENTS)(
    "#given a %s child and the user's bash: deny permission rule #when gh_curl is called #then the engine denies it in the bash class",
    async (agent) => {
      // given
      const results: unknown[] = []
      const machine = await createBuiltinChildMachine((messages) => {
        const answers = messages.filter((message) => message.role === "toolResult")
        if (answers.length > 0) {
          results.push(...answers)
          return assistant("child-succeeds", "stop", "done")
        }
        return {
          ...assistant("child-succeeds", "toolUse", ""),
          content: [{ type: "toolCall", id: "denied", name: "gh_curl", arguments: REQUEST }],
        }
      })
      let session: AgentSession | undefined
      try {
        writeFileSync(
          join(machine.agentDir, "settings.json"),
          JSON.stringify({ permissionPreset: "workspace", permission: { bash: "deny" } }),
        )
        session = await openBoundSession(
          buildChildSessionOptions({
            spec: {
              ...machine.spec(`st_${agent}`, "succeeds"),
              agentType: agent,
              ...agentToolPolicy(BUILTIN_AGENTS[agent]),
            },
            sessionManager: (await loadSenpiBarrel()).SessionManager.inMemory(machine.cwd),
            sharedParentTools: [],
            uiOnlyToolNames: [],
          }),
        )

        // when
        await session.prompt("Run the version request.")

        // then: a missing-tool error is not permission enforcement.
        expect(results).toMatchObject([
          {
            toolName: "gh_curl",
            isError: true,
            content: [{ type: "text", text: expect.stringMatching(/permission.*bash/i) }],
          },
        ])
      } finally {
        session?.dispose()
        await session?.whenToolChildClosed()
        machine.cleanup()
      }
    },
  )
})
