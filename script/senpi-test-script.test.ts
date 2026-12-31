/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { runSenpiInstaller } from "../packages/omo-senpi/src/install/install-senpi"
import { BUILD_NODES, selectBuildNodes } from "./build-nodes"
import { runtimeArtifactPaths, SDK_RUNTIME_STAMP } from "../packages/omo-senpi/plugin/scripts/runtime-files.mjs"

const packageManifestPath = new URL("../package.json", import.meta.url)
const ciWorkflowPath = new URL("../.github/workflows/ci.yml", import.meta.url)

function readPackageScript(name: string): string {
  const manifest = JSON.parse(readFileSync(packageManifestPath, "utf8")) as {
    readonly scripts?: Record<string, string>
  }
  const script = manifest.scripts?.[name]
  if (typeof script !== "string") throw new Error(`missing package script ${name}`)
  return script
}

function readRootManifest(): {
  readonly files?: readonly string[]
  readonly scripts?: Record<string, string>
} {
  return JSON.parse(readFileSync(packageManifestPath, "utf8")) as {
    readonly files?: readonly string[]
    readonly scripts?: Record<string, string>
  }
}

function sliceWorkflowSection(workflow: string, startMarker: string, endMarker: string): string {
  const start = workflow.indexOf(startMarker)
  const end = workflow.indexOf(endMarker, start)
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`missing workflow section between ${startMarker} and ${endMarker}`)
  }
  return workflow.slice(start, end)
}

