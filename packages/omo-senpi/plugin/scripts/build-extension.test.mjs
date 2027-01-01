import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, parse } from "node:path"
import { fileURLToPath } from "node:url"
import bundleBudget from "../../bundle-budget.json" with { type: "json" }

import { PERSONA_ASSET_FILES } from "@oh-my-opencode/memory-core/personas"

import {
  checkExtensionCurrent,
  loroWasmSourcePath,
  MCP_SEED_CATALOGS_FILE_NAME,
  MEMORY_SYNC_ASSET_NAMES,
  MEMORY_SYNC_WASM_NAME,
  resolveBunExecutable,
  toPortableBuildPath,
} from "./build-extension.mjs"
import { COMPUTER_RUN_WASM_NAME } from "./build-extension-core.mjs"
import { COMPUTER_RUN_WORKER_NAME } from "./build-extension-asset-sources.mjs"
import { sdkRuntimeOutputPaths } from "./runtime-files.mjs"
import { npmPackStage, runBoundedStage, systemTar } from "./bounded-stage.test-support.mjs"
import { createBuildFixture, outputPathsIn, BUILD_HOOK_OUTER_BOUND_MS } from "./build-extension.test-support.mjs"
import {
  SENPI_GPT_ULTRAWORK_DIRECTIVE,
  SENPI_ULTRAWORK_DIRECTIVE,
} from "../../src/components/ultrawork/generated-directive.ts"
import { runtimePersonaSources } from "./persona-artifacts.mjs"
import { removeTestRootBestEffort } from "../../../../test-support/held-test-root.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(scriptDir, "..")
const repoRoot = join(scriptDir, "..", "..", "..", "..")
const fixture = createBuildFixture()
const { sharedOutputs, mutableOutputs, reproductionRoot } = fixture

// A focused run builds the six artifacts twice in ~14s, while the package suite shares CPU and disk
// with other build/staging files. Keep the test bounded, but give the real two-build workload enough
// headroom under suite contention instead of timing out before the freshness assertion runs.
setDefaultTimeout(90_000)

// Each external stage of the packed-sidecar test has its own cap, and the test's own timeout is derived from
// them with room for the build, copies and cleanup, so a stalled stage always fails by name (#10911).
const PACKED_STAGE_CAPS = { pack: 25_000, untar: 10_000, probe: 20_000 }
const PACKED_TEST_TIMEOUT_MS = Object.values(PACKED_STAGE_CAPS).reduce((sum, cap) => sum + cap, 0) + 35_000

// #13965: the cold builds run once as setup, bounded by their progress and CPU use, not this hook's outer bound.
beforeAll(() => fixture.warmBuilds(), BUILD_HOOK_OUTER_BOUND_MS)
afterEach(fixture.cleanupTest)
afterAll(fixture.cleanupFile)

