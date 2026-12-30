import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { validatePluginConfig } from "../config/validate"
import { createPluginInterface } from "../plugin-interface"
import { resetDelegatedSessionLinksForTesting } from "./delegated-session-links"

// omo#10378 N1/N2: the OpenCode dispatch gate keeps holding a delegated child to task.allowedProviders while a config
// file is half-saved, and refuses a model request that names no session while the list is set.

const PARENT = "ses_parent"
const CHILD = "ses_child"
const UNLISTED = { providerID: "opengateway", modelID: "glm-5.3" }

let projectDir: string

function writeConfig(text: string): void {
  mkdirSync(join(projectDir, ".omo"), { recursive: true })
  writeFileSync(join(projectDir, ".omo", "omo.jsonc"), text)
}

function createPlugin() {
  const client = {
    session: {
      get: async ({ path }: { path: { id: string } }) => ({
        data: { id: path.id, ...(path.id === CHILD ? { parentID: PARENT } : {}) },
      }),
    },
  }
  // The startup load the plugin module runs before it builds this interface.
  const startup = validatePluginConfig(projectDir, process.env)
  return createPluginInterface({
    ctx: { directory: projectDir, client },
    pluginConfig: startup.config,
    pluginConfigUnreadable: startup.unreadable,
    hooks: {},
    managers: {},
    tools: {},
    firstMessageVariantGate: {
      shouldOverride: () => false,
      markApplied: () => {},
      markSessionCreated: () => {},
      clear: () => {},
    },
  } as unknown as Parameters<typeof createPluginInterface>[0])
}

async function dispatch(plugin: ReturnType<typeof createPlugin>, input: Record<string, unknown>): Promise<string> {
  const chatParams = plugin["chat.params"]
  if (chatParams === undefined) throw new Error("chat.params not registered")
  try {
    await chatParams(
      { agent: "sisyphus-junior", model: UNLISTED, provider: { id: UNLISTED.providerID }, message: {}, ...input },
      { temperature: 0, topP: 1, topK: 0, maxOutputTokens: undefined, options: {} },
    )
    return "sent"
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "omo-allowlist-robust-"))
  resetDelegatedSessionLinksForTesting()
})
afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true })
  resetDelegatedSessionLinksForTesting()
})

describe("task.allowedProviders dispatch gate robustness", () => {
  test("#given a list that loaded #when the config file is then half-saved #then a delegated child is still held to the list", async () => {
    // given
    writeConfig(JSON.stringify({ task: { allowedProviders: ["opencodex"] } }))
    const plugin = createPlugin()
    expect(await dispatch(plugin, { sessionID: CHILD })).toContain("task.allowedProviders")

    // when
    writeConfig('{ "task": { "allowedProv')
    const outcome = await dispatch(plugin, { sessionID: CHILD })

    // then
    expect(outcome).toContain("task.allowedProviders")
  })

  test("#given a list loaded at startup #when the config file is half-saved before any child request #then the first child request is still held to the list", async () => {
    // given
    writeConfig(JSON.stringify({ task: { allowedProviders: ["opencodex"] } }))
    const plugin = createPlugin()

    // when
    writeConfig('{ "task": { "allowedProv')
    const outcome = await dispatch(plugin, { sessionID: CHILD })

    // then
    expect(outcome).toContain("task.allowedProviders")
  })

  test("#given the list set #when a model request names no session #then it is refused", async () => {
    // given
    writeConfig(JSON.stringify({ task: { allowedProviders: ["opencodex"] } }))
    const plugin = createPlugin()

    // when
    const outcome = await dispatch(plugin, {})

    // then
    expect(outcome).toContain("names no session")
  })

  test("#given no list #when a model request names no session #then it is sent", async () => {
    // given
    writeConfig(JSON.stringify({}))
    const plugin = createPlugin()

    // when / then
    expect(await dispatch(plugin, {})).toBe("sent")
  })
})
