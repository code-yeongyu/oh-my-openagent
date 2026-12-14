import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { GitMemoryRepo, type GitCommitAuthor } from "../git"
import { parseMemoryFile } from "../memfs/frontmatter"
import { MAX_DESCRIPTION_LENGTH } from "../memfs/frontmatter-validation"
import { runMemoryApplyPatch } from "./memory-apply-patch"
import { runMemoryTool, type MemoryToolLock, type MemoryToolParams } from "./memory"
import { MemoryToolError } from "./tool-errors"
import { removeTree } from "../../../../test-support/remove-tree"

const AUTHOR: GitCommitAuthor = {
  agentId: "agent-description-rules",
  authorName: "Description Rules Agent",
  authorEmail: "rules@example.com",
}
const LEAKED =
  'STANDING RULE: verify identity</description> <parameter name="file_text"># Body that belongs in file_text'
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

if (process.platform === "win32") setDefaultTimeout(30000)

async function fixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-description-rules-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: AUTHOR.agentId })
  await repo.init({ authorName: AUTHOR.authorName })
  const lock: MemoryToolLock = async (_domain, operation) => operation()
  return { repo, lock }
}

async function run(setup: Awaited<ReturnType<typeof fixture>>, params: Omit<MemoryToolParams, "author">) {
  return runMemoryTool({ repo: setup.repo, lock: setup.lock, params: { ...params, author: AUTHOR } })
}

async function patch(setup: Awaited<ReturnType<typeof fixture>>, reason: string, input: string) {
  return runMemoryApplyPatch({ repo: setup.repo, lock: setup.lock, params: { reason, input, author: AUTHOR } })
}

async function frontmatterAsSkillLoaderSees(repo: GitMemoryRepo, path: string): Promise<Record<string, unknown>> {
  const content = await readFile(join(repo.dir, path), "utf8")
  return parseYaml(content.slice(4, content.indexOf("\n---", 4))) as Record<string, unknown>
}

