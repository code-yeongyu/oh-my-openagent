import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createUlwLoopFeature } from "../src/features/ulw-loop.ts"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

type Tool = { description: string; execute(args: Record<string, unknown>, ctx?: { sessionID: string }): Promise<unknown> }
function fakeCtx(projectDir: string): FeatureContext {
  const client: HostClient = {
    session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null },
  }
  const data = new Map<string, unknown>()
  return {
    log: () => undefined,
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      delete: async (key: string) => { data.delete(key) },
    },
    paths: { agentDir: join(projectDir, "agent"), dataDir: join(projectDir, "data"), projectDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => undefined,
  }
}
type Registration = { hooks?: Array<{ slot: string; handler: unknown }>; tools?: Record<string, unknown> }
type Handler = (...args: unknown[]) => Promise<unknown>
async function setup(): Promise<{ tool: Tool; dir: string; reg: registrationLike }> {
  const dir = await mkdtemp(join(tmpdir(), "ulw-loop-test-"))
  const reg = await createUlwLoopFeature().init(fakeCtx(dir))
  return { tool: reg.tools?.["ulw_loop"] as Tool, dir, reg }
}
type registrationLike = Awaited<ReturnType<ReturnType<typeof createUlwLoopFeature>["init"]>>
function admissionHandler(reg: registrationLike): Handler {
  const hook = (reg as Registration).hooks?.find((h) => h.slot === "prompt.admission")
  if (!hook) throw new Error("no hook registered for slot prompt.admission")
  return hook.handler as Handler
}
// Mirrors the keyword-modes admission shape: handler(input, output) where
// output.message.parts is the mutable admitted-prompt parts array.
async function admit(
  reg: registrationLike,
  sessionID: string,
  text = "next prompt",
): Promise<Array<{ type: string; text: string; synthetic?: boolean }>> {
  const handler = admissionHandler(reg)
  const parts = [{ type: "text", text }]
  await handler({ sessionID }, { message: { role: "user", parts } })
  return parts as Array<{ type: string; text: string; synthetic?: boolean }>
}
function makeCall(tool: Tool, sessionID: string): (args: Record<string, unknown>) => Promise<Record<string, unknown>> {
  return async (args) => asRec(await tool.execute(args, { sessionID }))
}
function asRec(v: unknown): Record<string, unknown> { return v as Record<string, unknown> }
function checkpointsOf(out: Record<string, unknown>): Array<Record<string, unknown>> {
  return out["checkpoints"] as Array<Record<string, unknown>>
}

