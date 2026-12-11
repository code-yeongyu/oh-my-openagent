import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiOmoConfig, resolveSenpiAgentPromptAppends } from "./index"

const roots: string[] = []

function fixture(): { readonly home: string; readonly project: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-senpi-config-resolution-"))
  roots.push(root)
  const home = join(root, "home")
  const project = join(home, "project")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(project, { recursive: true })
  return { home, project }
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify(config), "utf8")
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

describe("loadSenpiOmoConfig", () => {
  test("#given an agent model without a provider #when resolved #then a diagnostic names the ignored setting (#11763)", () => {
    // given
    const { home, project } = fixture()
    writeConfig(home, {
      models: { opus: { model: "anthropic/claude-opus-5-5" } },
      agents: {
        "plan-consultant": { model: "claude-opus-5-5", models: ["claude-fable-5-1", "anthropic/claude-opus-5-5"] },
        oracle: { model: "opus" },
        explore: { model: "anthropic/claude-haiku-5-5" },
      },
    })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })

    // then
    expect(result.diagnostics.map((diagnostic) => [diagnostic.kind, diagnostic.path])).toEqual([
      ["validation", "agents.plan-consultant.model"],
      ["validation", "agents.plan-consultant.models.0"],
    ])
    expect(result.diagnostics[0]?.message).toContain("claude-opus-5-5")
    expect(result.config.agents?.["oracle"]?.model).toBe("anthropic/claude-opus-5-5")
  })

  test("#given the current top-level-only Senpi categories and agents config #when resolved #then it preserves the established configuration exactly", () => {
    // given
    const { home, project } = fixture()
    writeConfig(home, {
      categories: {
        quick: { model: "kimi-coding/kimi-for-coding-highspeed-unlocked", reasoningEffort: "minimal" },
        "deep-low": { fallback_models: ["chatgpt-subscription/gpt-5.6-terra"] },
      },
      agents: {
        explore: { model: "kimi-coding/kimi-for-coding-highspeed", models: ["chatgpt-subscription/gpt-5.6-luna-fast"] },
        oracle: { model: "chatgpt-subscription/gpt-5.6-sol", reasoningEffort: "max" },
      },
    })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })

    // then
    expect(result.diagnostics).toEqual([])
    expect(result.config.categories).toEqual({
      quick: { model: "kimi-coding/kimi-for-coding-highspeed-unlocked", reasoning: "minimal" },
      "deep-low": { fallback_models: ["chatgpt-subscription/gpt-5.6-terra"] },
    })
    expect(result.config.agents).toEqual({
      explore: { model: "kimi-coding/kimi-for-coding-highspeed", models: ["chatgpt-subscription/gpt-5.6-luna-fast"] },
      oracle: { model: "chatgpt-subscription/gpt-5.6-sol", reasoning: "max" },
    })
  })

  test("#given base and activated Senpi profile category settings #when resolved #then the Senpi profile override wins", () => {
    // given
    const { home, project } = fixture()
    writeConfig(home, {
      categories: { quick: { model: "base/model" } },
      "[senpi]": { categories: { quick: { model: "senpi/model" } } },
      profiles: {
        focused: { "[senpi]": { categories: { quick: { model: "profile/model" } } } },
      },
    })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home, OMO_PROFILE: "focused" }, platform: "linux" })

    // then
    expect(result.profile).toBe("focused")
    expect(result.config.categories?.quick?.model).toBe("profile/model")
  })

  test("#given catalog names in category and agent model chains #when resolved #then concrete model references and inherited attributes reach Senpi", () => {
    // given
    const { home, project } = fixture()
    writeConfig(home, {
      models: { fast: { model: "provider/fast", reasoningEffort: "low", variant: "rapid" } },
      categories: { quick: { fallback_models: ["fast"], model: "fast" } },
      agents: { finder: { model: "fast", models: ["fast"] } },
    })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })

    // then
    // reasoningEffort outranks variant, so the catalog entry resolves to the canonical level only
    expect(result.config.categories?.quick).toEqual({
      fallback_models: [{ model: "provider/fast", reasoning: "low" }],
      model: "provider/fast",
      reasoning: "low",
    })
    expect(result.config.agents?.finder).toEqual({
      model: "provider/fast",
      models: [{ model: "provider/fast", reasoning: "low" }],
      reasoning: "low",
    })
  })

  test("#given an agent prompt_append file URI #when the Senpi config loads #then the config keeps the reference and the agent resolution holds the content", () => {
    // given
    const { home, project } = fixture()
    writeFileSync(join(home, ".omo", "append.md"), "Prefer the smallest correct change.", "utf8")
    writeConfig(home, {
      agents: {
        explore: { model: "kimi-coding/kimi-for-coding-highspeed", prompt_append: "file://~/.omo/append.md" },
      },
    })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
    const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

    // then
    expect(result.diagnostics).toEqual([])
    expect(result.config.agents?.explore?.prompt_append).toBe("file://~/.omo/append.md")
    expect(appends).toEqual({ appends: { explore: "Prefer the smallest correct change." }, diagnostics: [] })
  })

  test("#given an agent prompt_append file URI that cannot be resolved #when the agent resolution runs #then a diagnostic names it and no append is produced", () => {
    // given
    const { home, project } = fixture()
    writeConfig(home, { agents: { explore: { model: "kimi-coding/x", prompt_append: "file://~/.omo/missing.md" } } })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
    const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

    // then
    expect(appends.appends).toEqual({})
    expect(appends.diagnostics).toHaveLength(1)
    expect(appends.diagnostics[0]?.message).toContain("agents.explore.prompt_append")
    expect(appends.diagnostics[0]?.message).toContain("file does not exist")
    expect(appends.diagnostics[0]?.path).toBe(join(home, ".omo", "omo.jsonc"))
    expect(result.config.agents?.explore?.model).toBe("kimi-coding/x")
  })

  test("#given a project config whose prompt_append points into ~/.omo #when the agent resolution runs #then the path is rejected", () => {
    // given
    const { home, project } = fixture()
    writeFileSync(join(home, ".omo", "notes.md"), "user-only content", "utf8")
    mkdirSync(join(project, ".omo"), { recursive: true })
    writeFileSync(
      join(project, ".omo", "omo.json"),
      JSON.stringify({ agents: { explore: { prompt: "Explore.", prompt_append: "file://~/.omo/notes.md" } } }),
      "utf8",
    )

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
    const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

    // then
    expect(appends.appends).toEqual({})
    expect(appends.diagnostics[0]?.message).toContain("resolved outside the allowed roots")
    expect(appends.diagnostics[0]?.path).toBe(join(project, ".omo", "omo.json"))
  })

  test("#given a user config whose prompt_append points at the engine's agent directory #when the agent resolution runs #then the path is rejected", () => {
    // given
    const { home, project } = fixture()
    mkdirSync(join(home, ".omo", "agent"), { recursive: true })
    writeFileSync(join(home, ".omo", "agent", "auth.json"), "engine-credentials", "utf8")
    writeConfig(home, { agents: { explore: { prompt: "Explore.", prompt_append: "file://~/.omo/agent/auth.json" } } })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
    const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

    // then
    expect(appends.appends).toEqual({})
    expect(appends.diagnostics[0]?.message).toContain("resolved outside the allowed roots")
  })

  test("#given a user config whose prompt_append points into an agent directory named by OMO_CODING_AGENT_DIR #when the agent resolution runs #then the path is rejected", () => {
    // given
    const { home, project } = fixture()
    const custom = join(home, ".omo", "custom-agent")
    mkdirSync(custom, { recursive: true })
    writeFileSync(join(custom, "auth.json"), "synthetic engine state", "utf8")
    writeConfig(home, {
      agents: { explore: { prompt: "Explore.", prompt_append: "file://~/.omo/custom-agent/auth.json" } },
    })
    const env = { HOME: home, OMO_CODING_AGENT_DIR: custom }

    // when
    const appends = resolveSenpiAgentPromptAppends(loadSenpiOmoConfig({ cwd: project, env, platform: "linux" }), {
      cwd: project,
      env,
    })

    // then
    expect(appends.appends).toEqual({})
    expect(appends.diagnostics[0]?.message).toContain("resolved outside the allowed roots")
  })

  test("#given a legacy flat ~/.omo layout #when a user prompt_append names its state file or its sessions #then both are rejected while a prompt subdirectory still loads", () => {
    // given
    const { home, project } = fixture()
    const flat = join(home, ".omo")
    writeFileSync(join(flat, "settings.json"), "{}", "utf8")
    writeFileSync(join(flat, "auth.json"), "synthetic engine state", "utf8")
    mkdirSync(join(flat, "sessions"), { recursive: true })
    writeFileSync(join(flat, "sessions", "s.jsonl"), "synthetic transcript", "utf8")
    mkdirSync(join(flat, "prompts"), { recursive: true })
    writeFileSync(join(flat, "prompts", "explore.md"), "Read first.", "utf8")
    writeConfig(home, {
      agents: {
        explore: { prompt: "Explore.", prompt_append: "file://~/.omo/prompts/explore.md" },
        oracle: { prompt: "Advise.", prompt_append: "file://~/.omo/auth.json" },
        librarian: { prompt: "Look up.", prompt_append: "file://~/.omo/sessions/s.jsonl" },
      },
    })

    // when
    const appends = resolveSenpiAgentPromptAppends(
      loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" }),
      {
        cwd: project,
        env: { HOME: home },
      },
    )

    // then
    expect(appends.appends).toEqual({ explore: "Read first." })
    expect(
      appends.diagnostics.map((diagnostic) => diagnostic.message.includes("resolved outside the allowed roots")),
    ).toEqual([true, true])
  })

  // Security contract: the append is read through symlinks, so an in-project link to an outside file (a key, a
  // credential) must never reach a child's instructions.
  test.skipIf(process.platform === "win32")(
    "#given a project-local prompt_append symlink to a file outside the allowed roots #when the agent resolution runs #then the append is rejected",
    () => {
      // given
      const { home, project } = fixture()
      const outside = join(home, "..", "outside-secret.txt")
      writeFileSync(outside, "PRIVATE KEY", "utf8")
      symlinkSync(outside, join(project, "append.md"))
      writeConfig(home, { agents: { explore: { model: "kimi-coding/x", prompt_append: "file://./append.md" } } })

      // when
      const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
      const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

      // then
      expect(appends.appends).toEqual({})
      expect(appends.diagnostics[0]?.message).toContain("resolved outside the allowed roots")
    },
  )

  test("#given a prompt_append path that cannot be read as a file #when the agent resolution runs #then no append is produced and nothing throws", () => {
    // given
    const { home, project } = fixture()
    mkdirSync(join(home, ".omo", "append-dir.md"), { recursive: true })
    writeConfig(home, { agents: { explore: { prompt_append: "file://~/.omo/append-dir.md" } } })

    // when
    const result = loadSenpiOmoConfig({ cwd: project, env: { HOME: home }, platform: "linux" })
    const appends = resolveSenpiAgentPromptAppends(result, { cwd: project, env: { HOME: home } })

    // then
    expect(appends.appends).toEqual({})
    expect(appends.diagnostics[0]?.message).toContain("file could not be read")
  })
})
