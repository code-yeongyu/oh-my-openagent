import { afterEach, beforeEach } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// For tests whose writes resolve the process-wide agent dir and cannot be handed a state dir: the
// engine caches compiled extension modules there even when a loader has its own agentDir, and the
// chaos harnesses build their record stores through default resolution. Left alone, those writes
// create the preload's shared agent dir (group-writable under umask 0002, then rejected as
// unsafe_key_record, #14573). Call this at a test file's top level to give each test its own.
// The engine builds its extension importer once per process and keeps the agent dir it saw then as
// its prepared-module cache, so a later test in the same worker can recreate a removed owned dir.
// The owned dirs therefore live under the hermetic home, which the run teardown removes (#16980).
function ownedAgentDirParent(): string {
  const parent = join(process.env.HOME ?? homedir(), "senpi-task-agents")
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  return parent
}

export function useOwnedAgentDir(): void {
  const sharedAgentDir = process.env.PI_CODING_AGENT_DIR
  let ownedAgentDir: string | undefined
  beforeEach(() => {
    ownedAgentDir = mkdtempSync(join(ownedAgentDirParent(), "agent-"))
    process.env.PI_CODING_AGENT_DIR = ownedAgentDir
  })
  afterEach(() => {
    process.env.PI_CODING_AGENT_DIR = sharedAgentDir
    if (ownedAgentDir !== undefined) rmSync(ownedAgentDir, { recursive: true, force: true })
    ownedAgentDir = undefined
  })
}