describe("createUlwLoopFeature", () => {
  test("#then it provides ulw-loop and claims the ulw_loop tool", () => {
    const feature = createUlwLoopFeature()
    expect(feature.name).toBe("ulw-loop")
    expect(feature.provides).toEqual(["ulw-loop"])
    expect(feature.claims).toEqual({ tools: ["ulw_loop"] })
  })

  describe("#given a fresh tmp project", () => {
    describe("#when start, checkpoint, steer, status and complete run for one session", () => {
      test("#then state round-trips through .omo/ulw-loop/<session>/checkpoint.json", async () => {
        const { tool, dir } = await setup()
        try {
          const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
            asRec(await tool.execute(args, { sessionID: "ses-1" }))
          const started = await call({ action: "start", objective: "ship the port" })
          expect(started["objective"]).toBe("ship the port")
          expect(started["status"]).toBe("in_progress")
          expect(checkpointsOf(started)).toEqual([])
          const file = join(dir, ".omo", "ulw-loop", "ses-1", "checkpoint.json")
          const onDisk0 = asRec(JSON.parse(await readFile(file, "utf8")) as unknown)
          expect(onDisk0["status"]).toBe("in_progress")
          const checked = await call({ action: "checkpoint", note: "tests green", evidence: "bun test" })
          expect(checkpointsOf(checked)).toHaveLength(1)
          expect(checkpointsOf(checked)[0]).toMatchObject({ note: "tests green", evidence: "bun test" })
          expect(typeof checkpointsOf(checked)[0]?.["ts"]).toBe("string")
          const steered = await call({ action: "steer", note: "prefer the small change" })
          expect(checkpointsOf(steered)).toHaveLength(2)
          expect(steered["degraded"]).toBe(true)
          expect(steered["status"]).toBe("in_progress")
          const status = await call({ action: "status" })
          expect(status["objective"]).toBe("ship the port")
          expect(checkpointsOf(status)).toHaveLength(2)
          expect(status["degraded"]).toBe(true)
          const completed = await call({ action: "complete" })
          expect(completed["status"]).toBe("complete")
          const onDisk = asRec(JSON.parse(await readFile(file, "utf8")) as unknown)
          expect(onDisk["status"]).toBe("complete")
          expect((onDisk["checkpoints"] as unknown[]).length).toBe(2)
          expect(onDisk["degraded"]).toBe(true)
          expect(typeof onDisk["updatedAt"]).toBe("string")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when complete is called before any checkpoint", () => {
      test("#then it errors naming the checkpoint requirement and the loop stays in progress", async () => {
        const { tool, dir } = await setup()
        try {
          const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
            asRec(await tool.execute(args, { sessionID: "ses-2" }))
          await call({ action: "start", objective: "no evidence yet" })
          const refused = await call({ action: "complete" })
          expect(String(refused["error"])).toContain("checkpoint")
          const status = await call({ action: "status" })
          expect(status["status"]).toBe("in_progress")
          expect(checkpointsOf(status)).toEqual([])
          const missing = asRec(await tool.execute({ action: "status" }, { sessionID: "ses-unknown" }))
          expect(missing["error"]).toBe("ulw-loop not found")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })

  describe("#given steers queued on an in-progress loop", () => {
    describe("#when a steer is persisted #then it carries kind steer and stays undelivered until admission", () => {
      test("#then checkpoint entries stay kind-less and the steer entry has no deliveredAt on disk", async () => {
        const { tool, dir } = await setup()
        try {
          const call = makeCall(tool, "ses-persist")
          await call({ action: "start", objective: "delivery probe" })
          await call({ action: "checkpoint", note: "plain checkpoint note" })
          const steered = await call({ action: "steer", note: "STEER-PERSIST-MARKER" })
          const entries = checkpointsOf(steered)
          expect(entries[0]?.["kind"]).toBeUndefined()
          expect(entries[1]?.["kind"]).toBe("steer")
          expect(entries[1]?.["deliveredAt"]).toBeUndefined()
          const file = join(dir, ".omo", "ulw-loop", "ses-persist", "checkpoint.json")
          const onDisk = asRec(JSON.parse(await readFile(file, "utf8")) as unknown)
          const diskEntries = onDisk["checkpoints"] as Array<Record<string, unknown>>
          expect(diskEntries[1]?.["kind"]).toBe("steer")
          expect("deliveredAt" in (diskEntries[1] ?? {})).toBe(false)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when prompt admission runs #then undelivered steers fold into the admitted prompt once", () => {
      test("#then the steer note is appended to parts, plain checkpoints are not, and deliveredAt is marked", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-fold")
          await call({ action: "start", objective: "fold probe" })
          await call({ action: "checkpoint", note: "CHECKPOINT-ONLY-NOTE" })
          await call({ action: "steer", note: "STEER-FOLD-MARKER do the thing" })
          const parts = await admit(reg, "ses-fold")
          expect(parts).toHaveLength(2)
          expect(parts[1]?.text).toContain("[ulw-loop steer]")
          expect(parts[1]?.text).toContain("STEER-FOLD-MARKER do the thing")
          expect(parts[1]?.text).not.toContain("CHECKPOINT-ONLY-NOTE")
          const status = await call({ action: "status" })
          const entries = checkpointsOf(status)
          expect(entries[0]?.["deliveredAt"]).toBeUndefined()
          expect(typeof entries[1]?.["deliveredAt"]).toBe("number")
          expect(entries[1]?.["deliveredAt"] as number).toBeGreaterThan(0)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })

      test("#then a second admission does not re-deliver the same steer", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-twice")
          await call({ action: "start", objective: "take-once probe" })
          await call({ action: "steer", note: "STEER-ONCE-MARKER" })
          const first = await admit(reg, "ses-twice")
          expect(first).toHaveLength(2)
          const afterFirst = checkpointsOf(await call({ action: "status" }))
          const deliveredAt = afterFirst[0]?.["deliveredAt"]
          const second = await admit(reg, "ses-twice")
          expect(second).toHaveLength(1)
          expect(second[0]?.text).toBe("next prompt")
          const afterSecond = checkpointsOf(await call({ action: "status" }))
          expect(afterSecond[0]?.["deliveredAt"]).toBe(deliveredAt)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })

      test("#then at most 3 steers deliver per admission, oldest first, the rest stay queued", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-cap")
          await call({ action: "start", objective: "cap probe" })
          await call({ action: "steer", note: "cap-one" })
          await call({ action: "steer", note: "cap-two" })
          await call({ action: "steer", note: "cap-three" })
          await call({ action: "steer", note: "cap-four" })
          const first = await admit(reg, "ses-cap")
          expect(first[1]?.text).toContain("cap-one")
          expect(first[1]?.text).toContain("cap-two")
          expect(first[1]?.text).toContain("cap-three")
          expect(first[1]?.text).not.toContain("cap-four")
          const midEntries = checkpointsOf(await call({ action: "status" }))
          expect(typeof midEntries[0]?.["deliveredAt"]).toBe("number")
          expect(midEntries[3]?.["deliveredAt"]).toBeUndefined()
          const second = await admit(reg, "ses-cap")
          expect(second).toHaveLength(2)
          expect(second[1]?.text).toContain("cap-four")
          expect(second[1]?.text).not.toContain("cap-one")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })

      test("#then a long steer note is truncated at delivery while the persisted note stays whole", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-long")
          await call({ action: "start", objective: "truncate probe" })
          const longNote = `${"L".repeat(600)}TAIL-END`
          await call({ action: "steer", note: longNote })
          const parts = await admit(reg, "ses-long")
          expect(parts[1]?.text).toContain("L".repeat(500))
          expect(parts[1]?.text).toContain("[truncated]")
          expect(parts[1]?.text).not.toContain("TAIL-END")
          const status = await call({ action: "status" })
          expect(checkpointsOf(status)[0]?.["note"]).toBe(longNote)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#given a legacy checkpoint file without kind fields", () => {
      test("#then it still parses and its entries are treated as checkpoints, never delivered as steers", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const file = join(dir, ".omo", "ulw-loop", "ses-legacy", "checkpoint.json")
          await mkdir(dirname(file), { recursive: true })
          await writeFile(
            file,
            `${JSON.stringify(
              {
                objective: "legacy loop",
                status: "in_progress",
                checkpoints: [{ ts: "2026-01-01T00:00:00.000Z", note: "LEGACY-NOTE" }],
                updatedAt: "2026-01-01T00:00:00.000Z",
                degraded: true,
              },
              null,
              2,
            )}\n`,
            "utf8",
          )
          const call = makeCall(tool, "ses-legacy")
          const status = await call({ action: "status" })
          expect(status["objective"]).toBe("legacy loop")
          const entries = checkpointsOf(status)
          expect(entries).toHaveLength(1)
          expect(entries[0]?.["note"]).toBe("LEGACY-NOTE")
          expect(entries[0]?.["kind"]).toBeUndefined()
          const parts = await admit(reg, "ses-legacy")
          expect(parts).toHaveLength(1)
          const after = checkpointsOf(await call({ action: "status" }))
          expect(after[0]?.["deliveredAt"]).toBeUndefined()
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when a loop completes with undelivered steers", () => {
      test("#then complete succeeds, the steers stay undelivered, and later admission folds nothing", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-complete-pending")
          await call({ action: "start", objective: "complete probe" })
          await call({ action: "steer", note: "STEER-COMPLETE-MARKER" })
          const completed = await call({ action: "complete" })
          expect(completed["status"]).toBe("complete")
          expect(checkpointsOf(completed)[0]?.["kind"]).toBe("steer")
          expect(checkpointsOf(completed)[0]?.["deliveredAt"]).toBeUndefined()
          const parts = await admit(reg, "ses-complete-pending")
          expect(parts).toHaveLength(1)
          const status = await call({ action: "status" })
          expect(checkpointsOf(status)[0]?.["deliveredAt"]).toBeUndefined()
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })

    describe("#when there is no active loop for the session", () => {
      test("#then steer still errors not-found and admission is a no-op", async () => {
        const { tool, dir, reg } = await setup()
        try {
          const call = makeCall(tool, "ses-no-loop")
          const steered = await call({ action: "steer", note: "orphan steer" })
          expect(steered["error"]).toBe("ulw-loop not found")
          const parts = await admit(reg, "ses-no-loop")
          expect(parts).toHaveLength(1)
          const status = await call({ action: "status" })
          expect(status["error"]).toBe("ulw-loop not found")
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    })
  })
})