describe("checkExtensionCurrent", () => {
  test("#given the eval SDK build #when inputs and exports are inspected #then the standalone entry has no dependencies", async () => {
    const outputs = await sharedOutputs()
    expect(outputs.toolkitSdkInputs.some((input) => input.endsWith("src/extension/agent-toolkit-sdk.ts"))).toBe(true)
    expect(outputs.toolkitSdkInputs.filter((input) => input.includes("node_modules/"))).toEqual([])
    const sdk = await import(outputs.toolkitSdkOutputPath)
    expect(Object.keys(sdk).sort()).toEqual(
      [
        "SDK_VERSION",
        "ULW_LOOP_MANIFEST",
        "ULW_LOOP_OPERATIONS",
        "agentToolkit",
        "createAgentToolkit",
        "toolkitContextFromEnv",
      ].sort(),
    )
  })

  test("#given a missing SDK artifact #when freshness is checked #then it reports that output", async () => {
    const outputs = await mutableOutputs()
    await rm(outputs.toolkitSdkOutputPath)
    expect(await checkExtensionCurrent(outputs)).toMatchObject({
      ok: false,
      reason: "missing-output",
      output: outputs.toolkitSdkOutputPath,
    })
  })

  test("#given the build writes a file no check row names #when freshness is checked #then that file is reported missing", async () => {
    // given: a reproduction that gained an output (as a new sidecar would) the current tree does not carry (#9568)
    const outputs = await sharedOutputs()
    const reproduction = await mkdtemp(join(tmpdir(), "omo-senpi-extension-test-grown-"))
    fixture.perTestRoots.push(reproduction)
    await cp(await reproductionRoot(), reproduction, { recursive: true })
    await writeFile(join(reproduction, "omo-new-sidecar.js"), "export {}\n")

    // when
    const check = await checkExtensionCurrent({ ...outputs, expectedRoot: reproduction })

    // then
    expect(check).toMatchObject({
      ok: false,
      reason: "missing-output",
      output: join(outputs.root, "omo-new-sidecar.js"),
    })
  })

  test("#given a missing OTLP sidecar #when freshness is checked #then it reports that output", async () => {
    const outputs = await mutableOutputs()
    await rm(outputs.telemetryOtlpOutputPath)
    expect(await checkExtensionCurrent(outputs)).toMatchObject({
      ok: false,
      reason: "missing-output",
      output: outputs.telemetryOtlpOutputPath,
    })
  })

  test("#given a missing sync RPC sidecar #when freshness is checked #then it reports that output", async () => {
    const outputs = await mutableOutputs()
    await rm(outputs.memorySyncRpcOutputPath)
    expect(await checkExtensionCurrent(outputs)).toMatchObject({
      ok: false,
      reason: "missing-output",
      output: outputs.memorySyncRpcOutputPath,
    })
  })

  test("#given the rollback migration runtime #when built #then its store entry and migration event are present", async () => {
    const outputs = await sharedOutputs()
    expect(
      outputs.rollbackRuntimeInputs.some((input) => input.endsWith("src/extension/rollback-migrate-runtime.ts")),
    ).toBe(true)
    expect(await readFile(outputs.rollbackRuntimeOutputPath, "utf8")).toContain("host_session_migrated")
  })

  test("#given the host platform #when resolving the Bun executable #then Windows bypasses the command shell", () => {
    expect(resolveBunExecutable("win32")).toBe("bun.exe")
    expect(resolveBunExecutable("darwin")).toBe("bun")
    expect(resolveBunExecutable("linux")).toBe("bun")
  })

  test("#given freshly built outputs #when the executable bundles are inspected #then the shebang stays the first bytes and the marker still parses", async () => {
    // given
    const outputs = await sharedOutputs()

    // when
    const supervisor = await readFile(outputs.supervisorOutputPath, "utf8")

    // then (Node's ESM loader strips a shebang only at byte 0; a marker above it breaks startup)
    for (const text of [supervisor]) {
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true)
      expect(text.indexOf("\n// omo:")).toBeGreaterThan(0)
    }
    // and the freshness round-trip still recognizes the artifacts
    const check = await checkExtensionCurrent({
      outputPath: outputs.outputPath,
      memberOutputPath: outputs.memberOutputPath,
      supervisorOutputPath: outputs.supervisorOutputPath,
      expectedRoot: await reproductionRoot(),
    })
    // Compare the whole result so a failure names the stale artifact instead of printing "false".
    expect(check).toMatchObject({ ok: true })
  })

  test("#given an empty output directory #when extensions are built #then all runtime personas match their sources", async () => {
    // given / when
    const outputs = await sharedOutputs()
    const personas = [
      [
        "reflection-persona.md",
        join(repoRoot, "packages", "memory-core", "src", "reflection", "assets", "reflection-persona.md"),
      ],
      [
        "dream-persona.md",
        join(repoRoot, "packages", "memory-core", "src", "reflection", "assets", "dream-persona.md"),
      ],
      ["facts-persona.md", join(repoRoot, "packages", "memory-core", "src", "facts", "assets", "facts-persona.md")],
      // The kibitzer gate loads its persona from beside the BUNDLE, so an unstaged asset makes
      // every live gate launch fail with ENOENT while every source-reading unit test still passes.
      [
        "kibitzer-persona.md",
        join(repoRoot, "packages", "memory-core", "src", "recall", "assets", "kibitzer-persona.md"),
      ],
    ]

    // then
    for (const [name, source] of personas) {
      expect(await readFile(join(dirname(outputs.outputPath), name), "utf8")).toBe(await readFile(source, "utf8"))
    }
  })

  test("#given the runtime persona manifest #when staging sources are listed #then the staged names match it", () => {
    // given / when
    const staged = runtimePersonaSources(repoRoot).map(([name]) => name)

    // then
    expect(staged).toEqual([...PERSONA_ASSET_FILES])
  })

  test("#given platform-specific source paths #when normalized #then build markers use portable separators", () => {
    expect(toPortableBuildPath("packages\\omo-senpi\\src\\extension\\index.ts")).toBe(
      "packages/omo-senpi/src/extension/index.ts",
    )
    expect(toPortableBuildPath("packages/omo-senpi/src/extension/index.ts")).toBe(
      "packages/omo-senpi/src/extension/index.ts",
    )
  })

  test("#given current generated outputs with old mtimes #when checked #then freshness passes", async () => {
    // given
    const outputs = await mutableOutputs()
    const old = new Date(0)
    await Promise.all([
      utimes(outputs.outputPath, old, old),
      utimes(outputs.taskOutputPath, old, old),
      utimes(outputs.memberOutputPath, old, old),
    ])

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: true })
  })

  test("#given a missing supervisor artifact #when checked #then freshness reports that output", async () => {
    // given
    const outputs = await mutableOutputs()
    await rm(outputs.supervisorOutputPath)

    // when
    const result = await checkExtensionCurrent(outputs)

    // then
    expect(result).toMatchObject({ ok: false, reason: "missing-output", output: outputs.supervisorOutputPath })
  })

  test("#given a stale supervisor artifact #when checked #then freshness reports that output", async () => {
    // given
    const outputs = await mutableOutputs()
    await appendFile(outputs.supervisorOutputPath, "\nchanged\n")

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: false, reason: "stale-output", output: outputs.supervisorOutputPath })
  })

  // #9568: the computer.run worker and its wasm ship beside omo-computer-use.js, wherever computerUseOutputPath puts it.
  async function relocatedComputerUse() {
    const outputs = await mutableOutputs()
    const computerUseOutputPath = join(outputs.root, "computer", "omo-computer-use.js")
    await mkdir(dirname(computerUseOutputPath))
    for (const name of ["omo-computer-use.js", COMPUTER_RUN_WORKER_NAME, COMPUTER_RUN_WASM_NAME])
      await cp(join(outputs.root, name), join(dirname(computerUseOutputPath), name))
    return { ...outputs, computerUseOutputPath }
  }

  test("#given computer-use companions moved with a relocated computer-use output #when checked #then freshness passes", async () => {
    // given
    const outputs = await relocatedComputerUse()
    await Promise.all([COMPUTER_RUN_WORKER_NAME, COMPUTER_RUN_WASM_NAME].map((name) => rm(join(outputs.root, name))))

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: true })
  })

  test("#given a stale relocated computer-run worker beside current copies at the main entry #when checked #then freshness reports the relocated worker", async () => {
    // given
    const outputs = await relocatedComputerUse()
    const worker = join(dirname(outputs.computerUseOutputPath), COMPUTER_RUN_WORKER_NAME)
    await appendFile(worker, "\nchanged\n")

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: false, reason: "stale-output", output: worker })
  })

  test("#given changed generated bytes with future mtimes #when checked #then freshness fails", async () => {
    // given
    const outputs = await mutableOutputs()
    await appendFile(outputs.outputPath, "\nchanged\n")
    const future = new Date("2100-01-01T00:00:00.000Z")
    await utimes(outputs.outputPath, future, future)

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: false, reason: "stale-output", output: outputs.outputPath })
  })

  test("#given intact generated bytes with a stale source digest #when checked #then source reproduction fails", async () => {
    // given
    const outputs = await mutableOutputs()
    const artifact = await readFile(outputs.outputPath, "utf8")
    const newline = artifact.indexOf("\n")
    const [prefix, , bodyDigest] = artifact.slice(0, newline).split(":")
    await writeFile(outputs.outputPath, `${prefix}:${"0".repeat(43)}:${bodyDigest}\n${artifact.slice(newline + 1)}`)

    // when
    const result = await checkExtensionCurrent({ ...outputs, expectedRoot: await reproductionRoot() })

    // then
    expect(result).toMatchObject({ ok: false, reason: "stale-output", output: outputs.outputPath })
  })

  test("#given freshly built outputs #when inspected #then normalization removes whitespace-only lines", async () => {
    // given
    const outputs = await sharedOutputs()

    // when
    const main = await readFile(outputs.outputPath, "utf8")
    const task = await readFile(outputs.taskOutputPath, "utf8")
    const member = await readFile(outputs.memberOutputPath, "utf8")
    const advisorRuntime = await readFile(outputs.advisorRuntimeOutputPath, "utf8")

    // then
    expect(main).not.toMatch(/^[\t ]+$/m)
    expect(task).not.toMatch(/^[\t ]+$/m)
    expect(member).not.toMatch(/^[\t ]+$/m)
    expect(advisorRuntime).not.toMatch(/^[\t ]+$/m)
  })

  // Generated payload confinement (#9913): the directives are dropped from every bundle that imports
  // the ultrawork module without using them. Each probe is the longest plain line of one variant,
  // read from the generated module rather than pinned here.
  test("#given the split extension build #when bundles are inspected #then only the main entry carries the ultrawork directive text", async () => {
    // given
    const outputs = await sharedOutputs()
    const probes = [SENPI_ULTRAWORK_DIRECTIVE, SENPI_GPT_ULTRAWORK_DIRECTIVE].map(
      (directive) =>
        directive
          .split("\n")
          .filter((line) => /^[A-Za-z0-9 ,.:;()-]+$/.test(line))
          .sort((left, right) => right.length - left.length)[0],
    )

    // when
    const carriers = probes.map(() => [])
    const { sdkRuntimeRoot, ...files } = outputPathsIn(outputs.root)
    for (const [name, path] of Object.entries({ ...files, ...sdkRuntimeOutputPaths(sdkRuntimeRoot) })) {
      const bundle = await readFile(path, "utf8")
      probes.forEach((probe, index) => {
        if (bundle.includes(probe)) carriers[index].push(name)
      })
    }

    // then
    for (const probe of probes) expect(probe.length).toBeGreaterThan(40)
    expect(carriers).toEqual([["outputPath"], ["outputPath"]])
  })

  test("#given the split extension build #when metafile inputs are inspected #then task sources live only in the lazy sidecar", async () => {
    // given / when
    const { mainInputs, taskInputs } = await sharedOutputs()

    // then
    expect(
      mainInputs.some((input) => input.endsWith("packages/senpi-task/src/runners/in-process/curated-readonly-bash.ts")),
    ).toBe(false)
    expect(
      taskInputs.some((input) => input.endsWith("packages/senpi-task/src/runners/in-process/curated-readonly-bash.ts")),
    ).toBe(true)
  })

  test("#given the split extension build #when metafile inputs are inspected #then the computer-use implementation lives only in its lazy entry", async () => {
    // given / when
    const { mainInputs, computerUseInputs } = await sharedOutputs()
    const inMain = (suffix) => mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))
    const inRuntime = (suffix) => computerUseInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))

    // then
    for (const implementation of [
      "packages/senpi-desktop-service/src/index.ts",
      "packages/senpi-desktop-engine/src/index.ts",
      "packages/senpi-desktop-tool/src/activation.ts",
      "packages/omo-senpi/src/components/computer-use/engine-status.ts",
    ]) {
      expect(inMain(implementation), implementation).toBe(false)
      expect(inRuntime(implementation), implementation).toBe(true)
    }
    expect(inMain("packages/senpi-desktop-tool/src/registration.ts")).toBe(true)
  })

  test("#given the split extension build #when doctor inputs are inspected #then health checks load only from the lazy entry", async () => {
    const { mainInputs, memoryDoctorInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/commands/doctor-runtime.ts",
      "packages/omo-senpi/src/components/memory/commands/doctor-checks.ts",
      "packages/omo-senpi/src/components/memory/commands/doctor-reservation.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        memoryDoctorInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given the split extension build #when memfs inputs are inspected #then maintenance handlers load only from the lazy entry", async () => {
    const { mainInputs, memoryMemfsInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/commands/memfs-runtime.ts",
      "packages/omo-senpi/src/components/memory/commands/memfs-extra.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        memoryMemfsInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given the split extension build #when feedback inputs are inspected #then the report core loads only from the lazy entry", async () => {
    const { mainInputs, feedbackInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/feedback/runtime.ts",
      "packages/omo-senpi/src/components/feedback/collect.ts",
      "packages/omo-senpi/src/components/feedback/collect-host.ts",
      "packages/omo-senpi/src/components/feedback/draft.ts",
      "packages/omo-senpi/src/components/feedback/submit.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        feedbackInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    expect(
      mainInputs.some((input) =>
        toPortableBuildPath(input).endsWith("packages/omo-senpi/src/components/feedback/index.ts"),
      ),
    ).toBe(true)
  })

  test("#given offered desktop toolkits #when bundle inputs are inspected #then the runtime is lazy and carries no third-party dependencies", async () => {
    const { mainInputs, desktopToolkitInputs } = await sharedOutputs()
    for (const suffix of ["/desktop-toolkit/runtime.ts", "/desktop-toolkit/thread-tools.ts"]) {
      expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(false)
      expect(desktopToolkitInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(true)
    }
    expect(desktopToolkitInputs.filter((input) => toPortableBuildPath(input).includes("node_modules/"))).toEqual([])
  })

  test("#given lazy thread registration #when bundle inputs are inspected #then live RPC implementation is confined to its sidecar", async () => {
    const { mainInputs, threadClientInputs } = await sharedOutputs()
    for (const suffix of ["/components/thread/live-surface.ts", "/components/thread/remote/receipt.ts"]) {
      expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(false)
      expect(threadClientInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(true)
    }
  })

  // #14204: `omo thread` and `omo daemon` import the thread client with a plain dynamic import, outside the engine,
  // so no senpi loader alias resolves a bare `typebox` there, and the compiled runtime ships no node_modules.
  test("#given the thread client copied into a plugin layout with no node_modules #when Node imports it the way the omo CLI does #then it loads and exposes the CLI remote surface", async () => {
    const { threadClientOutputPath } = await sharedOutputs()
    const work = await mkdtemp(join(tmpdir(), "omo-thread-client-cli-load-"))
    try {
      const sidecar = join(work, "plugin", "extensions", "omo-thread-client.js")
      await mkdir(dirname(sidecar), { recursive: true })
      await cp(join(pluginRoot, "package.json"), join(work, "plugin", "package.json"))
      await cp(threadClientOutputPath, sidecar)
      const probe = join(work, "thread-client-probe.mjs")
      await writeFile(
        probe,
        [
          'import { pathToFileURL } from "node:url"',
          `const client = await import(pathToFileURL(${JSON.stringify(sidecar)}).href)`,
          'if (typeof client.createCliRemoteSurface !== "function") throw new Error("createCliRemoteSurface missing")',
          'console.log("thread-client-ok")',
        ].join("\n"),
      )
      const run = await runBoundedStage(
        "node probe",
        "node",
        [probe],
        { cwd: parse(work).root },
        PACKED_STAGE_CAPS.probe,
      )
      expect(run.stdout, run.stderr).toContain("thread-client-ok")
      expect(run.status, run.stderr).toBe(0)
    } finally {
      removeTestRootBestEffort(work)
    }
  })

  test("#given the lazy session wake #when bundle inputs are inspected #then the carrier, the consumer and the device-service client are confined to their sidecar", async () => {
    const { mainInputs, wakeInputs } = await sharedOutputs()
    for (const suffix of [
      "/components/thread/wake/wake-runtime.ts",
      "/components/thread/wake/runtime.ts",
      "/components/thread/wake/carrier.ts",
      "/components/thread/wake/carrier-connection.ts",
      "/components/thread/wake/consumer-start.ts",
      "/components/thread/consumer/consumer.ts",
      "/components/thread/consumer/device-service-port.ts",
      "/components/thread/gateway/same-device-wake.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        wakeInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given thread_create's folder and worktree code #when bundle inputs are inspected #then it lives only in the thread client sidecar", async () => {
    const { mainInputs, threadClientInputs } = await sharedOutputs()
    for (const suffix of [
      "/components/thread/control/local-open.ts",
      "/components/thread/worktree/thread-worktree.ts",
      "/components/thread/worktree/discard-worktree.ts",
      "/components/thread/worktree/failures.ts",
      "/components/thread/worktree/worktree-rpc.ts",
      "/components/thread/worktree/remote-worktree.ts",
      "/components/thread/remote/create-folder.ts",
      "/components/thread/remote/plan-create.ts",
    ]) {
      expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(false)
      expect(threadClientInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(true)
    }
  })

  test("#given lazy session-summary recovery #when bundle inputs are inspected #then the recovery sweep is confined to its sidecar", async () => {
    const { mainInputs, telemetryRecoveryInputs } = await sharedOutputs()
    const suffix = "/components/telemetry/session-summary-recovery.ts"
    expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(false)
    expect(telemetryRecoveryInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(true)
  })

  test("#given the split extension build #when palace inputs are inspected #then the /palace and /people runtime loads only from the lazy entry", async () => {
    const { mainInputs, memoryPalaceInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/palace/runtime.ts",
      "packages/omo-senpi/src/components/memory/palace/generator.ts",
      "packages/omo-senpi/src/components/memory/palace/client-script.ts",
      "packages/omo-senpi/src/components/memory/palace/styles.ts",
      "packages/omo-senpi/src/components/memory/commands/people-runtime.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        memoryPalaceInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given the split extension build #when the palace sidecar is inspected #then it carries no runtime loader of its own", async () => {
    const { memoryPalaceInputs, memoryPalaceOutputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/palace/runtime-loader.ts",
      "packages/omo-senpi/src/components/memory/palace/command.ts",
      "packages/omo-senpi/src/components/memory/commands/people.ts",
    ]) {
      expect(
        memoryPalaceInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
    }
    expect(await readFile(memoryPalaceOutputPath, "utf8")).not.toContain("#omo-memory-palace-runtime")
  })

  test("#given the split extension build #when memory command inputs are inspected #then the slash-command handlers load only from the lazy entry", async () => {
    const { mainInputs, memoryCommandsInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/commands/runtime.ts",
      "packages/omo-senpi/src/components/memory/commands/sleeptime.ts",
      "packages/omo-senpi/src/components/memory/commands/dream.ts",
      "packages/omo-senpi/src/components/memory/commands/dream-staging.ts",
      "packages/omo-senpi/src/components/memory/commands/agreements.ts",
      "packages/omo-senpi/src/components/memory/commands/memory.ts",
      "packages/omo-senpi/src/components/memory/commands/memory-unlock.ts",
      "packages/omo-senpi/src/components/memory/commands/search.ts",
      "packages/omo-senpi/src/components/memory/commands/facts.ts",
      // A dream fire loads its conversation selection from this sidecar (keeps omo.js inside its byte budget).
      "packages/omo-senpi/src/components/memory/dream-selector.ts",
      // The maintenance pass loads runtime retention and the host sweep from this sidecar when one is due (keeps omo.js inside its byte budget).
      "packages/omo-senpi/src/components/memory/memory-retention-pass.ts",
      "packages/omo-senpi/src/components/memory/worker/run-finalization-git.ts",
      "packages/omo-senpi/src/components/memory/worker/run-reconciliation-stale-queue.ts",
      // A finalized dream or reflection run loads the archive link repair (#12642) from this sidecar (keeps omo.js inside its byte budget).
      "packages/memory-core/src/reflection/completion-links.ts",
      "packages/memory-core/src/reflection/link-removals.ts",
      "packages/memory-core/src/reflection/link-rewrite.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        memoryCommandsInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/commands/metadata.ts",
      "packages/omo-senpi/src/components/memory/commands/runtime-loader.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given the split extension build #when the memory commands sidecar is inspected #then it carries no runtime loader of its own", async () => {
    const { memoryCommandsInputs, memoryCommandsOutputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/commands/runtime-loader.ts",
      "packages/omo-senpi/src/components/memory/commands/register.ts",
    ]) {
      expect(
        memoryCommandsInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
    }
    expect(await readFile(memoryCommandsOutputPath, "utf8")).not.toContain("#omo-memory-commands-runtime")
  })

  test("#given the split extension build #when device account inputs are inspected #then the service-auth sign-in code loads only from the lazy entry", async () => {
    const { mainInputs, deviceAccountInputs } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/memory/device-session/account-source.ts",
      "packages/account-core/src/keystore.ts",
      "packages/account-core/src/session.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        deviceAccountInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
  })

  test("#given the split extension build #when device-service inputs are inspected #then the start-up bootstrap runtime loads only from its lazy entry", async () => {
    const { mainInputs, deviceServiceInputs, deviceServiceOutputPath, outputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/device-service/runtime.ts",
      "packages/omo-senpi/src/components/device-service/runner.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        deviceServiceInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    expect(
      mainInputs.some((input) =>
        toPortableBuildPath(input).endsWith("packages/omo-senpi/src/components/device-service/index.ts"),
      ),
    ).toBe(true)
    expect(await readFile(outputPath, "utf8")).toContain('import("#omo-device-service-runtime")')
    expect(await readFile(deviceServiceOutputPath, "utf8")).not.toContain("#omo-device-service-runtime")
  })

  test("#given the split extension build #when claude-code inputs are inspected #then the executable download path loads only from its lazy entry", async () => {
    const { mainInputs, claudeCodeInputs, claudeCodeOutputPath, outputPath } = await sharedOutputs()
    const acquire = "packages/omo-senpi/src/components/claude-code/acquire.ts"
    expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(acquire))).toBe(false)
    expect(claudeCodeInputs.some((input) => toPortableBuildPath(input).endsWith(acquire))).toBe(true)
    expect(
      mainInputs.some((input) =>
        toPortableBuildPath(input).endsWith("packages/omo-senpi/src/components/claude-code/executable-path.ts"),
      ),
    ).toBe(true)
    const main = await readFile(outputPath, "utf8")
    expect(main).toContain('import("#omo-claude-code-runtime")')
    expect(main).not.toContain("registry.npmjs.org")
    expect(await readFile(claudeCodeOutputPath, "utf8")).toContain("registry.npmjs.org")
  })

  test("#given the split extension build #when the main inputs are inspected #then the OpenCode model conversion is not among them", async () => {
    const { mainInputs } = await sharedOutputs()
    const suffix = "packages/omo-native/bin/lib/setup-opencode-models.js"
    expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix))).toBe(false)
  })

  test("#given the split extension build #when onboarding inputs are inspected #then the session-history scan loads only from its lazy entry", async () => {
    const { mainInputs, sessionHistoryInputs, sessionHistoryOutputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/omo-senpi/src/components/onboarding/session-history/runtime.ts",
      "packages/omo-senpi/src/components/onboarding/session-history/scan-session-history.ts",
      "packages/omo-senpi/src/components/onboarding/session-history/session-history-scanner.ts",
      "packages/omo-senpi/src/components/onboarding/session-history/transcript-parser.ts",
      "packages/omo-senpi/src/components/onboarding/session-history/digest-store.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        sessionHistoryInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    for (const suffix of [
      "packages/omo-senpi/src/components/onboarding/session-history-runtime-loader.ts",
      "packages/omo-senpi/src/components/onboarding/session-history-rpc.ts",
      "packages/omo-senpi/src/components/onboarding/session-history-tool.ts",
    ]) {
      expect(
        sessionHistoryInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
    }
    expect(await readFile(sessionHistoryOutputPath, "utf8")).not.toContain("#omo-session-history-runtime")
  })

  test("#given the split extension build #when recall inputs are inspected #then the persisted-terms store loads only from its lazy entry", async () => {
    const { mainInputs, recallStoreInputs, recallStoreOutputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/memory-core/src/recall/bm25-persist.ts",
      "packages/memory-core/src/recall/bm25-store.ts",
      "packages/memory-core/src/recall/bm25-persist-gate.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        recallStoreInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    // The store seeds and reads the ranking's own index, which it is handed; a bundled copy would be a second index.
    expect(
      recallStoreInputs.some((input) =>
        toPortableBuildPath(input).endsWith("packages/memory-core/src/recall/bm25-index.ts"),
      ),
    ).toBe(false)
    expect(await readFile(recallStoreOutputPath, "utf8")).not.toContain("#omo-recall-store-runtime")
  })

  test("#given the split extension build #when telemetry inputs are inspected #then PostHog lives only in its lazy sidecar", async () => {
    const { mainInputs, telemetryPosthogInputs, telemetryPosthogOutputPath } = await sharedOutputs()
    expect(mainInputs.some((input) => /node_modules\/posthog-(?:node|core)\//.test(toPortableBuildPath(input)))).toBe(
      false,
    )
    expect(
      telemetryPosthogInputs.some((input) => /node_modules\/posthog-node\//.test(toPortableBuildPath(input))),
    ).toBe(true)
    expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith("/telemetry/posthog-runtime.ts"))).toBe(false)
    expect(await readFile(telemetryPosthogOutputPath, "utf8")).not.toContain("#omo-telemetry-posthog-runtime")
  })

  test("#given the split telemetry build #when inputs and bytes are inspected #then OTLP and its SDKs stay outside the small main entry", async () => {
    const { mainInputs, telemetryOtlpInputs, telemetryOtlpOutputPath, outputPath } = await sharedOutputs()
    for (const pattern of [
      /node_modules\/(?:@opentelemetry|@bufbuild)\//,
      /telemetry-core\/src\/otlp-entry\.ts$/,
      /telemetry\/otlp-(?:runtime|projection)\.ts$/,
    ]) {
      expect(mainInputs.some((input) => pattern.test(toPortableBuildPath(input)))).toBe(false)
      expect(telemetryOtlpInputs.some((input) => pattern.test(toPortableBuildPath(input)))).toBe(true)
    }
    const main = await readFile(outputPath, "utf8")
    expect(main).toContain('import("#omo-telemetry-otlp-runtime")')
    // Measured, not estimated (#11431 review): origin/dev 1,422,748 B; #11431 head 0b551794 1,423,520 B (1 B under the
    // old 1_419_425 + 4_096 cap); this branch 1,423,766 B after the persisted-opt-out spool purge (node 24, bun 1.4.4,
    // linux x64). Base reset to the measurement with the standing 4,096 B headroom; bundle-size.test.ts's 1,425,000 B
    // budget stays the binding package ceiling.
    expect(Buffer.byteLength(main)).toBeLessThanOrEqual(bundleBudget.omoJsBytes)
    expect(await readFile(telemetryOtlpOutputPath, "utf8")).not.toContain("#omo-telemetry-otlp-runtime")
  })

  test("#given the split extension build #when the MCP seed lists are inspected #then they ship only as the sidecar beside omo.js", async () => {
    const { mainInputs, outputPath } = await sharedOutputs()
    const main = await readFile(outputPath, "utf8")
    expect(mainInputs.some((input) => toPortableBuildPath(input).endsWith("seed-catalogs.generated.json"))).toBe(false)
    for (const text of ["searchGitHub", "Context7-compatible library ID"]) {
      expect(main).not.toContain(text)
    }
    expect(main).not.toContain("omo-senpi builtin-mcps skipped")
    const builtinRuntime = await readFile(join(dirname(outputPath), "omo-builtin-mcps.js"), "utf8")
    expect(builtinRuntime).toContain("createBuiltinMcpsComponent")
    const sidecar = join(dirname(outputPath), MCP_SEED_CATALOGS_FILE_NAME)
    const source = await readFile(
      join(repoRoot, "packages", "omo-senpi", "src", "components", "builtin-mcps", "seed-catalogs.generated.json"),
    )
    expect(Buffer.compare(await readFile(sidecar), source)).toBe(0)
  })

  test("#given the split extension build #when sync inputs are inspected #then the Loro engine and its wasm live only in the sync sidecar", async () => {
    const { mainInputs, memorySyncInputs, memorySyncOutputPath, outputPath } = await sharedOutputs()
    for (const suffix of [
      "packages/memory-core/src/crdt/loro-runtime.ts",
      "packages/memory-core/src/sync/engine/index.ts",
    ]) {
      expect(
        mainInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(false)
      expect(
        memorySyncInputs.some((input) => toPortableBuildPath(input).endsWith(suffix)),
        suffix,
      ).toBe(true)
    }
    const wasm = await readFile(join(dirname(memorySyncOutputPath), MEMORY_SYNC_WASM_NAME))
    const source = await readFile(loroWasmSourcePath())
    expect(Buffer.compare(wasm, source)).toBe(0)
    expect(await readFile(memorySyncOutputPath, "utf8")).toContain(MEMORY_SYNC_WASM_NAME)
    expect(await readFile(outputPath, "utf8")).not.toContain(MEMORY_SYNC_WASM_NAME)
  })

  test("#given the sync sidecar build #when its output dir is listed #then every emitted asset is a declared sidecar asset", async () => {
    const { memorySyncOutputPath, computerUseOutputPath } = await sharedOutputs()
    // The computer.run QuickJS wasm is the computer-use sidecar's asset, emitted into the same dir.
    expect(await readFile(computerUseOutputPath, "utf8")).toContain(COMPUTER_RUN_WASM_NAME)
    const syncText = await readFile(memorySyncOutputPath, "utf8")
    const referenced = MEMORY_SYNC_ASSET_NAMES.filter((name) => syncText.includes(name))
    expect(referenced).toEqual([...MEMORY_SYNC_ASSET_NAMES])
    const emitted = (await readdir(dirname(memorySyncOutputPath), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && !/\.(?:m?js|json|md)$/.test(entry.name))
      .map((entry) => entry.name)
    expect(emitted.sort()).toEqual([...MEMORY_SYNC_ASSET_NAMES, COMPUTER_RUN_WASM_NAME].sort())
  })

  test(
    "#given the sync sidecar packed with npm pack #when the installed package imports #omo-memory-sync-runtime under Node #then Loro initializes from the packed wasm",
    async () => {
      const { memorySyncOutputPath } = await sharedOutputs()
      const work = await mkdtemp(join(tmpdir(), "omo-sync-sidecar-pack-"))
      try {
        const pkg = join(work, "pkg")
        await mkdir(join(pkg, "extensions"), { recursive: true })
        await cp(join(pluginRoot, "package.json"), join(pkg, "package.json"))
        await cp(memorySyncOutputPath, join(pkg, "extensions", "omo-memory-sync.js"))
        for (const asset of MEMORY_SYNC_ASSET_NAMES)
          await cp(join(dirname(memorySyncOutputPath), asset), join(pkg, "extensions", asset))
        const pack = npmPackStage(pkg, work)
        const packed = await runBoundedStage("npm pack", pack.command, pack.args, pack.options, PACKED_STAGE_CAPS.pack)
        expect(packed.status, packed.stderr).toBe(0)
        const tarball = join(work, packed.stdout.trim().split("\n").at(-1))
        const installed = join(work, "installed")
        await mkdir(installed)
        const untar = await runBoundedStage(
          "tar",
          systemTar(),
          ["-xzf", tarball, "-C", installed],
          {},
          PACKED_STAGE_CAPS.untar,
        )
        expect(untar.status, untar.stderr).toBe(0)
        const root = join(installed, "package")
        const listed = await readdir(join(root, "extensions"))
        for (const asset of MEMORY_SYNC_ASSET_NAMES) expect(listed).toContain(asset)
        const probe = join(root, "sync-probe.mjs")
        await writeFile(
          probe,
          [
            'const sidecar = await import("#omo-memory-sync-runtime")',
            'if (typeof sidecar.openDeviceSync !== "function") throw new Error("openDeviceSync missing")',
            "await sidecar.checkSyncRuntime()",
            'console.log("sync-sidecar-ok")',
          ].join("\n"),
        )
        const run = await runBoundedStage(
          "node probe",
          "node",
          [probe],
          { cwd: parse(process.cwd()).root },
          PACKED_STAGE_CAPS.probe,
        )
        expect(run.stdout, run.stderr).toContain("sync-sidecar-ok")
        expect(run.status, run.stderr).toBe(0)
      } finally {
        removeTestRootBestEffort(work)
      }
    },
    PACKED_TEST_TIMEOUT_MS,
  )

  test("#given a packaged task import map #when generated artifacts are inspected #then the main bundle resolves its task sidecar", async () => {
    const outputs = await sharedOutputs()
    const main = await readFile(outputs.outputPath, "utf8")
    const task = await readFile(outputs.taskOutputPath, "utf8")
    // The ack-gated immediate sender is loaded by the PostHog transport, which ships in the PostHog sidecar.
    const posthog = await readFile(outputs.telemetryPosthogOutputPath, "utf8")
    const manifest = JSON.parse(await readFile(join(pluginRoot, "package.json"), "utf8"))

    expect(main).toContain('import("#omo-task-runtime")')
    expect(main).toContain('import("#omo-builtin-mcps-runtime")')
    expect(main).toContain('import("#omo-memory-memfs-runtime")')
    expect(main).toContain('import("#omo-memory-palace-runtime")')
    expect(main).toContain('import("#omo-memory-commands-runtime")')
    expect(main).toContain('import("#memory-completion-links")')
    expect(main).toContain('import("#omo-device-account-runtime")')
    expect(main).toContain('import("#omo-session-history-runtime")')
    expect(main).toContain('import("#omo-recall-store-runtime")')
    expect(main).toContain('import("#memory-external-projection")')
    // The <external_projection> renderer (its legend is the marker) ships in the recall-store sidecar, not the entry.
    expect(main).not.toContain("stand for similar names")
    expect(main).toContain('import("#omo-telemetry-posthog-runtime")')
    expect(main).toContain('import("#omo-telemetry-otlp-runtime")')
    expect(main).toContain('import("#omo-thread-client-runtime")')
    expect(main).toContain('import("#omo-wake-runtime")')
    expect(main).toContain('import("#omo-telemetry-recovery-runtime")')
    expect(posthog).toContain('import("#telemetry-immediate-send")')
    expect(main).toContain('import("#omo-memory-sync-runtime")')
    const rpcImplementation = /\/sync-rpc-(?:registration|coordinator|operation|claims)\.ts$/
    expect(outputs.mainInputs.filter((input) => rpcImplementation.test(input))).toEqual([])
    expect(
      outputs.memorySyncRpcInputs
        .filter((input) => rpcImplementation.test(input))
        .map((input) => input.split("/").at(-1))
        .sort(),
    ).toEqual(["sync-rpc-claims.ts", "sync-rpc-coordinator.ts", "sync-rpc-operation.ts", "sync-rpc-registration.ts"])
    expect(main).toContain('import("#omo-feedback-runtime")')
    expect(main).toContain('import("#omo-desktop-toolkit-runtime")')
    expect(main).toContain('import("#omo-claim-receipt-runtime")')
    expect(task).toMatch(/^\/\/ omo:[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{43}/)
    expect(main).not.toContain('import("#omo-agent-toolkit-runtime")')
    expect(manifest.imports).not.toHaveProperty("#omo-agent-toolkit-runtime")
    expect(manifest.imports).toEqual({
      "#omo-task-runtime": "./extensions/omo-task.js",
      "#omo-builtin-mcps-runtime": "./extensions/omo-builtin-mcps.js",
      "#omo-computer-use-runtime": "./extensions/omo-computer-use.js",
      "#omo-memory-doctor-runtime": "./extensions/omo-memory-doctor.js",
      "#omo-memory-memfs-runtime": "./extensions/omo-memory-memfs.js",
      "#omo-memory-palace-runtime": "./extensions/omo-memory-palace.js",
      "#omo-memory-commands-runtime": "./extensions/omo-memory-commands.js",
      "#memory-completion-links": "./extensions/omo-memory-commands.js",
      "#omo-device-account-runtime": "./extensions/omo-device-account.js",
      "#omo-session-history-runtime": "./extensions/omo-session-history.js",
      "#omo-recall-store-runtime": "./extensions/omo-recall-store.js",
      "#memory-external-projection": "./extensions/omo-recall-store.js",
      "#omo-device-service-runtime": "./extensions/omo-device-service.js",
      "#omo-claude-code-runtime": "./extensions/omo-claude-code.js",
      "#omo-telemetry-posthog-runtime": "./extensions/omo-telemetry-posthog.js",
      "#omo-telemetry-otlp-runtime": "./extensions/omo-telemetry-otlp.js",
      "#omo-memory-sync-runtime": "./extensions/omo-memory-sync.js",
      "#omo-memory-sync-rpc-runtime": "./extensions/omo-memory-sync-rpc.js",
      "#omo-feedback-runtime": "./extensions/omo-feedback.js",
      "#omo-desktop-toolkit-runtime": "./extensions/omo-desktop-toolkit.js",
      "#omo-claim-receipt-runtime": "./extensions/omo-claim-receipt.js",
      "#omo-thread-client-runtime": "./extensions/omo-thread-client.js",
      "#omo-thread-session-runtime": "./extensions/omo-thread-client.js",
      "#omo-wake-runtime": "./extensions/omo-wake.js",
      "#omo-sdk-enroll-runtime": "./runtime/omo-sdk/enroll.js",
      "#omo-sdk-topics-runtime": "./runtime/omo-sdk/topics.js",
      "#omo-sdk-sign-in-runtime": "./runtime/omo-sdk/sign-in.js",
      "#omo-sdk-threads-runtime": "./runtime/omo-sdk/threads.js",
      "#omo-sdk-config-runtime": "./runtime/omo-sdk/config.js",
      "#omo-sdk-account-runtime": "./runtime/omo-sdk/account.js",
      "#omo-sdk-custody-runtime": "./runtime/omo-sdk/custody.js",
      "#omo-telemetry-recovery-runtime": "./extensions/omo-telemetry-recovery.js",
      "#telemetry-immediate-send": "./extensions/omo-telemetry-recovery.js",
      "#omo-agent-toolkit-sdk": "./runtime/agent-toolkit-sdk/sdk.js",
      "#bunshin-ts": "./runtime/bunshin-ts/sdk.js",
      "#omo-sdk": "./runtime/omo-sdk/sdk.js",
    })
  })
})