describe("Senpi compatibility test script", () => {
  test("#given published root package #when payload contract is inspected #then senpi payload is contained while local build stays available", () => {
    // #given
    const manifest = readRootManifest()
    const files = manifest.files ?? []
    const prepublishOnlyScript = manifest.scripts?.prepublishOnly ?? ""

    // #when
    const shipsPluginTree = files.includes("packages/omo-senpi/plugin")
    const stageSteps = (manifest.scripts?.["build:senpi-plugin:stage"] ?? "").split(" && ")
    // The daemon launch spec is generated at build time so the plugin payload ships the only argv
    // source the task daemon has, so it must run before skill sync packages the payload.
    const launchSpecIndex = stageSteps.indexOf("node packages/omo-senpi/plugin/scripts/build-daemon-launch-spec.mjs")
    const syncSkillsIndex = stageSteps.indexOf("node packages/omo-senpi/plugin/scripts/sync-skills.mjs")
    // #13232: the local launcher compares this stamp with the checkout, so it must follow the bundle build.
    const extensionIndex = stageSteps.indexOf("node packages/omo-senpi/plugin/scripts/build-extension.mjs")
    const senpiNode = BUILD_NODES.find((node) => node.id === "senpi-plugin")

    // #then
    expect(
      shipsPluginTree,
      "root npm files must NOT ship packages/omo-senpi/plugin while the senpi platform flag is disabled for release",
    ).toBe(false)
    expect(launchSpecIndex, "the Senpi stage must generate the daemon launch spec").toBeGreaterThanOrEqual(0)
    expect(syncSkillsIndex, "the daemon launch spec must be generated before skill sync").toBeGreaterThan(
      launchSpecIndex,
    )
    expect(stageSteps[extensionIndex + 1], "the Senpi stage must stamp the bundles it just built").toBe(
      "node packages/omo-senpi/plugin/scripts/build-stamp.mjs",
    )
    expect(senpiNode?.args, "the build orchestrator must generate Senpi plugin artifacts before publishing").toEqual([
      "run",
      "build:senpi-plugin:stage",
    ])
    expect(
      senpiNode?.deps,
      "build graph senpi-plugin must wait for every shared runtime and plugin dependency",
    ).toEqual(["ast-grep-mcp", "lsp-daemon", "codex-plugin"])
    expect(
      selectBuildNodes(BUILD_NODES, undefined).map((node) => node.id),
      "a default build must still schedule the Senpi plugin stage",
    ).toContain("senpi-plugin")
    expect(
      prepublishOnlyScript,
      "prepublishOnly must route through build, which includes the Senpi plugin build",
    ).toContain("bun run build")
  })

  test("#given a packed-layout root with only senpi plugin artifacts #when installer runs #then settings points at that shipped plugin tree", async () => {
    // #given
    const tempRoot = await mkdtemp(join(tmpdir(), "omo-senpi-packed-root-"))
    const agentDir = await mkdtemp(join(tmpdir(), "omo-senpi-packed-agent-"))
    try {
      const pluginRoot = join(tempRoot, "packages", "omo-senpi", "plugin")
      await mkdir(join(pluginRoot, "extensions"), { recursive: true })
      const requiredSkillNames = [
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
        "ulw-execute",
        "ultimate-browsing",
        "ultrawork",
        "ulw-loop",
        "ulw-plan",
        "ulw-research",
        "visual-qa",
      ]
      for (const skillName of requiredSkillNames) {
        await mkdir(join(pluginRoot, "skills", skillName), { recursive: true })
        await writeFile(join(pluginRoot, "skills", skillName, "SKILL.md"), `# ${skillName}\n`)
      }
      // The browser skill's bundled omowright runtime is a required payload artifact (issue #9661);
      // the packed layout mirrors it so the installer's integrity check passes.
      await mkdir(join(pluginRoot, "skills", "browser", "runtime", "omowright"), { recursive: true })
      await writeFile(join(pluginRoot, "skills", "browser", "runtime", "omowright", "index.js"), "export {}\n")
      await writeFile(join(pluginRoot, "skills", "browser", "runtime", "omowright", "page-bundle.js"), "\n")
      // Credential-gated skill: staged outside pi.skills but still a required payload artifact.
      await mkdir(join(pluginRoot, "skills-conditional", "x-search"), { recursive: true })
      await writeFile(join(pluginRoot, "skills-conditional", "x-search", "SKILL.md"), "# x-search\n")
      await writeFile(join(pluginRoot, "package.json"), JSON.stringify({ name: "@code-yeongyu/omo-senpi" }))
      await writeFile(join(pluginRoot, "extensions", "omo.js"), "export default {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-task.js"), "export const createTaskComponent = () => ({})\n")
      await writeFile(join(pluginRoot, "extensions", "omo-member.js"), "export const runMember = () => undefined\n")
      await writeFile(join(pluginRoot, "extensions", "omo-computer-use.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-doctor.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-memfs.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-palace.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-device-account.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-commands.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-session-history.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-recall-store.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-device-service.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-claude-code.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-telemetry-posthog.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-telemetry-otlp.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-sync.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-memory-sync-rpc.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "loro_wasm_bg.wasm"), "")
      await writeFile(join(pluginRoot, "extensions", "CaseFolding.txt"), "")
      await writeFile(join(pluginRoot, "extensions", "omo-thread-client.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-wake.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-init-deep-advisor.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-onboarding-scan.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-side-panel.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-telemetry-recovery.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-feedback.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-desktop-toolkit.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-claim-receipt.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-builtin-mcps.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "assets.generated.json"), "{}\n")
      await mkdir(join(pluginRoot, "extensions", "computer-use"), { recursive: true })
      await writeFile(join(pluginRoot, "extensions", "computer-use", "SKILL.md"), "# computer-use\n")
      await writeFile(join(pluginRoot, "extensions", "mcp-seed-catalogs.json"), "{}\n")
      await mkdir(join(pluginRoot, "runtime", "agent-toolkit-sdk"), { recursive: true })
      await writeFile(join(pluginRoot, "runtime", "agent-toolkit-sdk", "sdk.js"), "export {}\n")
      await mkdir(join(pluginRoot, "runtime", "bunshin-ts"), { recursive: true })
      await writeFile(join(pluginRoot, "runtime", "bunshin-ts", "sdk.js"), "export {}\n")
      for (const artifact of runtimeArtifactPaths()) {
        await mkdir(dirname(join(pluginRoot, artifact)), { recursive: true })
        await writeFile(join(pluginRoot, artifact), "export {}\n")
      }
      // The shared chunks are the ones the build's stamp.json lists (#15857); the installer requires each.
      const chunk = "chunk-fixture0-AAAAAAAAAAAAAAAA.js"
      await writeFile(join(pluginRoot, SDK_RUNTIME_STAMP), `${JSON.stringify({ stamp: "fixture", chunks: [chunk] })}\n`)
      await writeFile(join(pluginRoot, "runtime", "omo-sdk", chunk), "export {}\n")
      await mkdir(join(pluginRoot, "runtime", "thread-sdk"), { recursive: true })
      await mkdir(join(pluginRoot, "runtime", "remote-sdk"), { recursive: true })
      await writeFile(join(pluginRoot, "runtime", "thread-sdk", "sdk.js"), "export {}\n")
      await writeFile(join(pluginRoot, "runtime", "remote-sdk", "sdk.js"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "reflection-persona.md"), "# reflection persona fixture\n")
      await writeFile(join(pluginRoot, "extensions", "dream-persona.md"), "# dream persona fixture\n")
      await writeFile(join(pluginRoot, "extensions", "facts-persona.md"), "# facts persona fixture\n")
      await writeFile(join(pluginRoot, "extensions", "kibitzer-persona.md"), "# kibitzer persona fixture\n")
      // The daemon launch spec is a required root-level artifact; the installer refuses a payload without it.
      await writeFile(
        join(pluginRoot, "daemon-launch-spec.json"),
        '{"spec_version":1,"core":{"session_runtime":"in-process","multi_session":true,"extensions":["."]},"tunables":{},"env":{}}\n',
      )
      // The memory run supervisor ships as its own executable artifact beside the bundle, so a
      // packed root without it is genuinely incomplete and the installer is right to reject it.
      await writeFile(join(pluginRoot, "extensions", "memory-run-supervisor.mjs"), "#!/usr/bin/env node\n")
      await writeFile(join(pluginRoot, "extensions", "gateway-store-worker.mjs"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "omo-computer-run-worker.mjs"), "export {}\n")
      await writeFile(join(pluginRoot, "extensions", "quickjs.wasm"), "")
      await mkdir(join(pluginRoot, "scripts"), { recursive: true })
      await writeFile(join(pluginRoot, "scripts", "install.mjs"), "#!/usr/bin/env node\n")
      await mkdir(join(pluginRoot, "runtime", "lsp-daemon", "dist"), { recursive: true })
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", "cli.js"), "console.log('cli')\n")
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", "index.js"), "export {}\n")
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", "index.d.ts"), "export {}\n")
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", "daemon-client.js"), "export {}\n")
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", "daemon-client.d.ts"), "export {}\n")
      await writeFile(
        join(pluginRoot, "runtime", "lsp-daemon", "dist", "package.json"),
        JSON.stringify({ version: "0.1.0" }),
      )
      await writeFile(join(pluginRoot, "runtime", "lsp-daemon", "dist", ".omo-runtime-manifest.json"), "{}\n")
      await mkdir(join(pluginRoot, "runtime", "agent-toolkit", "ulw-loop"), { recursive: true })
      await writeFile(join(pluginRoot, "runtime", "agent-toolkit", "cli.js"), "console.log('agent-toolkit')\n")
      await writeFile(join(pluginRoot, "runtime", "agent-toolkit", "ulw-loop", "cli.js"), "console.log('ulw-loop')\n")
      const toolkitShim = join(pluginRoot, "runtime", "agent-toolkit", "omo-agent-toolkit")
      await writeFile(toolkitShim, '#!/bin/sh\nexec node "$(dirname "$0")/cli.js" "$@"\n')
      await chmod(toolkitShim, 0o755)
      await writeFile(
        join(pluginRoot, "runtime", "agent-toolkit", "omo-agent-toolkit.cmd"),
        '@echo off\r\nnode "%~dp0cli.js" %*\r\n',
      )
      await mkdir(join(pluginRoot, "runtime", "ast-grep-mcp"), { recursive: true })
      const astGrepRuntime = join(pluginRoot, "runtime", "ast-grep-mcp", "cli.js")
      const astGrepRuntimeContent = "console.log('ast-grep mcp')\n"
      await writeFile(astGrepRuntime, astGrepRuntimeContent)
      await chmod(astGrepRuntime, 0o755)
      const astGrepManifestPath = join(pluginRoot, "runtime", "ast-grep-mcp", "manifest.json")
      await writeFile(
        astGrepManifestPath,
        JSON.stringify({
          sha256: createHash("sha256").update(astGrepRuntimeContent).digest("hex"),
          mode: 0o755,
          stagedAtUtc: new Date().toISOString(),
        }),
      )

      const commands: string[] = []

      // #when
      const result = await runSenpiInstaller({
        repoRoot: tempRoot,
        agentDir,
        // The launcher lands under this home; without it the install would write the real one (#13253).
        homeDir: join(tempRoot, "home"),
        pluginPath: pluginRoot,
        runCommand: async (command, args) => {
          commands.push([command, ...args].join(" "))
        },
      })

      // #then
      const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
      expect(result.pluginPath).toBe(pluginRoot)
      expect(settings.packages).toEqual([pluginRoot])
      expect(commands, "packed installs must use shipped artifacts without requiring source rebuild scripts").toEqual(
        [],
      )
    } finally {
      await Promise.all([
        rm(tempRoot, { recursive: true, force: true }),
        rm(agentDir, { recursive: true, force: true }),
      ])
    }
  })

  test("#given root scripts #when test:senpi is inspected #then it runs the hermetic adapter gate in order", () => {
    // #given
    const script = readPackageScript("test:senpi")

    // #when
    const expectedCommands = [
      "bun run build:senpi-plugin",
      "bun check --no-script --all -p packages/omo-senpi/tsconfig.json",
      "bun test --timeout 20000 packages/omo-senpi",
    ]
    const commandIndexes = expectedCommands.map((command) => script.indexOf(command))
    let isOrdered = true
    for (let index = 0; index < commandIndexes.length; index += 1) {
      const current = commandIndexes[index]
      const previous = index === 0 ? -1 : commandIndexes[index - 1]
      if (current === undefined || previous === undefined || current < 0 || current <= previous) isOrdered = false
    }

    // #then
    expect(isOrdered, "test:senpi must build the daemon, stage artifacts, typecheck, then run package tests").toBe(true)
    expect(script, "test:senpi must stay hermetic and not run a live senpi install").not.toContain("senpi install")
  })

  test("#given CI workflow #when inspected #then senpi compatibility is a merge-blocking matrix job", () => {
    // #given
    const workflow = readFileSync(ciWorkflowPath, "utf8")

    // #when
    const senpiJob = sliceWorkflowSection(workflow, "  senpi-tests-windows:", "  windows-senpi-status:")
    const linuxTests = sliceWorkflowSection(workflow, "  senpi-tests-linux:", "  linux-senpi-status:")
    const linuxStatus = sliceWorkflowSection(workflow, "  linux-senpi-status:", "  save-shard-timings:")
    const posixScript = readFileSync(new URL("../.github/scripts/ci-senpi-posix.sh", import.meta.url), "utf8")
    // Every downstream job that gates on the Linux senpi status gates on the Windows one too (the release-only
    // auto-commit-schema job is gone since #13256, so the count of such lists is not the contract).
    const linuxGated = workflow.match(/needs: \[[^\]]*linux-senpi-status[^\]]*\]/g) ?? []

    // #then
    expect(senpiJob).toContain("runs-on: ${{ needs.ci-mode.outputs.windows_runner }}")
    expect(senpiJob).toContain("part: [one, two, three]")
    expect(linuxStatus).toContain(
      "name: senpi-compatibility\n    needs: [ci-mode, senpi-bundle-check, senpi-eq, senpi-tests-linux]",
    )
    expect(linuxStatus).toContain("os: [ubuntu-latest]")
    expect(linuxTests).toContain("part: [one, two]")
    expect(linuxTests).toContain('bash .github/scripts/ci-senpi-posix.sh "${{ matrix.part }}"')
    expect(senpiJob).toContain('node-version: "24"')
    expect(senpiJob).toContain('bun-version: "1.5.0"')
    expect(senpiJob).toContain("bun run build:senpi-plugin")
    expect(senpiJob).toContain("npm pack --pack-destination")
    expect(senpiJob).toContain("npm --prefix packages/lsp-daemon test -- test/daemon-roundtrip.test.ts")
    expect(senpiJob).toContain("bun check --no-script --all -p packages/omo-senpi/tsconfig.json")
    expect(posixScript).toContain("bun run build:senpi-plugin")
    expect(posixScript).toContain("npm pack --pack-destination")
    expect(posixScript).toContain("npm --prefix packages/lsp-daemon test -- test/daemon-roundtrip.test.ts")
    expect(posixScript).toContain("bun check --no-script --all -p packages/omo-senpi/tsconfig.json")
    expect(posixScript).toContain("bun test ./.agents/skills/senpi-qa/scripts/resolve-evidence-dir.test.mjs")
    expect(posixScript).toContain(
      'if [ "$mode" = "all" ]; then\n  bun test --timeout 20000 packages/omo-senpi $(junit senpi)\nfi',
    )
    for (const [mode, shard] of [
      ["one", "1/2"],
      ["two", "2/2"],
    ]) {
      expect(posixScript).toContain(
        `if [ "$mode" = "${mode}" ]; then\n  bun test --timeout 20000 packages/omo-senpi --shard=${shard} --timings=.omo/ci-shard-record.json --update-timings $(junit senpi-${mode})\nfi`,
      )
    }
    expect(senpiJob).not.toContain("senpi install")
    expect(linuxGated.length, "a downstream job must gate on the senpi-compatibility statuses").toBeGreaterThan(0)
    expect(
      linuxGated.filter((needs) => !needs.includes("windows-senpi-status")),
      "the Windows senpi-compatibility status must be in every needs list that has the Linux one",
    ).toEqual([])
  })
})
