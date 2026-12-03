import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { OmoMemorySettingsSchema } from "@oh-my-opencode/omo-config-core"
import { readOptionalProjection } from "@oh-my-opencode/memory-core"

import { createMemoryPromptHandler } from "./prompt"
import { projectionLimits } from "./projection-limits"
import { PROJECTION_PIN_ENTRY_TYPE } from "./projection-pin"
import { createMemoryTools } from "./tools"
import { IDENTITY, compactedBranch, eventContext, fixture } from "./prompt.test-support"

test("preview and live prompts use the configured optional locators without losing the late notice", async () => {
  const { repo, context } = await fixture()
  const path = "system/optional/handbook.md"
  const shortPath = "system/optional/tip.md"
  await mkdir(join(repo.dir, "system/optional"), { recursive: true })
  const body = "Optional body.\n".repeat(25).trimEnd()
  await writeFile(join(repo.dir, path), `---\ndescription: Operational handbook\n---\n${body}\n`)
  await writeFile(join(repo.dir, shortPath), "---\ndescription: Tip\n---\nShort inline tip.")
  const { sha } = await repo.commitWrite([path, shortPath], "add optional notes", { agentId: IDENTITY, authorName: "Prompt Agent" })
  const settings = OmoMemorySettingsSchema.parse({ projection: { optional_system_max_bytes: 1 } })
  const branch = [...compactedBranch(3)]
  let bound = context
  const makeHandler = () =>
    createMemoryPromptHandler({
      resolveContext: () => bound,
      createRepo: () => repo,
      resolveProjectionLimits: (identity) => projectionLimits(settings, identity),
      recordPin: (data) => branch.push({ type: "custom", customType: PROJECTION_PIN_ENTRY_TYPE, data }),
    })
  const handler = makeHandler()
  await handler.prebuild(context)
  const event = {
    type: "before_agent_start",
    systemPrompt: "BASE PROMPT",
    systemPromptOptions: { selectedTools: ["memory"] },
  }
  const ctx = eventContext("session-1", branch)
  const preview = await handler({ ...event, preview: true }, ctx)
  const [, name, json] = preview?.systemPrompt?.match(/Call (\w+) with <memory_read>(.*?)<\/memory_read>/) ?? []
  if (!name || !json) throw new Error("missing callable projection reference")
  const params = JSON.parse(json)
  const readWith = (owner: typeof handler, toolCtx: unknown, args = params) => {
    const tool = createMemoryTools(() => context, { readProjection: owner.readProjection })
      .find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`unregistered projection tool: ${name}`)
    return tool.execute("read", args, undefined, undefined, toolCtx)
  }
  expect((await readWith(handler, ctx)).isError).toBe(true)
  const live = await handler(event, ctx)

  expect(live?.systemPrompt).toContain(`$MEMORY_DIR/${path}`)
  expect(live?.systemPrompt).not.toContain("Optional body.")
  expect(live?.systemPrompt).toContain("Short inline tip.")
  const shortRef = createHash("sha256").update(JSON.stringify([IDENTITY, sha, shortPath])).digest("hex")
  expect(await readOptionalProjection(repo, sha, Date.now(), shortRef)).toBe("Short inline tip.")
  expect((await readWith(handler, ctx, { ...params, file_path: shortRef })).isError).toBe(true)
  expect(live?.systemPrompt).toContain("Operational handbook")
  expect(preview?.systemPrompt).toBe(live?.systemPrompt)
  expect(live?.message?.customType).toBe("omo-memory:notice")
  expect(live?.message?.content).toContain("3 earlier messages were compacted out")
  expect(live?.systemPrompt).not.toContain("3 earlier messages were compacted out")
  await writeFile(join(repo.dir, path), "---\ndescription: New\n---\nLater commit\n")
  await repo.commitWrite([path], "advance HEAD", { agentId: IDENTITY, authorName: "Prompt Agent" })
  await writeFile(join(repo.dir, path), "dirty file")
  const restarted = makeHandler()
  for (const owner of [handler, restarted]) {
    const result = await readWith(owner, ctx)
    expect(result.isError).not.toBe(true)
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(body) })
  }
  expect((await readWith(restarted, eventContext("other-session", branch))).isError).toBe(true)
  for (const file_path of [path, "system/persona.md", "0".repeat(64)]) {
    expect((await readWith(restarted, ctx, { ...params, file_path })).isError).toBe(true)
  }
  bound = { ...context, identity: "other-agent" }
  expect((await readWith(restarted, ctx)).isError).toBe(true)
  bound = { ...context, binding: { ...context.binding, repoPathHash: "other-repo" } }
  expect((await readWith(restarted, ctx)).isError).toBe(true)
  bound = context
  const withoutReader = await restarted({ ...event, systemPromptOptions: { selectedTools: ["read"] } }, ctx)
  expect(withoutReader?.systemPrompt).toContain("Optional body.")
  expect((await readWith(makeHandler(), ctx)).isError).toBe(true)
  // A live handler whose last turn advertised the ref cannot assume the current branch did.
  await handler(event, ctx)
  expect((await readWith(makeHandler(), ctx)).isError).not.toBe(true)
}, 30_000)

