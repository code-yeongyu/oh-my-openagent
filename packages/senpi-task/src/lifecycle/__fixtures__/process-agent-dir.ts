import { mkdtempSync } from "node:fs"
import { join } from "node:path"

/**
 * An agent dir no test removes: the engine's fallback logger can write `<agentDir>/logs` after a fixture's cleanup,
 * re-creating a removed dir (#9766, #13310). The process-scoped dir (test-temp-root.ts) leaves with the run root.
 */
export function processAgentDir(prefix: string): string {
  const processDir = process.env.OMO_TEST_PROCESS_TMPDIR
  if (processDir === undefined || processDir === "")
    throw new Error("OMO_TEST_PROCESS_TMPDIR is unset: run this test from the repository root, whose preload sets it")
  return mkdtempSync(join(processDir, prefix))
}
