// given / when / then
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"
import {
  GIT_COLLISION_DECISION,
  SKILL_BODY_MAX_BYTES,
  SKILL_NAMES,
  createSkillsRuntimeFeature,
  listStagedSkills,
  resolveStagedSkillDir,
  type RegisteredSkillEntry,
  type SkillsRuntimeRegistration,
} from "../src/features/skills-runtime.ts"
import {
  applyEdit,
  applyEditToFile,
  createHashlineFeature,
  createLspFeature,
  extractTagId,
  parseTaggedLine,
  probeLspToolsMcp,
  resolveLspMcpCommand,
  tagLine,
  tagLines,
  validateEdit,
} from "../src/features/lsp-hashline.ts"
import {
  createCommentCheckerFeature,
  createRulesInjectorFeature,
  findSlop,
  findSlopViolations,
  listRuleFileNames,
} from "../src/features/rules-comment.ts"
interface ToolLike { execute(args: Record<string, unknown>): Promise<unknown> }
type HandlerLike = (...args: unknown[]) => Promise<unknown>

function makeCtx(projectDir = "/tmp"): FeatureContext {
  return {
    log: () => {},
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: projectDir, dataDir: projectDir, projectDir },
    injector: { async inject() { return { status: "failed" as const } }, async isActive() { return false } },
    services: new Map(),
    deferStartupWork: () => {},
  }
}
function toolOf(registration: Registration, name: string): ToolLike {
  const tool = registration.tools?.[name]
  if (typeof tool !== "object" || tool === null || !("execute" in tool)) throw new Error(`missing tool ${name}`)
  return tool as ToolLike
}
function handlerOf(registration: Registration, slot: string): HandlerLike {
  const hook = (registration.hooks ?? []).find((h) => h.slot === slot)
  if (!hook) throw new Error(`missing hook ${slot}`)
  return hook.handler as unknown as HandlerLike
}
describe("skills-runtime", () => {
  test("#given frozen manifest #when listed #then 31 names (20 shared + 7 senpi-native + own-source dori-mode and 3 doriterm skills), repo fallback has SKILL.md", () => {
    expect(Object.isFrozen(SKILL_NAMES)).toBe(true)
    expect(SKILL_NAMES.join(",")).toBe("ast-grep,browser,coding-agent-sessions,data-scientist,debugging,eval-integrity,frontend,git,github,init-deep,lsp-setup,programming,refactor,remove-ai-slops,review-work,ultimate-browsing,ulw-execute,ulw-plan,ulw-research,visual-qa,visualize,give-me-tips,onboarding,ultrawork,ulw-loop,mass-ulw,hyperplan,dori-mode,doriterm,doriterm-setup,doriterm-ultimate")
    const listed = listStagedSkills()
    expect(listed).toHaveLength(31)
    expect(listed.map((entry) => entry.name)).toEqual([...SKILL_NAMES])
    for (const entry of listed) {
      expect(entry.hasSkillMd).toBe(true)
      const dir = resolveStagedSkillDir(entry.name)
      if (!dir) throw new Error(`unresolved skill ${entry.name}`)
      expect(existsSync(join(dir, "SKILL.md"))).toBe(true)
    }
    expect(resolveStagedSkillDir("missing-skill")).toBeUndefined()
    expect(resolveStagedSkillDir("../git")).toBeUndefined()
  })

  test("#given injected skillsRoot #when resolving git #then staged entry wins", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-skills-"))
    try {
      await mkdir(join(root, "git"), { recursive: true })
      await writeFile(join(root, "git", "SKILL.md"), "# git test body\n")
      expect(resolveStagedSkillDir("git", root)).toBe(join(root, "git"))
      const git = listStagedSkills({ skillsRoot: root }).find((entry) => entry.name === "git")
      expect(git).toEqual({
        name: "git",
        dir: join(root, "git"),
        staged: true,
        hasSkillMd: true,
        body: "# git test body\n",
        bodyTruncated: false,
        complete: true,
        error: null,
        source: "injected",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given skills-runtime feature #when init and config hook run #then git decision recorded", async () => {
    const feature = createSkillsRuntimeFeature()
    expect(feature.name).toBe("skills-runtime")
    expect(feature.provides).toContain("skills")
    expect(feature.claims?.skills).toEqual([...SKILL_NAMES])
    expect(GIT_COLLISION_DECISION).toBe("shared-git-replaces-builtin")
    const registration = await feature.init(makeCtx())
    const cfg: Record<string, unknown> = { agent: { git: { template: "builtin" } } }
    await handlerOf(registration, "contributions")(cfg)
    const agent = cfg["agent"] as Record<string, unknown>
    const git = agent["git"] as Record<string, unknown>
    expect(git["decision"]).toBe(GIT_COLLISION_DECISION)
    expect(String(git["bodyDir"])).toContain("shared-skills")
    expect(String(git["bodyDir"])).toContain("git")
  })

  test("#given real skills #when init and config hook run #then registration and config expose capped real bodies", async () => {
    const registration = (await createSkillsRuntimeFeature().init(makeCtx())) as SkillsRuntimeRegistration
    expect(registration.skillsComplete).toBe(true)
    expect(registration.missingSkills).toEqual([])
    expect(registration.incompleteSkills).toEqual([])
    const skills = registration.skills as Record<string, RegisteredSkillEntry>
    for (const name of SKILL_NAMES) {
      const entry = skills[name]
      if (!entry) throw new Error(`missing registered skill ${name}`)
      expect(entry.complete).toBe(true)
      expect(entry.error).toBeNull()
      expect(typeof entry.body).toBe("string")
      expect((entry.body ?? "").length).toBeGreaterThan(0)
      expect((entry.body ?? "").length).toBeLessThanOrEqual(SKILL_BODY_MAX_BYTES)
      if (!entry.dir) throw new Error(`registered skill ${name} has no dir`)
      expect(entry.body).toBe(readFileSync(join(entry.dir, "SKILL.md")).subarray(0, SKILL_BODY_MAX_BYTES).toString("utf8"))
    }
    const cfg: Record<string, unknown> = { agent: {} }
    const hooked = await createSkillsRuntimeFeature().init(makeCtx())
    await handlerOf(hooked, "contributions")(cfg)
    const cfgSkills = cfg["skills"] as Record<string, RegisteredSkillEntry>
    const cfgAgent = cfg["agent"] as Record<string, RegisteredSkillEntry>
    expect(cfgSkills["debugging"]?.body).toBe(skills["debugging"]?.body)
    expect(cfgAgent["debugging"]?.body).toBe(skills["debugging"]?.body)
    expect(cfgAgent["git"]?.body).toBe(skills["git"]?.body)
  })

  test("#given oversized SKILL.md #when listed #then body is capped and flagged truncated", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-skills-cap-"))
    try {
      await mkdir(join(root, "debugging"), { recursive: true })
      await writeFile(join(root, "debugging", "SKILL.md"), "x".repeat(SKILL_BODY_MAX_BYTES + 100))
      const entry = listStagedSkills({ skillsRoot: root }).find((e) => e.name === "debugging")
      expect(entry?.body).toHaveLength(SKILL_BODY_MAX_BYTES)
      expect(entry?.bodyTruncated).toBe(true)
      expect(entry?.complete).toBe(true)
      expect(entry?.error).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given injected git body #when registration runs #then shared git body wins per recorded decision", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-skills-git-"))
    try {
      await mkdir(join(root, "git"), { recursive: true })
      await writeFile(join(root, "git", "SKILL.md"), "# injected git body\n")
      const registration = (await createSkillsRuntimeFeature({ skillsRoot: root }).init(makeCtx())) as SkillsRuntimeRegistration
      const git = (registration.skills as Record<string, RegisteredSkillEntry>)["git"]
      if (!git?.dir) throw new Error("registered git skill has no dir")
      expect(git.source).toBe("shared-skills")
      expect(git.decision).toBe(GIT_COLLISION_DECISION)
      expect(git.dir).toContain("shared-skills")
      expect(git.body).not.toContain("injected git body")
      expect(git.body).toBe(readFileSync(join(git.dir, "SKILL.md")).subarray(0, SKILL_BODY_MAX_BYTES).toString("utf8"))
      const cfg: Record<string, unknown> = { agent: { git: { template: "builtin" } } }
      await handlerOf(registration, "contributions")(cfg)
      const agentGit = (cfg["agent"] as Record<string, unknown>)["git"] as Record<string, unknown>
      expect(agentGit["template"]).toBeUndefined()
      expect(agentGit["decision"]).toBe(GIT_COLLISION_DECISION)
      expect(agentGit["source"]).toBe("shared-skills")
      expect(agentGit["body"]).toBe(git.body)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given skill dir without SKILL.md #when init runs #then doctor-visible reason in result and log", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-skills-nosmd-"))
    try {
      await mkdir(join(root, "debugging"), { recursive: true })
      const logs: string[] = []
      const ctx = { ...makeCtx(), log: (msg: string) => { logs.push(msg) } }
      const registration = (await createSkillsRuntimeFeature({ skillsRoot: root }).init(ctx)) as SkillsRuntimeRegistration
      const entry = (registration.skills as Record<string, RegisteredSkillEntry>)["debugging"]
      expect(entry?.hasSkillMd).toBe(false)
      expect(entry?.body).toBeNull()
      expect(entry?.complete).toBe(false)
      expect(entry?.error).toContain("missing SKILL.md")
      expect(registration.skillsComplete).toBe(false)
      expect(registration.missingSkills).not.toContain("debugging")
      const incomplete = registration.incompleteSkills.find((i) => i.name === "debugging")
      expect(incomplete?.reason).toContain("missing SKILL.md")
      expect(logs.join("\n")).toContain("missing SKILL.md")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given no staged or shared skills #when init runs #then every skill is missing with a reason", async () => {
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-skills-empty-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-skills-empty-shared-"))
    try {
      const registration = (await createSkillsRuntimeFeature({ stagedRoot, sharedSkillsRoot: sharedRoot }).init(makeCtx())) as SkillsRuntimeRegistration
      expect(registration.skillsComplete).toBe(false)
      expect(registration.missingSkills).toEqual([...SKILL_NAMES])
      expect(registration.incompleteSkills).toHaveLength(SKILL_NAMES.length)
      const skills = registration.skills as Record<string, RegisteredSkillEntry>
      for (const name of SKILL_NAMES) {
        const entry = skills[name]
        expect(entry?.dir).toBeNull()
        expect(entry?.body).toBeNull()
        expect(entry?.complete).toBe(false)
        expect(entry?.error).toContain("not found")
      }
      const cfg: Record<string, unknown> = { agent: {} }
      await handlerOf(registration, "contributions")(cfg)
      const agentGit = (cfg["agent"] as Record<string, unknown>)["git"] as Record<string, unknown>
      expect(agentGit["decision"]).toBe(GIT_COLLISION_DECISION)
      expect(agentGit["bodyDir"]).toBeNull()
      expect(agentGit["body"]).toBeNull()
    } finally {
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })
})

describe("lsp microlith", () => {
  test("#given lsp feature #when init #then mcp shape and lsp_status probes the real package path", async () => {
    const feature = createLspFeature()
    expect(feature.claims).toEqual({ tools: ["lsp_status"], mcps: ["lsp"] })
    const registration = await feature.init(makeCtx())
    const expectedPath = resolve(join(import.meta.dir, "..", "..", "lsp-tools-mcp"))
    const expectedEntry = join(expectedPath, "dist", "cli.js")
    expect(registration.mcps).toEqual({ lsp: { type: "local", command: ["bun", "run", expectedEntry] } })
    expect(resolveLspMcpCommand(import.meta.url)).toEqual(["bun", "run", expectedEntry])
    const expectedProbe = probeLspToolsMcp()
    expect(expectedProbe.path).toBe(expectedPath)
    const result = await toolOf(registration, "lsp_status").execute({}) as {
      transport: string; server: string; available: boolean; path: string; distPath: string
      packagePresent: boolean; distPresent: boolean; command: string[]; reason?: string
    }
    expect(result.command).toEqual(["bun", "run", expectedEntry])
    expect(result.transport).toBe("mcp")
    expect(result.server).toBe("lsp")
    expect(result.path).toBe(expectedPath)
    expect(result.packagePresent).toBe(existsSync(join(result.path, "package.json")))
    expect(result.distPath).toBe(join(expectedPath, "dist"))
    expect(result.available).toBe(expectedProbe.available)
    expect(result.available).toBe(result.packagePresent && result.distPresent)
    expect(result.distPresent).toBe(existsSync(result.distPath) && expectedProbe.distPresent)
    if (!result.available) expect(typeof result.reason).toBe("string")
  })

  test("#given injected lsp-tools-mcp dirs #when lsp_status runs #then built package is available and empty dir is not", async () => {
    const built = await mkdtemp(join(tmpdir(), "omo-port-lsp-built-"))
    const empty = await mkdtemp(join(tmpdir(), "omo-port-lsp-empty-"))
    try {
      await mkdir(join(built, "dist"), { recursive: true })
      await writeFile(join(built, "package.json"), "{}\n")
      await writeFile(join(built, "dist", "index.js"), "export {}\n")
      const builtRegistration = await createLspFeature({ lspToolsMcpDir: built }).init(makeCtx())
      const builtResult = await toolOf(builtRegistration, "lsp_status").execute({}) as { available: boolean; path: string; distPresent: boolean; entry?: string }
      expect(builtResult.available).toBe(true)
      expect(builtResult.path).toBe(built)
      expect(builtResult.distPresent).toBe(true)
      expect(builtResult.entry).toBe(join(built, "dist", "index.js"))
      const emptyRegistration = await createLspFeature({ lspToolsMcpDir: empty }).init(makeCtx())
      const emptyResult = await toolOf(emptyRegistration, "lsp_status").execute({}) as { available: boolean; path: string; distPresent: boolean; reason?: string }
      expect(emptyResult.available).toBe(false)
      expect(emptyResult.path).toBe(empty)
      expect(emptyResult.distPresent).toBe(false)
      expect(emptyResult.reason).toContain("not found")
      const viaArg = await toolOf(emptyRegistration, "lsp_status").execute({ path: built }) as { available: boolean; path: string }
      expect(viaArg.available).toBe(true)
      expect(viaArg.path).toBe(built)
    } finally {
      await rm(built, { recursive: true, force: true })
      await rm(empty, { recursive: true, force: true })
    }
  })

  test("#given env entry present in fake tree #when resolving #then env wins, env miss falls through to sibling", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-lsp-resolver-env-"))
    try {
      const pkgEntry = join(root, "packages", "lsp-tools-mcp", "dist", "cli.js")
      const envEntry = join(root, "custom", "entry.js")
      const present = new Set([pkgEntry, envEntry])
      const existsFn = (path: string) => present.has(path)
      const bundleUrl = pathToFileURL(join(root, "packages", "omo-opencode-port", "dist", "index.js")).href
      expect(resolveLspMcpCommand(bundleUrl, existsFn, { OMO_LSP_MCP_ENTRY: envEntry })).toEqual(["bun", "run", envEntry])
      expect(resolveLspMcpCommand(bundleUrl, existsFn, { OMO_LSP_MCP_ENTRY: join(root, "missing.js") })).toEqual(["bun", "run", pkgEntry])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given fake bundle and src trees #when resolving #then sibling dist/cli.js found in both layouts", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-lsp-resolver-layout-"))
    try {
      const pkgEntry = join(root, "packages", "lsp-tools-mcp", "dist", "cli.js")
      const existsFn = (path: string) => path === pkgEntry
      const bundleUrl = pathToFileURL(join(root, "packages", "omo-opencode-port", "dist", "index.js")).href
      const srcUrl = pathToFileURL(join(root, "packages", "omo-opencode-port", "src", "features", "lsp-hashline.ts")).href
      expect(resolveLspMcpCommand(bundleUrl, existsFn, {})).toEqual(["bun", "run", pkgEntry])
      expect(resolveLspMcpCommand(srcUrl, existsFn, {})).toEqual(["bun", "run", pkgEntry])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given nothing exists on disk #when resolving #then fallback is the real published bunx name", () => {
    const command = resolveLspMcpCommand(pathToFileURL(join(tmpdir(), "no-such-port", "src", "features", "lsp-hashline.ts")).href, () => false, {})
    expect(command).toEqual(["bunx", "@code-yeongyu/lsp-tools-mcp"])
    expect(command.join(" ")).not.toContain("@oh-my-opencode/lsp-tools-mcp")
  })

  test("#given tmp package with dist/cli.js stub #when feature inits and lsp_status runs #then bun run command targets the stub entry", async () => {
    const pkg = await mkdtemp(join(tmpdir(), "omo-port-lsp-cli-"))
    try {
      await mkdir(join(pkg, "dist"), { recursive: true })
      await writeFile(join(pkg, "package.json"), "{}\n")
      await writeFile(join(pkg, "dist", "cli.js"), "export {}\n")
      const registration = await createLspFeature({ lspToolsMcpDir: pkg }).init(makeCtx())
      const entry = join(pkg, "dist", "cli.js")
      expect(registration.mcps).toEqual({ lsp: { type: "local", command: ["bun", "run", entry] } })
      const result = await toolOf(registration, "lsp_status").execute({}) as { available: boolean; entry?: string; command: string[] }
      expect(result.available).toBe(true)
      expect(result.entry).toBe(entry)
      expect(result.command).toEqual(["bun", "run", entry])
    } finally {
      await rm(pkg, { recursive: true, force: true })
    }
  })
})

describe("hashline microlith", () => {
  test("#given same content and index #when tagged twice #then deterministic 4-char id", () => {
    const first = tagLine("hello", 0)
    expect(tagLine("hello", 0)).toBe(first)
    expect(first.startsWith("1#")).toBe(true)
    expect(extractTagId(first)).toMatch(/^[ZPMQVRWSNKTXJBYH]{4}$/)
    expect(validateEdit(first, extractTagId(first) ?? "")).toBe(true)
    expect(validateEdit(first, tagLine("hello", 0))).toBe(true)
  })

  test("#given tagged lines #when applyEdit matches #then replacement applied, mismatch throws", () => {
    const lines = tagLines(["alpha", "beta"])
    const updated = applyEdit(lines, 2, "BETA", tagLine("beta", 1))
    expect(updated[0]).toBe(lines[0])
    expect(parseTaggedLine(updated[1] ?? "")?.content).toBe("BETA")
    expect(applyEdit(["alpha", "beta"], 1, "ALPHA", tagLine("alpha", 0))).toEqual(["ALPHA", "beta"])
    const id = extractTagId(lines[0] ?? "") ?? ""
    const wrongId = `${id.startsWith("Z") ? "P" : "Z"}${id.slice(1)}`
    expect(validateEdit(lines[0] ?? "", wrongId)).toBe(false)
    expect(() => applyEdit(lines, 1, "x", wrongId)).toThrow("hashline mismatch")
    expect(() => applyEdit(lines, 9, "x", wrongId)).toThrow("out of range")
  })

  test("#given hashline tools #when tag then edit #then applied, bad expected tag rejects", async () => {
    const registration = await createHashlineFeature().init(makeCtx())
    const taggedResult = await toolOf(registration, "hashline_tag").execute({ text: "alpha\nbeta" })
    const tagged = (taggedResult as { tagged: string }).tagged
    expect(tagged.split("\n")).toHaveLength(2)
    const edited = await toolOf(registration, "hashline_edit").execute({ tagged, line: 1, newText: "ALPHA" })
    expect((edited as { lines: string[] }).lines[0]).toContain("ALPHA")
    let threw = false
    try {
      await toolOf(registration, "hashline_edit").execute({ tagged, line: 1, newText: "x", expectedTag: "!!!!" })
    } catch { threw = true }
    expect(threw).toBe(true)
  })

  test("#given raw file and tagged reference #when hashline_edit with path #then file written raw with trailing newline kept", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-hashline-file-"))
    try {
      const filePath = join(root, "note.txt")
      await writeFile(filePath, "alpha\nbeta\n")
      const registration = await createHashlineFeature().init(makeCtx(root))
      const result = await toolOf(registration, "hashline_edit").execute({
        path: filePath, line: 1, newText: "ALPHA", expectedTag: tagLine("alpha", 0),
      }) as { path: string; written: boolean; lines: string[]; content: string }
      expect(result.path).toBe(filePath)
      expect(result.written).toBe(true)
      expect(result.lines).toEqual(["ALPHA", "beta"])
      expect(await readFile(filePath, "utf8")).toBe("ALPHA\nbeta\n")
      expect(result.content).toBe("ALPHA\nbeta\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given tagged file #when hashline_edit with relative path #then validated against file tag and written tagged", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-hashline-tagged-"))
    try {
      const taggedText = `${tagLines(["alpha", "beta"]).join("\n")}\n`
      await writeFile(join(root, "tagged.txt"), taggedText)
      const registration = await createHashlineFeature().init(makeCtx(root))
      const result = await toolOf(registration, "hashline_edit").execute({
        path: "tagged.txt", line: 2, newText: "BETA",
      }) as { path: string; lines: string[] }
      expect(result.path).toBe(join(root, "tagged.txt"))
      const written = await readFile(join(root, "tagged.txt"), "utf8")
      const writtenLines = written.trimEnd().split("\n")
      expect(writtenLines[0]).toBe(tagLine("alpha", 0))
      expect(parseTaggedLine(writtenLines[1] ?? "")?.content).toBe("BETA")
      expect(validateEdit(writtenLines[1] ?? "", tagLine("BETA", 1))).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given file edit mismatch or missing file #when applyEditToFile #then throws and file is unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-hashline-mismatch-"))
    try {
      const filePath = join(root, "note.txt")
      await writeFile(filePath, "alpha\nbeta\n")
      const id = extractTagId(tagLine("alpha", 0)) ?? ""
      const wrongId = `${id.startsWith("Z") ? "P" : "Z"}${id.slice(1)}`
      let mismatchThrew = false
      try {
        await applyEditToFile(filePath, 1, "x", wrongId)
      } catch { mismatchThrew = true }
      expect(mismatchThrew).toBe(true)
      expect(await readFile(filePath, "utf8")).toBe("alpha\nbeta\n")
      let missingThrew = false
      try {
        await applyEditToFile(join(root, "missing.txt"), 1, "x")
      } catch (error) {
        missingThrew = error instanceof Error && error.message.includes("cannot read file")
      }
      expect(missingThrew).toBe(true)
      let outOfRangeThrew = false
      try {
        await applyEditToFile(filePath, 9, "x")
      } catch { outOfRangeThrew = true }
      expect(outOfRangeThrew).toBe(true)
      expect(await readFile(filePath, "utf8")).toBe("alpha\nbeta\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("comment-checker microlith", () => {
  test("#given slop text #when findSlop #then em-dash and filler words found in order", () => {
    expect(findSlop("Simply done \u2014 obviously late")).toEqual(["Simply", "\u2014", "obviously"])
    expect(findSlop("plain factual sentence")).toEqual([])
    expect(findSlop("simplysomething furthermorex")).toEqual([])
  })

  test("#given comment_check tool #when slop and clean text #then violations shape and clean pass", async () => {
    const registration = await createCommentCheckerFeature().init(makeCtx())
    const tool = toolOf(registration, "comment_check")
    const dirty = await tool.execute({ text: "wait \u2014 this is clearly wrong" }) as { violations: Array<{ pattern: string; match: string; line: number; lineNumber: number; column: number }> }
    expect(dirty.violations.map((v) => [v.pattern, v.match, v.line])).toEqual([
      ["em-dash", "\u2014", 1],
      ["clearly", "clearly", 1],
    ])
    expect(dirty.violations[0]?.lineNumber).toBe(1)
    expect(await tool.execute({ text: "a plain factual sentence" })).toEqual({ violations: [] })
  })

  test("#given multiline text #when findSlopViolations runs #then line numbers track match position", () => {
    const violations = findSlopViolations("first line\nsecond clearly here\nthird \u2014 done")
    expect(violations.map((v) => [v.pattern, v.line])).toEqual([
      ["clearly", 2],
      ["em-dash", 3],
    ])
    expect(violations[0]?.column).toBe(8)
  })

  test("#given a real file path #when comment_check scans it #then violations carry line numbers", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-comment-file-"))
    try {
      const file = join(root, "note.ts")
      await writeFile(file, "const a = 1\n// simply wrong\nplain factual\nlast \u2014 moreover line\n")
      const registration = await createCommentCheckerFeature().init(makeCtx(root))
      const tool = toolOf(registration, "comment_check")
      const byPath = await tool.execute({ path: file }) as { path: string; violations: Array<{ pattern: string; line: number }> }
      expect(byPath.path).toBe(file)
      expect(byPath.violations.map((v) => [v.pattern, v.line])).toEqual([
        ["simply", 2],
        ["em-dash", 4],
        ["moreover", 4],
      ])
      const byRelativeFilePath = await tool.execute({ filePath: "note.ts" }) as { violations: Array<{ pattern: string; line: number }> }
      expect(byRelativeFilePath.violations.map((v) => v.line)).toEqual([2, 4, 4])
      const missing = await tool.execute({ path: join(root, "missing.ts") }) as { violations: unknown[]; error: string }
      expect(missing.violations).toEqual([])
      expect(missing.error).toContain("cannot read file")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("rules-injector microlith", () => {
  test("#given rules in every source dir #when system hook runs #then contents injected, desktop and dupes skipped", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-rules-"))
    try {
      await mkdir(join(root, ".omo", "rules"), { recursive: true })
      await mkdir(join(root, ".claude", "rules"), { recursive: true })
      await mkdir(join(root, ".cursor", "rules"), { recursive: true })
      await mkdir(join(root, ".github", "instructions"), { recursive: true })
      await writeFile(join(root, ".omo", "rules", "alpha.md"), "ALPHA_BODY")
      await writeFile(join(root, ".omo", "rules", "beta.md"), "other body")
      await writeFile(join(root, ".omo", "rules", "notes.txt"), "TXT_IGNORED_BODY")
      await writeFile(join(root, ".omo", "rules", "desktop.md"), "DESKTOP_BODY")
      await writeFile(join(root, ".omo", "rules", "desktop.init-x.md"), "DESKTOP_INIT_BODY")
      await writeFile(join(root, ".claude", "rules", "alpha.md"), "ALPHA_DUP_BODY")
      await writeFile(join(root, ".claude", "rules", "gamma.md"), "GAMMA_BODY")
      await writeFile(join(root, ".cursor", "rules", "delta.mdc"), "DELTA_BODY")
      await writeFile(join(root, ".github", "instructions", "epsilon.md"), "EPSILON_BODY")
      expect(await listRuleFileNames(root)).toEqual(["alpha.md", "beta.md", "gamma.md", "delta.mdc", "epsilon.md"])
      const registration = await createRulesInjectorFeature().init(makeCtx(root))
      const output = { system: [] as string[] }
      await handlerOf(registration, "request.context.system")({}, output)
      const joined = output.system.join("\n")
      expect(joined).toContain("ALPHA_BODY")
      expect(joined).toContain("other body")
      expect(joined).toContain("GAMMA_BODY")
      expect(joined).toContain("DELTA_BODY")
      expect(joined).toContain("EPSILON_BODY")
      expect(joined).toContain(".omo/rules/alpha.md")
      expect(joined).not.toContain("ALPHA_DUP_BODY")
      expect(joined).not.toContain("DESKTOP_BODY")
      expect(joined).not.toContain("DESKTOP_INIT_BODY")
      expect(joined).not.toContain("TXT_IGNORED_BODY")
      expect(output.system).toHaveLength(5)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given oversized rule files #when system hook runs #then caps truncate with markers", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-rules-caps-"))
    try {
      await mkdir(join(root, ".omo", "rules"), { recursive: true })
      await writeFile(join(root, ".omo", "rules", "aaa.md"), "A".repeat(100))
      await writeFile(join(root, ".omo", "rules", "bbb.md"), "B".repeat(100))
      const registration = await createRulesInjectorFeature({ maxPerFileChars: 20, maxTotalChars: 120 }).init(makeCtx(root))
      const output = { system: [] as string[] }
      await handlerOf(registration, "request.context.system")({}, output)
      const joined = output.system.join("\n")
      expect(joined).toContain("truncated")
      expect(joined).not.toContain("A".repeat(21))
      expect(joined.length).toBeLessThanOrEqual(120)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("#given missing rules dir #when system hook runs #then no lines and no throw", async () => {
    const root = await mkdtemp(join(tmpdir(), "omo-port-rules-empty-"))
    try {
      const registration = await createRulesInjectorFeature().init(makeCtx(root))
      const output = { system: ["kept"] as string[] }
      await handlerOf(registration, "request.context.system")({}, output)
      expect(output.system).toEqual(["kept"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