describe("memory tool description rules", () => {
  it("#given a description containing tool-call scaffolding #when create runs #then it is rejected as a malformed call and nothing is committed", async () => {
    // #given
    const setup = await fixture()
    const head = await setup.repo.head()

    // #when
    const attempt = run(setup, {
      command: "create",
      reason: "leak",
      file_path: "reference/leak.md",
      description: LEAKED,
      file_text: "",
    })

    // #then
    await expect(attempt).rejects.toBeInstanceOf(MemoryToolError)
    await expect(attempt).rejects.toThrow(/create: .*<\/description>.*malformed/s)
    expect(await setup.repo.head()).toBe(head)
  })

  it("#given a create whose file_text leaked into description #when it runs #then the intended description and body are written and the model is told", async () => {
    // #given
    const setup = await fixture()
    const body = `# Deploy notes\n\n${"- a line of the note\n".repeat(120)}`
    const description = `One-line summary of the note</description>\n<parameter name="file_text">${body}`

    // #when
    const result = await run(setup, {
      command: "create",
      reason: "leaked",
      file_path: "reference/deploy.md",
      description,
    })

    // #then
    const written = parseMemoryFile(await readFile(join(setup.repo.dir, "reference/deploy.md"), "utf8"))
    expect(written.frontmatter.description).toBe("One-line summary of the note")
    expect(written.body).toContain("# Deploy notes")
    expect(written.body).not.toContain("<parameter")
    expect(result.commit?.affectedPaths).toEqual(["reference/deploy.md"])
    expect(result.message).toContain("'file_text' arrived inside 'description'")
  })

  it("#given a leaked body over the length limit while file_text was also sent #when create runs #then the scaffolding is named, not the length", async () => {
    // #given
    const setup = await fixture()
    const description = `Summary</description>\n<parameter name="file_text">${"x".repeat(MAX_DESCRIPTION_LENGTH * 3)}`

    // #when
    const attempt = run(setup, {
      command: "create",
      reason: "ambiguous",
      file_path: "reference/a.md",
      description,
      file_text: "other body",
    })

    // #then
    await expect(attempt).rejects.toThrow(/create: 'description' contains tool-call scaffolding/)
  })

  it("#given scaffolding naming an argument the memory tool does not have #when create runs #then it is refused as malformed", async () => {
    // #given
    const setup = await fixture()
    const description = 'Summary</description>\n<parameter name="body"># Body'

    // #when
    const attempt = run(setup, { command: "create", reason: "unknown", file_path: "reference/a.md", description })

    // #then
    await expect(attempt).rejects.toThrow(/malformed/)
  })

  it("#given a description over the skill loader limit #when update_description runs #then the limit is named", async () => {
    // #given
    const setup = await fixture()
    await run(setup, {
      command: "create",
      reason: "seed",
      file_path: "reference/long.md",
      description: "Short",
      file_text: "body",
    })

    // #when
    const attempt = run(setup, {
      command: "update_description",
      reason: "grow",
      file_path: "reference/long.md",
      description: "x".repeat(MAX_DESCRIPTION_LENGTH + 1),
    })

    // #then
    await expect(attempt).rejects.toThrow(new RegExp(`update_description: .*${MAX_DESCRIPTION_LENGTH}`))
  })

  it("#given a description with an unquoted ': ' #when create runs #then the committed file is valid YAML for the skill loader", async () => {
    // #given
    const setup = await fixture()
    const description = "Use when shipping. Always run the chain by default: verify, merge"

    // #when
    await run(setup, {
      command: "create",
      reason: "skill",
      file_path: "skills/ship/SKILL.md",
      description,
      file_text: "# Ship\n",
    })

    // #then
    expect(await frontmatterAsSkillLoaderSees(setup.repo, "skills/ship/SKILL.md")).toEqual({ description })
  })

  it("#given a SKILL.md with name and version #when its body is edited through str_replace #then name and version survive", async () => {
    // #given
    const setup = await fixture()
    const content = "---\nname: ship\ndescription: Use when shipping\nversion: 0.2.0\n---\n# Ship\nold step\n"
    await patch(
      setup,
      "seed skill",
      `*** Begin Patch\n*** Add File: skills/ship/SKILL.md\n${content
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n")}\n*** End Patch`,
    )

    // #when
    await run(setup, {
      command: "str_replace",
      reason: "edit",
      file_path: "skills/ship/SKILL.md",
      old_string: "old step",
      new_string: "new step",
    })

    // #then
    expect(await frontmatterAsSkillLoaderSees(setup.repo, "skills/ship/SKILL.md")).toEqual({
      description: "Use when shipping",
      name: "ship",
      version: "0.2.0",
    })
    expect(parseMemoryFile(await readFile(join(setup.repo.dir, "skills/ship/SKILL.md"), "utf8")).body).toContain(
      "new step",
    )
  })

  it("#given an apply_patch update that rewrites the description with an unquoted ': ' #when applied #then the written frontmatter is normalized", async () => {
    // #given
    const setup = await fixture()
    await run(setup, {
      command: "create",
      reason: "seed",
      file_path: "reference/notes.md",
      description: "Notes",
      file_text: "body",
    })

    // #when
    await patch(
      setup,
      "retitle",
      "*** Begin Patch\n*** Update File: reference/notes.md\n@@\n-description: Notes\n+description: Notes by default: verify\n*** End Patch",
    )

    // #then
    expect(await frontmatterAsSkillLoaderSees(setup.repo, "reference/notes.md")).toEqual({
      description: "Notes by default: verify",
    })
  })

  it("#given an apply_patch update whose description carries scaffolding #when applied #then it is rejected", async () => {
    // #given
    const setup = await fixture()
    await run(setup, {
      command: "create",
      reason: "seed",
      file_path: "reference/notes.md",
      description: "Notes",
      file_text: "body",
    })

    // #when
    const attempt = patch(
      setup,
      "leak",
      `*** Begin Patch\n*** Update File: reference/notes.md\n@@\n-description: Notes\n+description: ${LEAKED}\n*** End Patch`,
    )

    // #then
    await expect(attempt).rejects.toThrow(/malformed/)
  })
})

function addedFile(path: string, lines: readonly string[]): string {
  return ["*** Begin Patch", `*** Add File: ${path}`, ...lines.map((line) => `+${line}`), "*** End Patch"].join("\n")
}

