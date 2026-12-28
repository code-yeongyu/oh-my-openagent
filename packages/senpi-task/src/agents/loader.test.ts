import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { loadAgents } from "./loader"
import { clearRegisteredAgentsForTests, registerAgent } from "./registry"
import { resolveToolRule } from "./tools"

const fixtureRoots: string[] = []

function makeFixture(): { readonly home: string; readonly project: string } {
  const root = mkdtempSync(join(tmpdir(), "senpi-agents-"))
  fixtureRoots.push(root)
  return { home: join(root, "home"), project: join(root, "project") }
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, "utf8")
}

function agentMarkdown(model: string, prompt: string): string {
  return `---
description: ${model} agent
model: ${model}
---
${prompt}
`
}

afterEach(() => {
  clearRegisteredAgentsForTests()
  for (const root of fixtureRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe("loadAgents", () => {
  test("#given Markdown agent rules #when config overlays them #then missing keys keep the rules policy and explicit keys replace it", () => {
    const fixture = makeFixture()
    const directory = join(fixture.project, ".senpi", "agent")
    writeText(join(directory, "inherit.md"), "---\nrules: false\n---\nSynthetic persona")
    writeText(join(directory, "override.md"), "---\nrules: false\n---\nSynthetic persona")
    const invalid = join(directory, "invalid.md")
    writeText(invalid, '---\nrules: "false"\n---\nSynthetic persona')
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      `{"agents":{"inherit":{"model":"test/model"},"override":{"rules":true},"default":{"model":"test/model"}}}`,
    )

    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    expect(result.agents.inherit).toMatchObject({ model: "test/model", rules: false })
    expect(result.agents.override).toHaveProperty("rules", true)
    expect(result.agents.default).not.toHaveProperty("rules")
    expect(result.agents.invalid).toBeUndefined()
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ kind: "validation", path: invalid, issuePaths: ["rules"] }),
    ])
  })

  test("#given home and project files #when loading #then later configured locations override earlier names", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.home, ".pi", "agent", "agent", "finder.md"), agentMarkdown("home-pi", "home pi"))
    writeText(join(fixture.home, ".senpi", "agent", "agent", "finder.md"), agentMarkdown("home-senpi", "home senpi"))
    writeText(join(fixture.project, ".pi", "agent", "finder.md"), agentMarkdown("project-pi", "project pi"))
    writeText(
      join(fixture.project, ".senpi", "agents", "agents", "finder.md"),
      agentMarkdown("project-senpi", "project senpi"),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.diagnostics).toEqual([])
    expect(result.agents.finder?.model).toBe("project-senpi")
    expect(result.agents.finder?.prompt).toBe("project senpi\n")
  })

  test("#given markdown at a configured root #when loading #then only agent subdirectories are scanned", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.project, ".senpi", "ignored.md"), agentMarkdown("ignored", "ignored"))
    writeText(join(fixture.project, ".senpi", "agent", "kept.md"), agentMarkdown("kept", "kept"))

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.ignored).toBeUndefined()
    expect(result.agents.kept?.model).toBe("kept")
  })

  test("#given file and programmatic definitions #when loading #then registerAgent overrides file values", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.project, ".pi", "agents", "writer.md"), agentMarkdown("file-model", "file prompt"))
    registerAgent({ name: "writer", model: "registered-model", prompt: "registered prompt" })

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.writer?.model).toBe("registered-model")
    expect(result.agents.writer?.prompt).toBe("registered prompt")
  })

  test("#given file programmatic and omo config definitions #when loading #then omo agents overlay wins last", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.project, ".pi", "agents", "finder.md"), agentMarkdown("file-model", "file prompt"))
    registerAgent({ name: "finder", model: "registered-model" })
    writeText(join(fixture.project, ".omo", "omo.json"), `{"agents":{"finder":{"model":"omo-model"}}}`)

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.finder?.model).toBe("omo-model")
    expect(result.agents.finder?.prompt).toBe("file prompt\n")
  })

  test("#given an omo config prompt_append file URI #when loading #then the overlay carries the resolved file content", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.project, "append.md"), "Resolved append content")
    writeText(join(fixture.project, ".omo", "omo.json"), `{"agents":{"finder":{"prompt_append":"file://./append.md"}}}`)

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.finder?.promptAppend).toBe("Resolved append content")
  })

  test("#given a project omo config whose prompt_append points into ~/.omo #when loading #then the append is rejected and the agent keeps its base persona", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.home, ".omo", "notes.md"), "user-only content")
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      `{"agents":{"finder":{"prompt":"Find.","prompt_append":"file://~/.omo/notes.md"}}}`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.finder?.promptAppend).toBeUndefined()
    expect(result.agents.finder?.prompt).toBe("Find.")
    const diagnostic = result.diagnostics.find((entry) => entry.kind === "prompt_append")
    expect(diagnostic?.message).toContain("resolved outside the allowed roots")
    expect(diagnostic?.path).toBe(join(fixture.project, ".omo", "omo.json"))
  })

  test("#given a user omo config whose prompt_append points into ~/.omo #when loading #then the overlay carries the file content", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.home, ".omo", "prompts", "finder.md"), "user prompt content")
    writeText(
      join(fixture.home, ".omo", "omo.jsonc"),
      `{"agents":{"finder":{"prompt_append":"file://~/.omo/prompts/finder.md"}}}`,
    )
    mkdirSync(fixture.project, { recursive: true })

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.finder?.promptAppend).toBe("user prompt content")
  })

  test("#given a legacy flat ~/.omo layout and an agent directory override #when a user prompt_append names engine state #then the overlay rejects it", () => {
    // given
    const fixture = makeFixture()
    writeText(join(fixture.home, ".omo", "settings.json"), "{}")
    writeText(join(fixture.home, ".omo", "auth.json"), "synthetic engine state")
    writeText(join(fixture.home, ".omo", "custom-agent", "auth.json"), "synthetic engine state")
    writeText(
      join(fixture.home, ".omo", "omo.jsonc"),
      `{"agents":{"finder":{"prompt":"Find.","prompt_append":"file://~/.omo/auth.json"},"scout":{"prompt":"Scout.","prompt_append":"file://~/.omo/custom-agent/auth.json"}}}`,
    )
    mkdirSync(fixture.project, { recursive: true })

    // when
    const result = loadAgents({
      homeDir: fixture.home,
      projectDir: fixture.project,
      env: { OMO_CODING_AGENT_DIR: join(fixture.home, ".omo", "custom-agent") },
    })

    // then
    expect(result.agents.finder?.promptAppend).toBeUndefined()
    expect(result.agents.scout?.promptAppend).toBeUndefined()
    expect(result.diagnostics.filter((entry) => entry.kind === "prompt_append")).toHaveLength(2)
  })

  test("#given an omo config prompt_append pointing at a missing file #when loading #then a diagnostic names it and the agent keeps its base persona", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      `{"agents":{"finder":{"prompt_append":"file://./missing.md"}}}`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    const diagnostic = result.diagnostics.find((entry) => entry.kind === "prompt_append")
    expect(diagnostic?.message).toContain("agents.finder.prompt_append")
    expect(diagnostic?.message).toContain("file://./missing.md")
    expect(diagnostic?.message).toContain("file does not exist")
    expect(diagnostic?.path).toBe(join(fixture.project, ".omo", "omo.json"))
    expect(result.agents.finder?.promptAppend).toBeUndefined()
    expect(result.agents.finder).toBeDefined()
  })

  test("#given an omo config prompt_append pointing at a path that cannot be read #when loading #then a diagnostic is reported and nothing throws", () => {
    // given
    const fixture = makeFixture()
    mkdirSync(join(fixture.project, "append.md"), { recursive: true })
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      `{"agents":{"finder":{"prompt_append":"file://./append.md"},"scout":{"prompt":"Scout the repo."}}}`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    const diagnostic = result.diagnostics.find((entry) => entry.kind === "prompt_append")
    expect(diagnostic?.message).toContain("file could not be read")
    expect(result.agents.finder?.promptAppend).toBeUndefined()
    expect(result.agents.scout?.prompt).toBe("Scout the repo.")
  })

  test("#given malformed and valid frontmatter #when loading #then diagnostics are per file and valid agents still load", () => {
    // given
    const fixture = makeFixture()
    const badPath = join(fixture.project, ".senpi", "agent", "broken.md")
    writeText(badPath, "---\nmodel: [unterminated\n---\nBad")
    writeText(join(fixture.project, ".senpi", "agent", "valid.md"), agentMarkdown("valid-model", "Valid"))

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.valid?.model).toBe("valid-model")
    expect(result.agents.broken).toBeUndefined()
    expect(result.diagnostics).toContainEqual({
      kind: "frontmatter",
      path: badPath,
      message: `Malformed YAML frontmatter in ${badPath}`,
    })
  })

  test("#given project scan root is a symlink #when loading #then external agents are blocked with a read diagnostic", () => {
    // given
    const fixture = makeFixture()
    const externalRoot = join(fixture.home, "external-agents")
    const linkedRoot = join(fixture.project, ".senpi", "agent")
    const linkedPath = join(externalRoot, "agent", "linked.md")
    writeText(linkedPath, agentMarkdown("external-model", "external prompt"))
    mkdirSync(dirname(linkedRoot), { recursive: true })
    symlinkSync(externalRoot, linkedRoot, "dir")

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.linked).toBeUndefined()
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "read",
          path: linkedRoot,
          message: expect.stringContaining(linkedRoot),
        }),
      ]),
    )
    expect(result.diagnostics.find((diagnostic) => diagnostic.path === linkedRoot)?.message).toContain("symlink")
  })

  test("#given configured location is a symlink #when loading #then later scan children do not escape", () => {
    // given
    const fixture = makeFixture()
    const externalRoot = join(fixture.home, "external-agents")
    const linkedRoot = join(fixture.project, ".senpi", "agents")
    const escapedPath = join(externalRoot, "agent", "escaped.md")
    writeText(escapedPath, agentMarkdown("external-model", "external prompt"))
    mkdirSync(dirname(linkedRoot), { recursive: true })
    symlinkSync(externalRoot, linkedRoot, "dir")

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.escaped).toBeUndefined()
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "read",
          path: linkedRoot,
        }),
      ]),
    )
    expect(result.diagnostics.find((diagnostic) => diagnostic.path === linkedRoot)?.message).toContain("symlink")
  })

  test("#given broken directory symlink and valid sibling #when loading #then read diagnostic is returned and valid agent loads", () => {
    // given
    const fixture = makeFixture()
    const brokenLinkPath = join(fixture.project, ".senpi", "agent", "nested", "missing")
    writeText(join(fixture.project, ".senpi", "agent", "valid.md"), agentMarkdown("valid-model", "Valid"))
    mkdirSync(dirname(brokenLinkPath), { recursive: true })
    symlinkSync(join(fixture.project, "does-not-exist"), brokenLinkPath, "dir")

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.valid?.model).toBe("valid-model")
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "read",
          path: brokenLinkPath,
          message: expect.stringContaining(brokenLinkPath),
        }),
      ]),
    )
  })

  test("#given omo json path is a directory #when loading #then read diagnostic is returned and valid agents still load", () => {
    // given
    const fixture = makeFixture()
    const configPath = join(fixture.project, ".omo", "omo.json")
    writeText(join(fixture.project, ".senpi", "agent", "valid.md"), agentMarkdown("valid-model", "Valid"))
    mkdirSync(configPath, { recursive: true })

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.valid?.model).toBe("valid-model")
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "read",
          path: configPath,
          message: expect.stringContaining(configPath),
        }),
      ]),
    )
  })

  test("#given repeated tool allow and deny rules #when resolving a tool #then the last matching rule wins", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".pi", "agent", "guarded.md"),
      `---
tools:
  - pattern: shell
    allow: true
  - pattern: read
    action: allow
  - pattern: shell
    deny: true
---
Guarded
`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })
    const rules = result.agents.guarded?.tools ?? []

    // then
    expect(resolveToolRule(rules, "read")).toBe(true)
    expect(resolveToolRule(rules, "shell")).toBe(false)
    expect(resolveToolRule(rules, "write")).toBeUndefined()
  })

  test("#given the pi-task documented tools frontmatter shape #when loading #then the agent is kept and rules evaluate", () => {
    // given
    const fixture = makeFixture()
    const agentPath = join(fixture.project, ".senpi", "agent", "finder.md")
    writeText(
      agentPath,
      `---
description: Find facts with read-only tools
tools:
  read: allow
  write: deny
  task:
    "web-librarian": allow
  bash:
    "*": deny
    "rg *": allow
---
You are a careful finder.
`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })
    const rules = result.agents.finder?.tools ?? []

    // then
    expect(result.agents.finder).toBeDefined()
    expect(result.diagnostics.filter((diagnostic) => diagnostic.path === agentPath)).toEqual([])
    expect(resolveToolRule(rules, "read")).toBe(true)
    expect(resolveToolRule(rules, "write")).toBe(false)
    expect(resolveToolRule(rules, "task web-librarian")).toBe(true)
    expect(resolveToolRule(rules, "bash rg foo")).toBe(true)
    expect(resolveToolRule(rules, "bash ls")).toBe(false)
  })

  test("#given a string-action tools record #when loading #then the agent is not dropped with a validation diagnostic", () => {
    // given
    const fixture = makeFixture()
    const agentPath = join(fixture.project, ".pi", "agent", "reader.md")
    writeText(
      agentPath,
      `---
tools:
  read: allow
  shell: deny
---
Reader
`,
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.reader).toBeDefined()
    expect(result.diagnostics.some((diagnostic) => diagnostic.kind === "validation")).toBe(false)
    const rules = result.agents.reader?.tools ?? []
    expect(resolveToolRule(rules, "read")).toBe(true)
    expect(resolveToolRule(rules, "shell")).toBe(false)
  })

  test("#given activated Senpi agent overlays and model catalog aliases #when loading #then the Senpi profile view and concrete model chain win", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({
        agents: { finder: { model: "base" } },
        models: { quick: { model: "provider/quick", reasoningEffort: "low" } },
        "[senpi]": { agents: { finder: { model: "quick" } } },
        profiles: { focused: { "[senpi]": { agents: { finder: { model: "provider/focused" } } } } },
      }),
    )
    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project, env: { OMO_PROFILE: "focused" } })

    // then
    expect(result.agents.finder?.model).toBe("provider/focused")
  })

  test("#given snake case omo agent keys #when loading #then fields normalize to camelCase definitions", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({
        agents: {
          planner: {
            execution_mode: "process",
            allowed_subagents: ["worker"],
            disallowed_tools: ["shell"],
            max_depth: 2,
            max_turns: 9,
          },
        },
      }),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.agents.planner?.executionMode).toBe("process")
    expect(result.agents.planner?.allowedSubagents).toEqual(["worker"])
    expect(result.agents.planner?.disallowedTools).toEqual(["shell"])
    expect(result.agents.planner?.maxDepth).toBe(2)
    expect(result.agents.planner?.maxTurns).toBe(9)
  })

  test("#given a category named after a builtin agent and no agents entry #when loading #then a diagnostic names the ignored category key and the agents key to use", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ categories: { "plan-consultant": { models: [{ model: "provider/sonnet" }] } } }),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.diagnostics).toContainEqual({
      kind: "category_shadows_agent",
      path: "(merged omo config)",
      message:
        'categories."plan-consultant" is not read for subagent_type "plan-consultant" spawns (categories only route task(category: ...)), so that agent runs its default model chain. Move the chain to the agent: "agents": { "plan-consultant": { "models": [{"model":"provider/sonnet"}] } }. If you also use task(category: "plan-consultant") on purpose, the key keeps working there; giving the agent its own models silences this warning',
      issuePaths: ["categories.plan-consultant"],
    })
  })

  test("#given a category whose name matches no agent #when loading #then no category-shadow diagnostic is produced", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ categories: { quick: { model: "provider/quick" } } }),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.diagnostics.filter((diagnostic) => diagnostic.kind === "category_shadows_agent")).toEqual([])
  })

  test("#given a category named after a user-defined markdown agent without its own model #when loading #then the category-shadow diagnostic names that agent", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".senpi", "agents", "agents", "finder.md"),
      "---\ndescription: finder agent\n---\nfind things\n",
    )
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ categories: { finder: { model: "provider/other" } } }),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.kind === "category_shadows_agent")
        .map((diagnostic) => diagnostic.message),
    ).toEqual([
      'categories."finder" is not read for subagent_type "finder" spawns (categories only route task(category: ...)), so that agent runs its default model chain. Move the chain to the agent: "agents": { "finder": { "models": ["provider/other"] } }. If you also use task(category: "finder") on purpose, the key keeps working there; giving the agent its own models silences this warning',
    ])
  })

  test("#given a category named after a markdown agent that declares its own model #when loading #then no category-shadow diagnostic is produced", () => {
    // given
    const fixture = makeFixture()
    writeText(
      join(fixture.project, ".senpi", "agents", "agents", "finder.md"),
      agentMarkdown("provider/finder", "find things"),
    )
    writeText(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ categories: { finder: { model: "provider/other" } } }),
    )

    // when
    const result = loadAgents({ homeDir: fixture.home, projectDir: fixture.project })

    // then
    expect(result.diagnostics.filter((diagnostic) => diagnostic.kind === "category_shadows_agent")).toEqual([])
  })
})
