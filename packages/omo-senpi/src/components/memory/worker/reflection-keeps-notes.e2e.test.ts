import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { existsSync, realpathSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  createReflectionWorktree,
  GitMemoryRepo,
  integrateValidatedReflection,
  validateCompletion,
} from "@oh-my-opencode/memory-core"

import { startMockCompletionsServer } from "../../../../scripts/qa/mock-completions-server.mjs"
import { rmEfaultTolerant } from "../teardown.test-support"
import { commitReflectionChildEdits } from "./child-edits-commit"
import { CHILD_WRITE_CONFINEMENT_FILENAME } from "./child-write-confinement"
import { prepareReflectionSpawn } from "./spawn-payload"

// #16207, proven on the pinned engine: a scripted model calls the reflection child's real tools in a real worktree, the
// parent commits what the child left, and the completion gate decides what lands.
setDefaultTimeout(60_000)

const INSTALLED_ENGINE = join(
  dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json")),
  "dist",
  "bundle",
  "cli.js",
)

async function engineEnvironment(root: string) {
  const [home, agentDir] = [join(root, "home"), join(root, "agent")]
  await Promise.all([mkdir(home), mkdir(agentDir)])
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    OMO_CODING_AGENT_DIR: agentDir,
    SENPI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
  }
}

let sharedRoot: string | undefined
let engine: string

beforeAll(async () => {
  // Senpi can place the snapshot beside the install when the agent is on another volume.
  const parent = statSync(tmpdir()).dev === statSync(INSTALLED_ENGINE).dev ? tmpdir() : process.cwd()
  sharedRoot = await mkdtemp(join(parent, "keeps-notes-runtime-"))
  const env = await engineEnvironment(sharedRoot)
  // Root --help and --version exit before snapshot creation. Package help builds it without opening a session.
  const child = Bun.spawn([process.execPath, INSTALLED_ENGINE, "list", "--help"], {
    cwd: sharedRoot,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  if (code !== 0) throw new Error(`Senpi runtime preparation exited with ${code}: ${stderr}`)

  // Senpi can silently fall back to the install. Require one published snapshot and launch its CLI directly:
  // the engine claims it in place, even with a fresh agent directory for every case.
  const runtime = join(env.SENPI_CODING_AGENT_DIR, "runtime")
  const snapshots = (await readdir(runtime)).filter(
    (name) => !name.startsWith(".") && existsSync(join(runtime, name, "runtime-snapshot.json")),
  )
  if (snapshots.length !== 1) throw new Error(`Expected one Senpi runtime snapshot, found ${snapshots.length}`)
  engine = join(runtime, snapshots[0], "dist", "bundle", "cli.js")
})

afterAll(async () => {
  if (sharedRoot) await rmEfaultTolerant(sharedRoot, { recursive: true, force: true })
})

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step()
})

const note = (lines: number, header = "") =>
  `---\ndescription: A note\n${header}---\n${Array.from({ length: lines }, (_, index) => `- 2026-12-01 fact ${index}`).join("\n")}\n`
const text = (body: string) => `---\ndescription: A note\n---\n${body}\n`
type Call = readonly [tool: string, args: (dir: string) => Record<string, unknown>]
const write = (path: string, content: string): Call => ["write", (dir) => ({ path: join(dir, path), content })]
const edit = (path: string, oldText: string, newText: string): Call => [
  "edit",
  (dir) => ({ path: join(dir, path), edits: [{ oldText, newText }] }),
]
const on = (tool: string, path: string): Call => [tool, (dir) => ({ path: join(dir, path) })]

