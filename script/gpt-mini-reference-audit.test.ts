import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { isGeneratedBundlePath, loadGeneratedBundlePatterns } from "./generated-bundles.ts"
import {
  RETIRED_GPT_MINI_DISPLAY_NAME as OLD_DISPLAY_NAME,
  RETIRED_GPT_MINI_ID as OLD_MODEL_ID,
} from "./model-capabilities-refresh"

const REPOSITORY_ROOT = repositoryRootFromMetaUrl(import.meta.url)
const FILES_PER_BATCH = 64
// Models LazyCodex once bundled, matched only to move pre-receipt installs off them (#5245).
const HISTORICAL_MODEL_RECORDS = new Set(["packages/omo-codex/src/install/managed-agent-model-defaults.ts"])
// Generated outputs are built from files this audit already reads (#9903), and the installer bundle inlines the record above.
const GENERATED_BUNDLE_PATTERNS = loadGeneratedBundlePatterns()

describe("GPT Mini reference audit", () => {
  test("repository root decodes a platform-native file URL", () => {
    // given
    const repositoryDir = join(tmpdir(), "gpt mini audit")
    const scriptUrl = pathToFileURL(join(repositoryDir, "script", "audit.test.ts")).href

    // when
    const root = repositoryRootFromMetaUrl(scriptUrl)

    // then
    expect(root).toBe(`${repositoryDir}${sep}`)
  })

  test("tracked shipped files no longer reference the retired GPT Mini model", async () => {
    // given
    const files = await trackedFiles()

    // when
    const matches: string[] = []
    for (let offset = 0; offset < files.length; offset += FILES_PER_BATCH) {
      const batch = files.slice(offset, offset + FILES_PER_BATCH)
      const checked = await Promise.all(
        batch.map(async (file) => {
          if (HISTORICAL_MODEL_RECORDS.has(file) || isGeneratedBundlePath(file, GENERATED_BUNDLE_PATTERNS)) return null
          const path = `${REPOSITORY_ROOT}${file}`
          if (!existsSync(path) || !(await stat(path)).isFile()) return null
          const content = await readFile(path, "utf8")
          return content.toLowerCase().includes(OLD_MODEL_ID) || content.includes(OLD_DISPLAY_NAME) ? file : null
        }),
      )
      for (const file of checked) if (file !== null) matches.push(file)
    }

    // then
    expect(matches).toEqual([])
  }, 20_000)
})

async function trackedFiles(): Promise<string[]> {
  const process = Bun.spawn(["git", "ls-files", "-z"], {
    cwd: REPOSITORY_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`git ls-files failed: ${stderr.trim()}`)
  }
  return stdout.split("\0").filter((file) => file.length > 0 && !file.startsWith(".omo/evidence/"))
}

function repositoryRootFromMetaUrl(metaUrl: string): string {
  return fileURLToPath(new URL("../", metaUrl))
}
