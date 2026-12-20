import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { capturePreservedAgentReasoning, linkCachedPluginAgents } from "./link-cached-plugin-agents"

describe("managed bundled agent effort migration", () => {
  test("#given old bundled support-agent efforts #when agents are re-linked #then upgrades to current bundled defaults", async () => {
    const { codexHome, pluginRoot } = await makeAgentFixture()
    await mkdir(join(codexHome, "agents"), { recursive: true })
    await writeFile(join(codexHome, "agents", "momus.toml"), agentToml("momus", "gpt-5.5", "xhigh"))
    await writeFile(join(codexHome, "agents", "explorer.toml"), agentToml("explorer", "gpt-5.6-luna-fast", "low"))
    const preservedReasoning = await capturePreservedAgentReasoning({ codexHome })

    await linkCachedPluginAgents({ codexHome, pluginRoot, preservedReasoning })

    expect(await readAgentEffort(codexHome, "momus")).toBe("high")
    // Explorer's chain lands on the newest bundled default.
    expect(await readAgentEffort(codexHome, "explorer")).toBe("low")
  })

  test("#given custom installed support-agent efforts #when agents are re-linked #then preserves customization", async () => {
    const { codexHome, pluginRoot } = await makeAgentFixture()
    await mkdir(join(codexHome, "agents"), { recursive: true })
    await writeFile(join(codexHome, "agents", "momus.toml"), agentToml("momus", "gpt-5.6-sol", "high"))
    await writeFile(join(codexHome, "agents", "explorer.toml"), agentToml("explorer", "gpt-5.6-terra", "xhigh"))
    const preservedReasoning = await capturePreservedAgentReasoning({ codexHome })

    await linkCachedPluginAgents({ codexHome, pluginRoot, preservedReasoning })

    expect(await readAgentEffort(codexHome, "momus")).toBe("high")
    expect(await readAgentEffort(codexHome, "explorer")).toBe("xhigh")
  })

  test("#given old effort on a non-default model #when agents are re-linked #then preserves customization", async () => {
    const { codexHome, pluginRoot } = await makeAgentFixture()
    await mkdir(join(codexHome, "agents"), { recursive: true })
    await writeFile(join(codexHome, "agents", "explorer.toml"), agentToml("explorer", "gpt-5.5", "low"))
    const preservedReasoning = await capturePreservedAgentReasoning({ codexHome })

    await linkCachedPluginAgents({ codexHome, pluginRoot, preservedReasoning })

    expect(await readAgentEffort(codexHome, "explorer")).toBe("low")
  })
})

async function makeAgentFixture(): Promise<{ readonly codexHome: string; readonly pluginRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-agent-effort-migration-"))
  const codexHome = join(root, "codex")
  const pluginRoot = join(root, "plugin")
  const agentsDir = join(pluginRoot, "components", "ultrawork", "agents")
  await mkdir(agentsDir, { recursive: true })
  await writeFile(join(agentsDir, "momus.toml"), agentToml("momus", "gpt-5.6-terra", "high"))
  await writeFile(join(agentsDir, "explorer.toml"), agentToml("explorer", "gpt-5.6-terra", "medium"))
  return { codexHome, pluginRoot }
}

function agentToml(name: string, model: string, effort: string): string {
  return `name = "${name}"\nmodel = "${model}"\nmodel_reasoning_effort = "${effort}"\n`
}

async function readAgentEffort(codexHome: string, agentName: string): Promise<string> {
  const content = await readFile(join(codexHome, "agents", `${agentName}.toml`), "utf8")
  const match = /^model_reasoning_effort\s*=\s*"([^"]+)"$/m.exec(content)
  if (match?.[1] === undefined) throw new Error(`missing model_reasoning_effort for ${agentName}`)
  return match[1]
}
