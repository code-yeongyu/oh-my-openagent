import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveAgentDirOnly } from "./agent-dir-only"
import { resolveUserOmoConfigDirectory } from "./paths"

// omo#15455: an engine run from its own agent directory under the engine's `contextFiles.agentDirOnly` takes its omo
// config from that agent directory, never from the owner's `~/.omo`. The switch is read exactly as the engine reads
// it (env first, then the agent dir's own settings file), so the plugin and the engine never disagree.
const roots: string[] = []
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true })
})

function fixture(): { home: string; agentDir: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-15455-config-"))
  roots.push(root)
  const home = join(root, "home")
  const agentDir = join(root, "dori", "agent")
  mkdirSync(home, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  return { home, agentDir }
}

describe("omo#15455: agentDirOnly for the omo config", () => {
  test("#given no switch #when the user config directory resolves #then it is ~/.omo", () => {
    const { home, agentDir } = fixture()
    expect(resolveUserOmoConfigDirectory({ HOME: home, OMO_CODING_AGENT_DIR: agentDir })).toBe(join(home, ".omo"))
  })

  test("#given the switch in the env #when the user config directory resolves #then it is the agent directory", () => {
    const { home, agentDir } = fixture()
    const env = { HOME: home, OMO_CODING_AGENT_DIR: agentDir, OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "1" }
    expect(resolveUserOmoConfigDirectory(env)).toBe(agentDir)
  })

  test("#given the switch in the agent dir's settings.jsonc #when it resolves #then it is on, and an env 0 turns it off", () => {
    const { home, agentDir } = fixture()
    writeFileSync(join(agentDir, "settings.jsonc"), '{ // the Dori\n "contextFiles": { "agentDirOnly": true }, }\n')
    expect(resolveAgentDirOnly({ env: { HOME: home }, agentDir })).toBe(true)
    expect(resolveUserOmoConfigDirectory({ HOME: home, OMO_CODING_AGENT_DIR: agentDir })).toBe(agentDir)
    expect(resolveAgentDirOnly({ env: { OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "0" }, agentDir })).toBe(false)
  })

  test("#given the switch but no explicit agent dir #when the user config directory resolves #then it stays ~/.omo", () => {
    const { home } = fixture()
    expect(resolveUserOmoConfigDirectory({ HOME: home, OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "1" })).toBe(
      join(home, ".omo"),
    )
  })
})