function updatedLine(path: string, from: string, to: string): string {
  return ["*** Begin Patch", `*** Update File: ${path}`, "@@", `-${from}`, `+${to}`, "*** End Patch"].join("\n")
}

function livePatch(setup: Awaited<ReturnType<typeof fixture>>, reason: string, input: string) {
  return run(setup, { command: "apply_patch", reason, input })
}

describe("live memory apply_patch description policy", () => {
  for (const [label, added, expected] of [
    ["1025 characters", `description: ${"a".repeat(MAX_DESCRIPTION_LENGTH + 1)}`, /exceeds 1024 characters \(1025\)/],
    ["tool-call scaffolding", `description: "summary</description>"`, /tool-call scaffolding/],
    ["an explicit blank", "description: ", /'description' must not be empty/],
    ["an explicitly empty quoted value", 'description: ""', /'description' must not be empty/],
  ] as const) {
    for (const route of ["memory", "memory_apply_patch"] as const) {
      it(`#given ${route} adds a new file with ${label} description #when applied #then it is refused before any mutation`, async () => {
        // #given
        const setup = await fixture()
        const head = await setup.repo.head()
        const input = addedFile("system/refused.md", ["---", added, "---", "body"])

        // #when
        const attempt = route === "memory" ? livePatch(setup, "add", input) : patch(setup, "add", input)

        // #then
        await expect(attempt).rejects.toThrow(expected)
        expect(await setup.repo.head()).toBe(head)
        expect(await setup.repo.status()).toBe("")
        expect(await setup.repo.lsTree()).toEqual([])
      })
    }
  }

  it("#given a blank description behind a malformed earlier header key #when added #then the blank is still refused", async () => {
    for (const route of ["memory", "memory_apply_patch"] as const) {
      // #given
      const setup = await fixture()
      const input = addedFile("system/refused.md", ["---", "aliases: not-json", "description: ", "---", "body"])

      // #when
      const attempt = route === "memory" ? livePatch(setup, "add", input) : patch(setup, "add", input)

      // #then
      await expect(attempt).rejects.toThrow(/'description' must not be empty/)
      expect(await setup.repo.lsTree()).toEqual([])
    }
  })

  it("#given a header with a genuine parser error and a valid description #when added #then it is refused rather than synthesized", async () => {
    for (const route of ["memory", "memory_apply_patch"] as const) {
      // #given
      const setup = await fixture()
      const head = await setup.repo.head()
      const input = addedFile("system/refused.md", ["---", "aliases: not-json", "description: Valid", "---", "body"])

      // #when
      const attempt = route === "memory" ? livePatch(setup, "add", input) : patch(setup, "add", input)

      // #then
      await expect(attempt).rejects.toThrow(/aliases/)
      expect(await setup.repo.head()).toBe(head)
      expect(await setup.repo.lsTree()).toEqual([])
    }
  })

  it("#given duplicate description keys #when added #then the parser's last value decides and an explicit blank is refused", async () => {
    for (const route of ["memory", "memory_apply_patch"] as const) {
      // #given
      const blankLast = await fixture()
      const blankLastHead = await blankLast.repo.head()
      const blankLastInput = addedFile("system/duplicate.md", [
        "---",
        "description: First",
        "description: ",
        "---",
        "body",
      ])

      // #when
      const blankLastAttempt =
        route === "memory" ? livePatch(blankLast, "add", blankLastInput) : patch(blankLast, "add", blankLastInput)

      // #then
      await expect(blankLastAttempt).rejects.toThrow(/'description' must not be empty/)
      expect(await blankLast.repo.head()).toBe(blankLastHead)
      expect(await blankLast.repo.lsTree()).toEqual([])

      // #given
      const blankFirst = await fixture()
      const blankFirstInput = addedFile("system/duplicate.md", [
        "---",
        "description: ",
        "description: Last",
        "---",
        "body",
      ])

      // #when
      await (route === "memory"
        ? livePatch(blankFirst, "add", blankFirstInput)
        : patch(blankFirst, "add", blankFirstInput))

      // #then
      expect(parseMemoryFile(await blankFirst.repo.show("HEAD", "system/duplicate.md")).frontmatter.description).toBe(
        "Last",
      )
    }
  })

  it("#given a --- Intro --- rule #when the live route adds it #then it is body text and the description is synthesized", async () => {
    // #given
    const setup = await fixture()

    // #when
    await livePatch(setup, "add rule", addedFile("system/intro.md", ["--- Intro ---", "rule text", "---", "body"]))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/intro.md"))
    expect(parsed.frontmatter.description).toBe("Memory block system/intro")
    expect(parsed.body).toContain("--- Intro ---")
  })

  it("#given a header-only stub without a description key #when the live route adds it #then the synthesized description is preserved", async () => {
    // #given
    const setup = await fixture()

    // #when
    await livePatch(setup, "add stub", addedFile("system/stub-no-description.md", ["---", "name: example", "---"]))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/stub-no-description.md"))
    expect(parsed.frontmatter.description).toBe("Memory block system/stub-no-description")
    expect(parsed.body).toContain("name: example")
  })

  it("#given the live route adds a 1024-character description #when applied #then it commits unchanged", async () => {
    // #given
    const setup = await fixture()
    const description = "a".repeat(MAX_DESCRIPTION_LENGTH)

    // #when
    await livePatch(setup, "add", addedFile("system/limit.md", ["---", `description: ${description}`, "---", "body"]))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/limit.md"))
    expect(parsed.frontmatter.description).toBe(description)
  })

  it("#given plain Markdown with no header #when the live route adds it #then the synthesized description and body are preserved", async () => {
    // #given
    const setup = await fixture()

    // #when
    await livePatch(setup, "add contact", addedFile("system/contact.md", ["Sarah: cofounder"]))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/contact.md"))
    expect(parsed.frontmatter.description).toBe("Memory block system/contact")
    expect(parsed.body).toBe("Sarah: cofounder")
  })

  it("#given an ambiguous --- block that is body text #when the live route adds it #then no-header synthesis is preserved", async () => {
    // #given
    const setup = await fixture()
    const raw = "---\nA note that is not frontmatter\n---\nbody text"

    // #when
    await livePatch(setup, "add overview", addedFile("system/ambiguous.md", raw.split("\n")))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/ambiguous.md"))
    expect(parsed.frontmatter.description).toBe("Memory block system/ambiguous")
    expect(parsed.body).toBe(raw)
  })

  it("#given a header-only stub and an example carrying an inner header #when the live route adds them #then both keep their content", async () => {
    // #given
    const setup = await fixture()

    // #when
    await livePatch(setup, "add stub", addedFile("system/stub.md", ["---", "description: Stub", "---"]))
    await livePatch(
      setup,
      "add example",
      addedFile("system/example.md", [
        "---",
        "description: Example",
        "---",
        "Example:",
        "---",
        "description: inner example",
        "---",
      ]),
    )

    // #then
    expect(parseMemoryFile(await setup.repo.show("HEAD", "system/stub.md"))).toEqual({
      frontmatter: { description: "Stub" },
      body: "",
    })
    expect(parseMemoryFile(await setup.repo.show("HEAD", "system/example.md")).body).toContain(
      "description: inner example",
    )
  })

  it("#given a nested blank-description example #when the live route adds it #then only the actual outer block is policed", async () => {
    // #given
    const setup = await fixture()

    // #when
    await livePatch(
      setup,
      "add nested example",
      addedFile("system/nested-valid.md", [
        "---",
        "description: Outer",
        "---",
        "Example:",
        "---",
        "description: ",
        "---",
      ]),
    )
    await livePatch(
      setup,
      "add nested only",
      addedFile("system/nested-only.md", ["---", "name: example", "---", "---", "description: Inner", "---"]),
    )

    // #then
    const nestedValid = parseMemoryFile(await setup.repo.show("HEAD", "system/nested-valid.md"))
    expect(nestedValid.frontmatter.description).toBe("Outer")
    expect(nestedValid.body).toContain("description: ")
    const nestedOnly = parseMemoryFile(await setup.repo.show("HEAD", "system/nested-only.md"))
    expect(nestedOnly.frontmatter.description).toBe("Memory block system/nested-only")
    expect(nestedOnly.body).toContain("description: Inner")
  })

  for (const [label, replacement, expected] of [
    ["1025 characters", `description: ${"a".repeat(MAX_DESCRIPTION_LENGTH + 1)}`, /exceeds 1024 characters \(1025\)/],
    ["tool-call scaffolding", `description: "summary</description>"`, /tool-call scaffolding/],
  ] as const) {
    it(`#given the live route changes a description to ${label} #when applied #then it is refused with the file unchanged`, async () => {
      // #given
      const setup = await fixture()
      await run(setup, {
        command: "create",
        reason: "seed",
        file_path: "reference/target.md",
        description: "Short",
        file_text: "body",
      })
      const before = await setup.repo.show("HEAD", "reference/target.md")
      const head = await setup.repo.head()

      // #when
      const attempt = livePatch(setup, "retitle", updatedLine("reference/target.md", "description: Short", replacement))

      // #then
      await expect(attempt).rejects.toThrow(expected)
      expect(await setup.repo.head()).toBe(head)
      expect(await setup.repo.show("HEAD", "reference/target.md")).toBe(before)
      expect(await setup.repo.status()).toBe("")
    })
  }

  it("#given a legacy 1025-character description #when only the body is patched #then the live route keeps its route-specific acceptance and the sibling keeps its refusal", async () => {
    // #given
    const setup = await fixture()
    const legacy = `---\ndescription: ${"a".repeat(MAX_DESCRIPTION_LENGTH + 1)}\n---\nold body`
    await mkdir(join(setup.repo.dir, "system"), { recursive: true })
    await writeFile(join(setup.repo.dir, "system", "legacy.md"), legacy, "utf8")
    await setup.repo.commitWrite(["system/legacy.md"], "seed legacy", AUTHOR)
    const head = await setup.repo.head()

    // #when
    await livePatch(setup, "body edit", updatedLine("system/legacy.md", "old body", "new body"))

    // #then
    const parsed = parseMemoryFile(await setup.repo.show("HEAD", "system/legacy.md"))
    expect(parsed.frontmatter.description).toHaveLength(MAX_DESCRIPTION_LENGTH + 1)
    expect(parsed.body).toBe("new body")
    const liveHead = await setup.repo.head()
    await expect(
      patch(setup, "sibling body edit", updatedLine("system/legacy.md", "new body", "sibling body")),
    ).rejects.toThrow(/exceeds 1024 characters/)
    expect(await setup.repo.head()).toBe(liveHead)
    expect(liveHead).not.toBe(head)
  })

  it("#given a move followed by an explicitly blank add #when the live route applies it #then nothing is written and a corrected retry commits once", async () => {
    // #given
    const setup = await fixture()
    const source = "---\ndescription: Source\n---\nold"
    await patch(setup, "seed source", addedFile("system/source.md", source.split("\n")))
    const head = await setup.repo.head()
    const move = [
      "*** Begin Patch",
      "*** Update File: system/source.md",
      "*** Move to: system/target.md",
      "@@",
      "-old",
      "+middle",
      "*** Add File: system/later.md",
      "+---",
      "+description: ",
      "+---",
      "+body",
      "*** End Patch",
    ].join("\n")

    // #when
    const attempt = livePatch(setup, "move and blank add", move)

    // #then
    await expect(attempt).rejects.toThrow(/'description' must not be empty/)
    expect(await setup.repo.head()).toBe(head)
    expect(await setup.repo.show("HEAD", "system/source.md")).toBe(source)
    expect(await setup.repo.lsTree()).toEqual(["system/source.md"])
    expect(await setup.repo.status()).toBe("")

    // #when
    const retry = livePatch(
      setup,
      "move only",
      [
        "*** Begin Patch",
        "*** Update File: system/source.md",
        "*** Move to: system/target.md",
        "@@",
        "-old",
        "+final",
        "*** End Patch",
      ].join("\n"),
    )

    // #then
    await expect(retry).resolves.toBeDefined()
    expect(await setup.repo.lsTree()).toEqual(["system/target.md"])
    expect(parseMemoryFile(await setup.repo.show("HEAD", "system/target.md")).body).toBe("final")
    expect(await setup.repo.status()).toBe("")
  })
})
