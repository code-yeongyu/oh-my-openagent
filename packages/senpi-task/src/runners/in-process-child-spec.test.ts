import { afterEach, describe, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { InProcessRunner, RunnerError } from "./in-process"
import { baseSpec, createFakeSession, makeTool, tmpSessionDirs } from "./in-process-child-spec.test-support"
import type { CreateAgentSessionOptions } from "./in-process-child-spec.test-support"
import type { ChildSession, ChildSpec } from "./in-process"
import { useOwnedAgentDir } from "../store/__fixtures__/owned-agent-dir"

useOwnedAgentDir()

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason)
}
afterEach(() => {
  unhandled.length = 0
  while (tmpSessionDirs.length > 0) rmSync(tmpSessionDirs.pop() ?? "", { recursive: true, force: true })
})

test("#given handle construction touches a broken subscription #when start is called #then the created session is disposed before start rejects", async () => {
  const fake = createFakeSession()
  const broken: ChildSession = {
    ...fake.session,
    subscribe: () => {
      throw new Error("subscribe failed")
    },
  }
  const runner = new InProcessRunner({ createSession: async () => broken })

  await expect(runner.start(baseSpec())).rejects.toThrow("subscribe failed")
  expect(fake.disposeCount).toBe(1)
})

describe("InProcessRunner completion policy", () => {
  test('#given a spec with completion "turn" #when the child settles with no assistant output #then start passes the policy through and the handle completes', async () => {
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })
    const handle = await runner.start(baseSpec({ completion: "turn" }))

    fake.resolvePrompt()

    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "" })
  })

  test('#given a spec with completion "turn" #when the child settles with no assistant output #then resume passes the policy through and the handle completes', async () => {
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })
    const spec = baseSpec({ completion: "turn" })
    const sessionPath = join(spec.sessionDir, "child.jsonl")
    writeFileSync(
      sessionPath,
      JSON.stringify({ type: "session", version: 3, id: fake.session.sessionId, cwd: spec.cwd }) + "\n",
    )

    const handle = await runner.resume(spec, sessionPath)

    expect(await handle.waitForIdle()).toEqual({ status: "completed", finalResponse: "" })
    expect(fake.promptCalls).toBe(0)
  })
})

describe("InProcessRunner thinking level", () => {
  test("#given a spec carrying a thinking level #when the child session is created #then the level reaches the senpi session options", async () => {
    // given
    let captured: CreateAgentSessionOptions | undefined
    const fake = createFakeSession()
    const runner = new InProcessRunner({
      createSession: async (options) => {
        captured = options
        return fake.session
      },
    })

    // when
    const handle = await runner.start(baseSpec({ thinkingLevel: "xhigh" }))
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    expect(captured?.thinkingLevel).toBe("xhigh")
  })

  test("#given a spec without a thinking level #when the child session is created #then no level is forced so senpi keeps its default", async () => {
    // given
    let captured: CreateAgentSessionOptions | undefined
    const fake = createFakeSession()
    const runner = new InProcessRunner({
      createSession: async (options) => {
        captured = options
        return fake.session
      },
    })

    // when
    const handle = await runner.start(baseSpec())
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    expect(captured?.thinkingLevel).toBeUndefined()
  })
})

describe("InProcessRunner child system prompt", () => {
  test("#given a spec carrying a system prompt #when the child session is created #then the minimal loader returns it in place of the default", async () => {
    // given
    let captured: CreateAgentSessionOptions | undefined
    const fake = createFakeSession()
    const runner = new InProcessRunner({
      createSession: async (options) => {
        captured = options
        return fake.session
      },
    })

    // when
    const handle = await runner.start(baseSpec({ systemPrompt: "# Kibitzer\n\nYou judge turns." }))
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    await captured?.resourceLoader?.reload()
    expect(captured?.resourceLoader?.getSystemPrompt()).toBe("# Kibitzer\n\nYou judge turns.")
  })

  test("#given a spec without a system prompt #when the child session is created #then the minimal loader keeps returning none", async () => {
    // given
    let captured: CreateAgentSessionOptions | undefined
    const fake = createFakeSession()
    const runner = new InProcessRunner({
      createSession: async (options) => {
        captured = options
        return fake.session
      },
    })

    // when
    const handle = await runner.start(baseSpec())
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    expect(captured?.resourceLoader?.getSystemPrompt()).toBeUndefined()
  })
})

