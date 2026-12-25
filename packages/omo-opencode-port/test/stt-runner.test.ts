// given / when / then
// WHATS-NOT-DONE gap 2: the shipped plugin wires a default argv-only
// sttRunner, so messenger_transcribe runs the configured sttArgv instead
// of always refusing stt_not_configured.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { allMicroFeatures } from "../src/index.ts"
import {
  createArgvSttRunner,
  createDoriMessengerFeature,
  type SttRunnerPort,
} from "../src/features/dori-messenger.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeCtx(dataDir: string, services = new Map<string, unknown>()): FeatureContext {
  return {
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: {
      session: { prompt: async () => null, promptAsync: async () => null, messages: async () => [], abort: async () => null },
    },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => {},
  }
}

type ToolDef = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
const toolCtx = { sessionID: "ses-stt", ask: async () => undefined, abort: () => {} }

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

describe("createArgvSttRunner", () => {
  test("#given a missing executable #when run #then an error result, not a throw and no fabricated transcript", async () => {
    // given
    const runner = createArgvSttRunner() as { run(argv: string[], p: string): Promise<{ stdout: string; error?: string }> }

    // when
    const result = await runner.run(["omo-stt-binary-that-does-not-exist-xyz"], "/tmp/a.ogg")

    // then
    expect(result.stdout).toBe("")
    expect(result.error).toContain("could not start")
  })

  test("#given an empty argv #when run #then an error result", async () => {
    // given
    const runner = createArgvSttRunner() as { run(argv: string[], p: string): Promise<{ stdout: string; error?: string }> }

    // when
    const result = await runner.run([], "/tmp/a.ogg")

    // then
    expect(result.error).toBeDefined()
  })
})

describe("messenger_transcribe with the default argv runner", () => {
  test("#given a fake stt script as sttArgv #when transcribe runs #then the script transcript comes back", async () => {
    // given
    const dataDir = makeTempDir("stt-runner-data-")
    const scriptPath = join(dataDir, "fake-stt.mjs")
    writeFileSync(scriptPath, "console.log('transcript-for:' + process.argv[2])\n", "utf8")
    const audioPath = join(dataDir, "voice.ogg")
    writeFileSync(audioPath, "fake audio bytes", "utf8")
    const runner: SttRunnerPort = createArgvSttRunner()
    const feature = createDoriMessengerFeature({
      sttRunner: runner,
      config: { sttArgv: [process.execPath, scriptPath, "{file}"] },
    })
    const registration = await feature.init(makeCtx(dataDir))
    const tools = registration.tools as Record<string, ToolDef>

    // when
    const transcribed = asRecord(await tools["messenger_transcribe"]?.execute({ filePath: audioPath }, toolCtx))

    // then
    expect(transcribed["ok"]).toBe(true)
    expect(String(transcribed["transcript"] ?? "")).toContain(`transcript-for:${audioPath}`)
  })

  test("#given the shipped feature list #when messenger initializes #then status reports an stt runner present", async () => {
    // given
    const dataDir = makeTempDir("stt-shipped-data-")
    const feature = allMicroFeatures().find((entry) => entry.name === "dori-messenger")
    expect(feature).toBeDefined()

    // when
    const registration = await feature?.init(makeCtx(dataDir))
    const tools = registration?.tools as Record<string, ToolDef> | undefined
    const status = asRecord(await tools?.["messenger_status"]?.execute({}, toolCtx))

    // then
    expect(status["sttRunnerPresent"]).toBe(true)
  })
})
