import { describe, expect, test } from "bun:test"
import { join } from "node:path"

import { defaultCommentCheckerCacheDir } from "../comment-checker/resolver"
import { scopeLspDaemonToAgentDir } from "./daemon-scope"

// #15470 / #15471: an engine run from its own agent directory under agentDirOnly keeps its LSP daemon and its
// comment-checker cache under that agent directory and scopes the daemon's lifetime to its callers; without the switch
// both stay in the user's shared locations.
const agentDir = "/profiles/dori/agent"
const home = "/home/owner"

describe("agent-directory scope of the engine's helpers", () => {
  test("#given the switch #when the LSP component scopes the daemon #then it lives under the agent dir and is caller-scoped", () => {
    const env: NodeJS.ProcessEnv = { HOME: home, OMO_CODING_AGENT_DIR: agentDir, OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "1" }
    scopeLspDaemonToAgentDir(env)
    expect(env["OMO_LSP_DAEMON_DIR"]).toBe(join(agentDir, "lsp"))
    expect(env["OMO_LSP_DAEMON_CALLER_SCOPED"]).toBe("1")
  })

  test("#given the switch and an embedder-chosen daemon dir #when scoped #then the dir is kept and the lifetime still scoped", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OMO_CODING_AGENT_DIR: agentDir,
      OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "1",
      OMO_LSP_DAEMON_DIR: "/chosen/lsp",
    }
    scopeLspDaemonToAgentDir(env)
    expect(env["OMO_LSP_DAEMON_DIR"]).toBe("/chosen/lsp")
    expect(env["OMO_LSP_DAEMON_CALLER_SCOPED"]).toBe("1")
  })

  test("#given no switch #when scoped #then the shared daemon is untouched", () => {
    const env: NodeJS.ProcessEnv = { HOME: home, OMO_CODING_AGENT_DIR: agentDir }
    scopeLspDaemonToAgentDir(env)
    expect(env["OMO_LSP_DAEMON_DIR"]).toBeUndefined()
    expect(env["OMO_LSP_DAEMON_CALLER_SCOPED"]).toBeUndefined()
  })

  test("#given the switch #when the comment-checker cache resolves #then it is under the agent dir, else the user cache", () => {
    const scoped = { HOME: home, OMO_CODING_AGENT_DIR: agentDir, OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "1" }
    expect(defaultCommentCheckerCacheDir("linux", scoped)).toBe(join(agentDir, "cache", "comment-checker"))
    expect(defaultCommentCheckerCacheDir("linux", { HOME: home, OMO_CODING_AGENT_DIR: agentDir })).not.toContain(agentDir)
  })
})