test("a live prompt keeps the body inline if its advertised pin never reaches the session branch", async () => {
  const { repo, context } = await fixture()
  const path = "system/optional/handbook.md"
  const body = "Optional handbook.\n".repeat(30).trimEnd()
  await mkdir(join(repo.dir, "system/optional"), { recursive: true })
  await writeFile(join(repo.dir, path), `---\ndescription: Handbook\n---\n${body}\n`)
  await repo.commitWrite([path], "add handbook", { agentId: IDENTITY, authorName: "Prompt Agent" })
  const settings = OmoMemorySettingsSchema.parse({ projection: { optional_system_max_bytes: 1 } })
  for (const recordPin of [undefined, () => {}, () => { throw new Error("session is read-only") }]) {
    const handler = createMemoryPromptHandler({
      resolveContext: () => context,
      createRepo: () => repo,
      resolveProjectionLimits: (id) => projectionLimits(settings, id),
      ...(recordPin && { recordPin }),
    })
    const result = await handler(
      { type: "before_agent_start", systemPrompt: "BASE", systemPromptOptions: { selectedTools: ["memory"] } },
      eventContext("read-only-session", []),
    )
    expect(result?.systemPrompt).toContain(body)
    expect(result?.systemPrompt).not.toContain("<memory_read>")
  }
})

test.each(["deselect with throwing clear", "disable with dropped clear"] as const)(
  "after a successful fold: %s",
  async (transition) => {
    const persona = "Keep this mandatory persona."
    const { repo, context } = await fixture(persona)
    const path = "system/optional/topic.md"
    const body = "Optional topic detail. ".repeat(30).trimEnd()
    await mkdir(join(repo.dir, "system/optional"), { recursive: true })
    await writeFile(join(repo.dir, path), `---\ndescription: Topic\n---\n${body}\n`)
    await repo.commitWrite([path], "add topic", { agentId: IDENTITY, authorName: "Prompt Agent" })
    const settings = OmoMemorySettingsSchema.parse({ projection: { optional_system_max_bytes: 1 } })
    const branch: unknown[] = []
    const ctx = eventContext("transition", branch)
    let writable = true
    const makeHandler = () => createMemoryPromptHandler({
      resolveContext: () => context,
      createRepo: () => repo,
      resolveProjectionLimits: (id) => projectionLimits(settings, id),
      recordPin: (data) => {
        if (writable) branch.push({ type: "custom", customType: PROJECTION_PIN_ENTRY_TYPE, data })
        else if (transition === "deselect with throwing clear") throw new Error("branch is read-only")
      },
    })
    const handler = makeHandler()
    const turn = (selectedTools: string[]) =>
      handler({ type: "before_agent_start", systemPrompt: "BASE", systemPromptOptions: { selectedTools } }, ctx)
    const first = await turn(["memory"])
    const json = first?.systemPrompt?.match(/Call memory with <memory_read>(.*?)<\/memory_read>/)?.[1]
    if (!json) throw new Error("first turn did not advertise a read")
    const args = JSON.parse(json)
    const read = (owner: typeof handler) =>
      createMemoryTools(() => context, { readProjection: owner.readProjection })[0].execute("read", args, undefined, undefined, ctx)
    expect((await read(makeHandler())).content[0]).toMatchObject({ text: expect.stringContaining(body) })

    writable = false
    const disabled = transition === "disable with dropped clear"
    if (disabled) settings.agents[IDENTITY] = { projection: { optional_system_max_bytes: 0 } }
    const second = await turn(disabled ? ["memory"] : ["read"])
    expect(second?.systemPrompt).toContain(persona)
    expect(second?.systemPrompt).toContain(body)
    expect(second?.systemPrompt).not.toContain("<memory_read>")
    if (disabled) expect((await read(makeHandler())).isError).toBe(true)
  },
)
