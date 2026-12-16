import { afterEach, beforeEach } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// For tests whose writes resolve the process-wide agent dir and cannot be handed a state dir: the
// engine caches compiled extension modules there even when a loader has its own agentDir, and the
// chaos harnesses build their record stores through default resolution. Left alone, those writes
// create the preload's shared agent dir (group-writable under umask 0002, then rejected as
// unsafe_key_record, #14573). Call this at a test file's top level to give each test its own.
//
// Removing the dir after its test is not enough. Senpi keeps one extension importer per process,
// and that importer fixes its compile cache at <agent dir>/cache/extension-modules when the first
// extension loads. If that happens under an owned dir, every later extension compiled in the same
// process (the marker-suppression positive control, for one) writes there and recreates the dir long
// after its test removed it (#16977). The run-root teardown removes each dir again after the last test.
const REMOVE_AT_TEARDOWN = Symbol.for("omo.test-temp-root.remove-at-teardown")

function removeAtTeardown(path: string): void {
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
    removeAtTeardown(ownedAgentDir)
    process.env.PI_CODING_AGENT_DIR = ownedAgentDir
  })
  afterEach(() => {
    process.env.PI_CODING_AGENT_DIR = sharedAgentDir
    if (ownedAgentDir !== undefined) rmSync(ownedAgentDir, { recursive: true, force: true })
    ownedAgentDir = undefined
  })
}