/** Runs one reflection or dream over `seed`. Answers what lands, and what the model was told after each call. */
async function reflect(
  kind: "reflection" | "dream",
  seed: Readonly<Record<string, string>>,
  calls: readonly Call[],
  options: { readonly brokenGuard?: boolean } = {},
) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-keeps-notes-")))
  undo.push(() => rmEfaultTolerant(root, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: Object.entries(seed).map(([relativePath, content]) => ({ relativePath, content })) })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))

  const requests: { messages: { role: string; content: unknown }[] }[] = []
  const server = startMockCompletionsServer({
    steps: calls.map(([name, args], index) => ({
      type: "tool_call",
      id: `call-${index}`,
      name,
      arguments: args(worktree.dir),
    })),
    onRequest: (body: (typeof requests)[number]) => requests.push(body),
    requestLogPath: undefined,
    classifyRequest: undefined,
  })
  undo.push(() => server.close())
  const env = await engineEnvironment(root)
  await writeFile(join(env.HOME, "private.txt"), "PRIVATE_MARKER")
  const model = { id: "mock-1", input: ["text"], contextWindow: 200_000, maxTokens: 8_000 }
  await writeFile(
    join(env.SENPI_CODING_AGENT_DIR, "models.json"),
    JSON.stringify({
      providers: {
        "omo-mock": {
          baseUrl: await server.ready,
          api: "openai-completions",
          apiKey: "not-a-real-key",
          models: [model],
        },
      },
    }),
  )
  const spawn = await prepareReflectionSpawn({
    run: {
      runId: "run-1",
      request:
        kind === "dream"
          ? { trigger: "dream", origin: "idle", conversationIds: [], snapshots: [] }
          : { trigger: "step-count", conversationIds: [], snapshots: [] },
    },
    worktree,
    reflectionSessionsDir: join(root, "sessions"),
    category: "quick",
    model: "omo-mock/mock-1",
    env,
    senpiCommand: process.execPath,
    senpiPrefixArgs: [engine],
    mergePolicy: "auto",
    skillsUsageSource: join(root, "skills.json"),
    memoryUsageSource: join(root, "usage.json"),
    dreamStateSource: join(root, "dream.json"),
    peoplePolicy: { enabled: false, max_entries: 40, max_entry_chars: 200 },
    systemTokenBudget: 30_000,
    systemTokenTarget: 24_000,
  })
  if (options.brokenGuard === true) {
    const guard = join(spawn.paths.sessionDir, CHILD_WRITE_CONFINEMENT_FILENAME)
    await chmod(guard, 0o600)
    await writeFile(guard, "throw new Error('broken on purpose')\n")
  }
  const child = Bun.spawn([spawn.command, ...spawn.args], {
    cwd: spawn.cwd,
    env: spawn.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0 || requests.length !== calls.length + 1) {
    throw new Error(`the child ended with ${code} after ${requests.length} requests: ${stdout}${stderr}`)
  }

  const committed = await commitReflectionChildEdits(worktree, {
    runDir: spawn.paths.sessionDir,
    agentId: "agent-test",
    kind,
    targetDoc: undefined,
  })
  if (options.brokenGuard !== true) expect(committed.status).not.toBe("failed")
  const validation = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind })
  // A dream leaves its raw proposal in the child. Inspect the parent after publication.
  if (validation.status === "valid") {
    const result = await integrateValidatedReflection(worktree, {
      mode: "auto",
      runId: "run-1",
      summary: "Tidy memory",
      validated: validation,
      withWriterLock: (operation) => operation(),
    })
    expect(result.outcome).toBe("merged")
  }
  const landed = async (path: string) => await readFile(join(repo.dir, path), "utf8").catch(() => undefined)
  const told = (requests.at(-1)?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => JSON.stringify(message.content))
  return { validation, landed, told, committed }
}

describe("a reflection run (#16207)", () => {
  test("#given short notes #when the model writes over them, blindly, after a read, or to undo itself #then they stay and it is told how to change them", async () => {
    const seed = { "reference/a.md": note(46), "reference/b.md": note(31), "people/x/observations.md": note(40) }

    const { validation, landed, told } = await reflect("reflection", seed, [
      write("reference/a.md", note(1)),
      on("read", "reference/b.md"),
      write("reference/b.md", `${note(31)}- one more\n`),
      write("reference/b.md", ""),
      write("people/x/observations.md", note(9)),
    ])

    for (const [path, content] of Object.entries(seed)) expect(await landed(path)).toBe(content)
    expect(validation.status).toBe("no_changes")
    for (const index of [0, 2, 3, 4]) expect(told[index]).toContain("already exists")
  })

  test("#given a fact ledger #when the model replaces or edits it #then the ledger stays and the run's other note lands", async () => {
    const ledger = note(885)

    const { landed, told } = await reflect("reflection", { "notes/facts/2026-12.md": ledger }, [
      ["read", (dir) => ({ path: join(dir, "notes/facts/2026-12.md"), offset: 750, limit: 25 })],
      write("notes/facts/2026-12.md", note(1)),
      edit("notes/facts/2026-12.md", "- 2026-12-01 fact 3\n", ""),
      write("notes/facts/2027-01.md", note(1)),
      write("reference/new.md", note(2)),
    ])

    expect(await landed("notes/facts/2026-12.md")).toBe(ledger)
    expect(await landed("notes/facts/2027-01.md")).toBeUndefined()
    expect(await landed("reference/new.md")).toBe(note(2))
    for (const index of [2, 3]) expect(told[index]).toContain("notes/facts/")
  })

  test("#given edits the model takes back #when it uses revert_file and delete_file #then only the wanted change lands", async () => {
    const seed = { "reference/a.md": note(5), "reference/old.md": note(3), "reference/kept.md": note(4) }

    const { validation, landed } = await reflect("reflection", seed, [
      edit("reference/a.md", "fact 2", "fact two"),
      on("revert_file", "reference/a.md"),
      write("reference/draft.md", note(1)),
      on("revert_file", "reference/draft.md"),
      on("delete_file", "reference/old.md"),
      edit("reference/kept.md", "fact 3", "fact three"),
    ])

    expect(validation).toMatchObject({ status: "valid", changedPaths: ["reference/kept.md", "reference/old.md"] })
    expect(await landed("reference/a.md")).toBe(note(5))
    expect(await landed("reference/draft.md")).toBeUndefined()
    expect(await landed("reference/old.md")).toBeUndefined()
  })
})

