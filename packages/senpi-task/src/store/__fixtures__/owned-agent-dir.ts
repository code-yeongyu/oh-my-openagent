import { afterEach, beforeEach } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// For tests whose writes resolve the process-wide agent dir and cannot be handed a state dir: the
// engine caches compiled extension modules there even when a loader has its own agentDir, and the
// chaos harnesses build their record stores through default resolution. Left alone, those writes
// create the preload's shared agent dir (group-writable under umask 0002, then rejected as
// unsafe_key_record, #14573). Call this at a test file's top level to give each test its own.
// The engine builds its extension importer once per process and keeps the agent dir it saw then as
// its prepared-module cache, so a later test in the same worker can recreate a removed owned dir.
// Remove that exact path again at worker teardown, before #9766 checks the run root (#16980).
const REMOVE_AT_TEARDOWN = Symbol.for("omo.test-temp-root.remove-at-teardown")

function removeLateCacheAtTeardown(path: string): void {
  const registered: unknown = Reflect.get(globalThis, REMOVE_AT_TEARDOWN)
  const paths = registered instanceof Set ? registered : new Set<string>()
  if (!(registered instanceof Set)) Reflect.set(globalThis, REMOVE_AT_TEARDOWN, paths)
  paths.add(path)
}

export function useOwnedAgentDir(): void {
  const sharedAgentDir = process.env.PI_CODING_AGENT_DIR
  let ownedAgentDir: string | undefined
  beforeEach(() => {
    ownedAgentDir = mkdtempSync(join(tmpdir(), "senpi-task-agent-"))
    removeLateCacheAtTeardown(ownedAgentDir)
    process.env.PI_CODING_AGENT_DIR = ownedAgentDir
  })
  afterEach(() => {
    process.env.PI_CODING_AGENT_DIR = sharedAgentDir
    if (ownedAgentDir !== undefined) rmSync(ownedAgentDir, { recursive: true, force: true })
    ownedAgentDir = undefined
  })
}
