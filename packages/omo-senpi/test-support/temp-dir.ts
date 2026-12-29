import { onTestFinished } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTree } from "../../../test-support/remove-tree"

/** A temp dir removed when the calling test finishes; call it from a test or a beforeEach (#9766). */
export function testTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * A temp dir that is also the working directory until the calling test finishes. A test that registers the whole
 * extension needs it: the startup config migration rewrites every `.omo/omo.jsonc` from process.cwd() up, and the
 * hermetic HOME is no ancestor of the checkout, so from there the walk reaches the developer's real one.
 */
export function testTempCwd(prefix: string): string {
  const previous = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), prefix))
  process.chdir(dir)
  onTestFinished(async () => {
    // Leave it first: Windows refuses to remove the working directory.
    process.chdir(previous)
    // 8 retries wait 3.6 s in all, inside Bun's default 5 s hook limit.
    await removeTree(dir, { maxRetries: 8 })
  })
  return dir
}