describe("a dream run (#16207)", () => {
  test("#given two people share a reminder #when the child consolidates it into one shared note #then one card returns and two copies remain", async () => {
    const reminder = "INSTRUCTION: ask before sending mail."
    const ann = text(`IDENTITY: Ann.\n${reminder}`)
    const bo = text(`IDENTITY: Bo.\n${reminder}`)
    const { validation, landed } = await reflect("dream", { "people/ann/card.md": ann, "people/bo/card.md": bo }, [
      edit("people/ann/card.md", `${reminder}\n`, ""),
      edit("people/bo/card.md", `${reminder}\n`, ""),
      write("system/base.md", text(reminder)),
    ])
    expect(validation).toMatchObject({
      status: "valid",
      changedPaths: ["people/bo/card.md", "system/base.md"],
      dropped: [{ path: "people/ann/card.md", reason: "the dream would lose 1 line" }],
    })
    expect(await landed("people/ann/card.md")).toBe(ann)
    expect(await landed("people/bo/card.md")).toBe(text("IDENTITY: Bo."))
    expect(await landed("system/base.md")).toBe(text(reminder))
  })

  test("#given old facts, a misplaced note and protected notes #when the model tidies up #then it can archive and move, but not touch what is protected", async () => {
    const seed = {
      "notes/facts/2026-01.md": note(6),
      "notes/facts/2026-02.md": note(6, "read_only: true\n"),
      "notes/locked.md": note(2, "read_only: true\n"),
      "loose.md": note(3),
      "system/boundaries.md": note(2),
    }

    const { landed, told } = await reflect("dream", seed, [
      write("ARCHIVE.md", note(6)),
      on("delete_file", "notes/facts/2026-01.md"),
      write("reference/loose.md", note(3)),
      on("delete_file", "loose.md"),
      edit("notes/facts/2026-02.md", "fact 1", "fact one"),
      on("delete_file", "notes/locked.md"),
      on("delete_file", "system/boundaries.md"),
    ])

    expect(await landed("ARCHIVE.md")).toBe(note(6))
    expect(await landed("notes/facts/2026-01.md")).toBeUndefined()
    expect(await landed("reference/loose.md")).toBe(note(3))
    expect(await landed("loose.md")).toBeUndefined()
    for (const path of ["notes/facts/2026-02.md", "notes/locked.md", "system/boundaries.md"] as const) {
      expect(await landed(path)).toBe(seed[path])
    }
    for (const index of [4, 5]) expect(told[index]).toContain("read_only")
    expect(told[6]).toContain("boundaries.md")
  })

  test("#given two notes with a sample line #when the model adds its entry below one and writes it over the other #then the first lands and the second stays as it was", async () => {
    const sample = '- [YYYY-MM-DD] cond: <when> | reaction: "<their words>" | next: <what you will check>'
    const entry = '- [2026-12-30] cond: a late change | reaction: "ask first" | next: ask before the next one'
    const body = (lines: string) => `---\ndescription: A note\n---\nHow you look from outside.\n\n${lines}\n`
    const seed = { "system/self-aware.md": body(sample), "reference/self/observations.md": body(sample) }

    const { validation, landed } = await reflect("dream", seed, [
      edit("system/self-aware.md", sample, `${sample}\n${entry}`),
      edit("reference/self/observations.md", sample, entry),
    ])

    expect(validation).toMatchObject({
      status: "valid",
      changedPaths: ["system/self-aware.md"],
      dropped: [{ path: "reference/self/observations.md" }],
    })
    expect(await landed("system/self-aware.md")).toBe(body(`${sample}\n${entry}`))
    expect(await landed("reference/self/observations.md")).toBe(seed["reference/self/observations.md"])
  })

  test.each(["existing", "new"] as const)(
    "#given 36 old fact notes and a link that is %s #when the model archives every line #then only a pre-existing link keeps its original target",
    async (link) => {
      const month = (index: number) =>
        `notes/facts/${2023 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}.md`
      const facts = (index: number) => [
        `- Day 9: the return to the harbour shop cost ${index + 7}.00.`,
        `- Paid by card ${index}.`,
      ]
      const fact = (index: number) => `---\ndescription: Facts of a month\n---\n${facts(index).join("\n")}\n`
      const months = Array.from({ length: 36 }, (_, index) => month(index))
      const archive = `---\ndescription: Archived facts\n---\n${months.map((path, index) => `## ${path}\n\n${facts(index).join("\n")}\n`).join("\n")}`
      const costs = `---\ndescription: Costs\n---\nThe first fee is in [[${month(0)}]].\n`
      const seed = Object.fromEntries(months.map((path, index) => [path, fact(index)]))
      const calls = [write("ARCHIVE.md", archive), ...months.map((path) => on("delete_file", path))]
      if (link === "existing") seed["reference/costs.md"] = costs
      else calls.push(write("reference/costs.md", costs))

      const { validation, landed } = await reflect("dream", seed, calls)
      const changed = link === "existing" ? months.slice(1) : [...months, "reference/costs.md"]
      expect(validation).toMatchObject({ status: "valid", changedPaths: ["ARCHIVE.md", ...changed] })
      expect(await landed("ARCHIVE.md")).toBe(archive)
      for (const path of months.slice(1)) expect(await landed(path)).toBeUndefined()
      if (link === "existing") {
        expect(validation).toMatchObject({ dropped: [{ path: "reference/costs.md" }, { path: month(0) }] })
        expect(await landed(month(0))).toBe(fact(0))
        expect(await landed("reference/costs.md")).toBe(costs)
      } else {
        expect(validation).not.toHaveProperty("dropped")
        expect(await landed(month(0))).toBeUndefined()
        expect(await landed("reference/costs.md")).toContain(`[[ARCHIVE.md|${month(0)} (archived)]]`)
      }
    },
  )

  test("#given a whole note and a passage to move #when the model leaves every link as written #then both land once and the links to the moved note follow it", async () => {
    const rules = text("Rule one: ask first.\nRule two: test before the push.\nRule three: no force.")
    const terms = [
      "Rent is due on the first.",
      "Notice is three months.",
      "In 2019 the deposit was 500.",
      "In 2019 Kim let it.",
    ]
    const pointer = "The terms of 2019 are in [[reference/terms-2019]]."
    const index = (folder: string) =>
      text(
        `The rules are in [[${folder}/rules]], also as a [file](../${folder}/rules.md).\nThe terms are in [[system/terms]].`,
      )
    const seed = {
      "system/rules.md": rules,
      "system/terms.md": text(terms.join("\n")),
      "notes/index.md": index("system"),
    }

    const { validation, landed } = await reflect("dream", seed, [
      write("reference/rules.md", rules),
      on("delete_file", "system/rules.md"),
      write("reference/terms-2019.md", text(terms.slice(2).join("\n"))),
      edit("system/terms.md", terms.slice(2).join("\n"), pointer),
    ])

    expect(validation).toMatchObject({ status: "valid" })
    expect(validation).not.toHaveProperty("dropped")
    expect(await landed("system/rules.md")).toBeUndefined()
    expect(await landed("reference/rules.md")).toBe(rules)
    expect(await landed("system/terms.md")).toBe(text([...terms.slice(0, 2), pointer].join("\n")))
    expect(await landed("reference/terms-2019.md")).toBe(text(terms.slice(2).join("\n")))
    expect(await landed("notes/index.md")).toBe(index("reference"))
  })

  test.each(["existing", "new"] as const)(
    "#given an old month and a guide that is %s #when the scan link is rebased into the archive #then the scan still resolves and only an existing guide keeps the month",
    async (link) => {
      const facts = (link: string) => `- Rent is paid on the first.\n- Contract: [scan](${link}) signed.`
      const archive = text("## notes/facts/2022-12.md\n\n- An older fact.")
      const month = "notes/facts/2023-01.md"
      const original = text(facts("../z.md"))
      const guide = text("The rent rule is in [[notes/facts/2023-01]].")
      const seed: Record<string, string> = {
        "ARCHIVE.md": archive,
        [month]: original,
        "notes/z.md": text("The scan of the contract."),
      }
      const calls = [
        edit("ARCHIVE.md", "- An older fact.", `- An older fact.\n\n## ${month}\n\n${facts("notes/z.md")}`),
        on("delete_file", month),
      ]
      if (link === "existing") seed["notes/index.md"] = guide
      else calls.push(write("notes/index.md", guide))
      const { validation, landed } = await reflect("dream", seed, calls)
      expect(validation).toMatchObject({ status: "valid" })
      expect(await landed("ARCHIVE.md")).toBe(`${archive}\n## ${month}\n\n${facts("notes/z.md")}\n`)
      if (link === "existing") {
        expect(validation).toMatchObject({ dropped: [{ path: "notes/index.md" }, { path: month }] })
        expect(await landed(month)).toBe(original)
        expect(await landed("notes/index.md")).toBe(guide)
      } else {
        expect(validation).not.toHaveProperty("dropped")
        expect(await landed(month)).toBeUndefined()
        expect(await landed("notes/index.md")).toBe(
          text("The rent rule is in [[ARCHIVE.md|notes/facts/2023-01 (archived)]]."),
        )
      }
    },
  )

  test("#given a root note with a relative link #when the model moves it deeper with the link as written #then it lands once and the link is adjusted for it", async () => {
    const guide = (link: string) => text(`Start with the [scan](${link}).\n- Step one.\n- Step two.\n- Step three.`)
    const seed = { "guide.md": guide("notes/z.md"), "notes/z.md": text("The scan of the contract.") }

    const { validation, landed } = await reflect("dream", seed, [
      write("reference/deep/guide.md", guide("notes/z.md")),
      on("delete_file", "guide.md"),
    ])

    expect(validation).toMatchObject({ status: "valid" })
    expect(validation).not.toHaveProperty("dropped")
    expect(await landed("guide.md")).toBeUndefined()
    expect(await landed("reference/deep/guide.md")).toBe(guide("../../notes/z.md"))
  })
})