describe("InProcessRunner prompt envelope", () => {
  function firstDifference(left: Buffer, right: Buffer) {
    let offset = 0
    while (offset < left.length && offset < right.length && left[offset] === right[offset]) offset++
    return offset
  }

  const deliver = async (overrides: Partial<ChildSpec>) => {
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })
    const spec = baseSpec(overrides)
    const handle = await runner.start(spec)
    fake.resolvePrompt()
    await handle.waitForIdle()
    expect(fake.promptTexts).toHaveLength(1)
    return { text: fake.promptTexts[0] ?? "", spec }
  }

  test("#given sibling children #when their initial prompts are delivered #then shared instructions precede every per-run difference", async () => {
    // Prompt-byte contract: moving ancestry ahead of shared instructions breaks provider prefix reuse.
    const instructions = "  instruções\n共有の指示  "
    const common = {
      agentType: "worker",
      instructions,
      taskId: "task-alpha",
      parentSessionId: "parent-alpha",
      rootSessionId: "root-alpha",
      depth: 2,
      prompt: "request-alpha",
    }
    const variants: { changes: Partial<ChildSpec>; original: string }[] = [
      { changes: { taskId: "task-beta" }, original: common.taskId },
      { changes: { parentSessionId: "parent-beta" }, original: common.parentSessionId },
      { changes: { rootSessionId: "root-beta" }, original: common.rootSessionId },
      { changes: { depth: 3 }, original: String(common.depth) },
      { changes: { prompt: "request-beta" }, original: common.prompt },
      {
        changes: {
          taskId: "task-beta",
          parentSessionId: "parent-beta",
          rootSessionId: "root-beta",
          depth: 3,
          prompt: "request-beta",
        },
        original: common.taskId,
      },
    ]
    const assertOwnData = ({ text, spec }: Awaited<ReturnType<typeof deliver>>) => {
      for (const value of [spec.taskId, spec.parentSessionId, spec.rootSessionId, String(spec.depth), spec.prompt]) {
        expect(text.split(value)).toHaveLength(2)
      }
    }
    const first = await deliver(common)
    assertOwnData(first)
    expect(first.text).toContain(common.agentType)
    expect(first.text.indexOf(instructions.trim())).toBeGreaterThanOrEqual(0)
    expect(first.text).not.toContain(instructions)
    const instructionEnd = Buffer.byteLength(
      first.text.slice(0, first.text.indexOf(instructions.trim()) + instructions.trim().length),
    )

    const left = Buffer.from(first.text)
    for (const variant of variants) {
      const sibling = await deliver({ ...common, ...variant.changes })
      const offset = firstDifference(left, Buffer.from(sibling.text))
      expect(offset).toBeGreaterThan(instructionEnd)
      const fieldStart = left.indexOf(variant.original)
      expect(fieldStart).toBeGreaterThanOrEqual(0)
      expect(offset).toBeGreaterThanOrEqual(fieldStart)
      expect(offset).toBeLessThan(fieldStart + Buffer.byteLength(variant.original))
      assertOwnData(sibling)
    }

    const differentInstructions = await deliver({ ...common, instructions: "different instructions" })
    const differentAgent = await deliver({ ...common, agentType: "another-agent" })
    expect(differentInstructions.text).toContain("different instructions")
    expect(differentInstructions.text).not.toContain(instructions.trim())
    expect(firstDifference(left, Buffer.from(differentInstructions.text))).toBe(left.indexOf(instructions.trim()))
    expect(differentAgent.text).toContain("another-agent")
    expect(firstDifference(left, Buffer.from(differentAgent.text))).toBe(left.indexOf(common.agentType))
  })

  test("#given omitted or blank instructions #when the child starts #then the same envelope is delivered", async () => {
    const agentType = "no-instructions-agent"
    const blank = await deliver({ agentType, instructions: " \n\t " })
    const omitted = await deliver({ agentType })
    expect(blank.text).toBe(omitted.text)
    // Without an instruction block, the first per-run field follows the identity directly.
    const lines = omitted.text.split("\n")
    expect(lines[0]).toContain(agentType)
    expect(lines[1]).toContain(omitted.spec.taskId)
  })

  test("#given siblings with different policies #when they start #then rules and grants stay scoped to each child", async () => {
    const sessions = [createFakeSession(), createFakeSession()]
    const options: CreateAgentSessionOptions[] = []
    const runner = new InProcessRunner({
      createSession: async (created) => {
        const child = sessions[options.length]
        if (!child) throw new Error("Unexpected extra child session")
        options.push(created)
        return child.session
      },
    })
    const first = await runner.start(
      baseSpec({
        taskId: "policy-first",
        rules: false,
        toolAllowlist: ["read", "bash"],
        toolDenylist: ["grep"],
      }),
    )
    const second = await runner.start(
      baseSpec({
        taskId: "policy-second",
        promptEnvelope: "bare",
        toolAllowlist: ["read", "grep"],
        toolDenylist: ["bash"],
      }),
    )
    for (const child of sessions) child.resolvePrompt()
    await Promise.all([first.waitForIdle(), second.waitForIdle()])
    expect(options[0]?.tools).toEqual(["read", "bash"])
    expect(options[0]?.excludeTools).toEqual(["grep"])
    expect(options[1]?.tools).toEqual(["read", "grep"])
    expect(options[1]?.excludeTools).toEqual(["bash"])
    await Promise.all(options.map((created) => created.resourceLoader?.reload()))
    expect(
      options.map((created) => created.resourceLoader?.getExtensions().runtime.flagValues.get("pi-rules-disabled")),
    ).toEqual([true, false])
    expect(sessions[1]?.promptTexts).toEqual(["do the work"])
  })

  test("#given a bare envelope #when the child starts #then the spec prompt is delivered verbatim with no ancestry wrapper", async () => {
    // given
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })
    const prompt = "<kibitzer-input>\ncandidates and transcript only\n</kibitzer-input>"

    // when
    const handle = await runner.start(baseSpec({ prompt, promptEnvelope: "bare" }))
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    expect(fake.promptTexts).toEqual([prompt])
  })

  test("#given no envelope #when the child starts #then the subagent ancestry lines wrap the prompt", async () => {
    // given
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })

    // when
    const handle = await runner.start(baseSpec({ prompt: "do the work" }))
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    expect(fake.promptTexts).toHaveLength(1)
    const prompt = fake.promptTexts[0] ?? ""
    expect(prompt).toContain("Task id: task-1")
    expect(prompt).toContain("Task:\ndo the work")
  })

  test("#given an explicit subagent envelope #when the child starts #then the ancestry wrapper applies exactly like the default", async () => {
    // given
    const fake = createFakeSession()
    const runner = new InProcessRunner({ createSession: async () => fake.session })

    // when
    const handle = await runner.start(baseSpec({ prompt: "do the work", promptEnvelope: "subagent" }))
    fake.resolvePrompt()
    await handle.waitForIdle()

    // then
    const prompt = fake.promptTexts[0] ?? ""
    expect(prompt).toContain("Task:\ndo the work")
  })
})
