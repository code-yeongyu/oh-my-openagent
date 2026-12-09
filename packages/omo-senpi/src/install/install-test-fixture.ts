import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { runtimeArtifactPaths, SDK_RUNTIME_STAMP } from "../../plugin/scripts/runtime-files.mjs"

const REQUIRED_SKILL_NAMES = [
  "ast-grep",
  "browser",
  "coding-agent-sessions",
  "debugging",
  "frontend",
  "git",
  "github",
  "init-deep",
  "lsp-setup",
  "programming",
  "refactor",
  "remove-ai-slops",
  "review-work",
  "ultimate-browsing",
  "ultrawork",
  "ulw-execute",
  "ulw-loop",
  "ulw-plan",
  "ulw-research",
  "visual-qa",
] as const

export async function createPluginFixture(
  options: { readonly runtime?: boolean } = { runtime: true },
): Promise<string> {
  const pluginPath = await mkdtemp(join(tmpdir(), "omo-senpi-plugin-fixture-"))
  await writeFixtureFile(join(pluginPath, "package.json"), JSON.stringify({ name: "@code-yeongyu/omo-senpi" }))
  await writeFixtureFile(join(pluginPath, "extensions", "omo.js"), "export default {}\n")
  await writeFixtureFile(
    join(pluginPath, "extensions", "omo-task.js"),
    "export const createTaskComponent = () => ({})\n",
  )
  await writeFixtureFile(join(pluginPath, "extensions", "omo-computer-use.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-doctor.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-memfs.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-palace.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-device-account.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-commands.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-session-history.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-recall-store.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-device-service.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-claude-code.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-posthog.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-otlp.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-sync.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-memory-sync-rpc.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "loro_wasm_bg.wasm"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "CaseFolding.txt"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-thread-client.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-wake.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-telemetry-recovery.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-feedback.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-desktop-toolkit.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-claim-receipt.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "assets.generated.json"), "{}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit-sdk", "sdk.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "bunshin-ts", "sdk.js"), "export {}\n")
  for (const artifact of runtimeArtifactPaths()) await writeFixtureFile(join(pluginPath, artifact), "export {}\n")
  // The shared chunks are the ones the build's stamp.json lists (#15857).
  const chunk = "chunk-fixture0-AAAAAAAAAAAAAAAA.js"
  await writeFixtureFile(
    join(pluginPath, SDK_RUNTIME_STAMP),
    `${JSON.stringify({ stamp: "fixture", chunks: [chunk] })}\n`,
  )
  await writeFixtureFile(join(pluginPath, "runtime", "omo-sdk", chunk), "export {}\n")
  await writeFixtureFile(join(pluginPath, "runtime", "thread-sdk", "sdk.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-member.js"), "export default {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "memory-run-supervisor.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "gateway-store-worker.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "omo-computer-run-worker.mjs"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "extensions", "quickjs.wasm"), "")
  await writeFixtureFile(join(pluginPath, "extensions", "reflection-persona.md"), "# reflection persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "dream-persona.md"), "# dream persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "facts-persona.md"), "# facts persona fixture\n")
  await writeFixtureFile(join(pluginPath, "extensions", "kibitzer-persona.md"), "# kibitzer persona fixture\n")
  for (const skillName of REQUIRED_SKILL_NAMES) {
    await writeFixtureFile(join(pluginPath, "skills", skillName, "SKILL.md"), `# ${skillName}\n`)
  }
  // The browser skill's bundled omowright runtime is a required payload artifact (issue #9661);
  // the fixture mirrors the required set so the installer's integrity check passes.
  await writeFixtureFile(join(pluginPath, "skills", "browser", "runtime", "omowright", "index.js"), "export {}\n")
  await writeFixtureFile(join(pluginPath, "skills", "browser", "runtime", "omowright", "page-bundle.js"), "\n")
  // Credential-gated skill: staged outside pi.skills but still a required payload artifact.
  await writeFixtureFile(join(pluginPath, "skills-conditional", "x-search", "SKILL.md"), "# x-search\n")
  await writeFixtureFile(join(pluginPath, "scripts", "install.mjs"), "#!/usr/bin/env node\n")
  // The task daemon's launch spec is a required root-level artifact; the installer's integrity
  // check refuses a payload without it.
  await writeFixtureFile(
    join(pluginPath, "daemon-launch-spec.json"),
    '{"spec_version":1,"core":{"session_runtime":"in-process","multi_session":true,"extensions":["."]},"tunables":{},"env":{}}\n',
  )
  if (options.runtime !== false) {
    const astGrepRuntime = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await writeFixtureFile(astGrepRuntime, "console.log('ast-grep')\n")
    await chmod(astGrepRuntime, 0o755)
    const astGrepRuntimeBytes = await readFile(astGrepRuntime)
    await writeFixtureFile(
      join(pluginPath, "runtime", "ast-grep-mcp", "manifest.json"),
      `${JSON.stringify(
        {
          sha256: createHash("sha256").update(astGrepRuntimeBytes).digest("hex"),
          mode: 0o755,
          stagedAtUtc: "2026-08-03T00:00:00.000Z",
        },
        null,
        2,
      )}\n`,
    )
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "cli.js"), "export {}\n")
    await writeFixtureFile(
      join(pluginPath, "runtime", "agent-toolkit", "ulw-loop", "cli.js"),
      "console.log('ulw-loop')\n",
    )
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "omo-agent-toolkit"), "#!/bin/sh\n")
    await writeFixtureFile(join(pluginPath, "runtime", "agent-toolkit", "omo-agent-toolkit.cmd"), "@echo off\r\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "cli.js"), "console.log('cli')\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "index.js"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "index.d.ts"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "daemon-client.js"), "export {}\n")
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", "daemon-client.d.ts"), "export {}\n")
    await writeFixtureFile(
      join(pluginPath, "runtime", "lsp-daemon", "dist", "package.json"),
      JSON.stringify({ version: "0.1.0" }),
    )
    await writeFixtureFile(join(pluginPath, "runtime", "lsp-daemon", "dist", ".omo-runtime-manifest.json"), "{}\n")
  }
  return pluginPath
}

export async function writeFixtureFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, "utf8")
}