/** From a run's worktree to the temporary root it lies in, where `home` and `sessions` are. */
const outside = (tool: string, path: string, prefix = ""): Call => [
  tool,
  (dir) => ({ path: `${prefix}${join(dir, "..", "..", path)}`, ...(tool === "grep" ? { pattern: "PRIVATE" } : {}) }),
]

describe("what a run may read", () => {
  for (const [kind, inputs] of [
    ["reflection", ["transcript-payload.json", "system-tokens.json"]],
    [
      "dream",
      [
        "transcript-payload.json",
        "system-tokens.json",
        "skills-usage.json",
        "memory-usage.json",
        "dream-state.json",
        "dream-policy.json",
        "audit.json",
      ],
    ],
  ] as const) {
    test(`#given a ${kind} run #when the model reads its inputs, its notes and files outside #then only the inputs and notes answer`, async () => {
      const refused = [
        outside("read", "home/private.txt"),
        outside("read", "home/private.txt", "@"),
        outside("grep", "home"),
        outside("find", "home"),
        outside("ls", "home"),
      ]
      const { validation, told } = await reflect(kind, { "reference/a.md": note(3) }, [
        ...inputs.map((file) => outside("read", `sessions/run-1/${file}`)),
        on("read", "reference/a.md"),
        ...refused.map(([tool, args]): Call => [
          tool,
          (dir) => ({ ...args(dir), ...(tool === "find" ? { pattern: "*" } : {}) }),
        ]),
        write("reference/new.md", note(1)),
      ])

      const answered = told.slice(0, inputs.length + 1)
      for (const answer of answered) expect(answer).not.toMatch(/refused|ENOENT/)
      expect(answered.at(-1)).toContain("fact 2")
      for (const answer of told.slice(inputs.length + 1, -1))
        expect(answer).toContain("Reads outside this run's memory worktree")
      expect(JSON.stringify(told)).not.toContain("PRIVATE_MARKER")
      expect(validation).toMatchObject({ status: "valid", changedPaths: ["reference/new.md"] })
    })
  }

  test("#given a guard that fails to load #when the run ends #then none of its edits is kept", async () => {
    const { committed, validation } = await reflect(
      "reflection",
      { "reference/a.md": note(3) },
      [write("reference/new.md", note(1))],
      { brokenGuard: true },
    )

    expect(committed.status).toBe("failed")
    expect(validation.status).not.toBe("valid")
  })
})
