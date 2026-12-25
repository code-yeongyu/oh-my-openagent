// allow: SIZE_OK - migration scenarios share one temp Codex-home harness across legacy TOML shapes; this release only adds config cases and future additions should split by migration family.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fsPromises from "node:fs/promises"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

import { removeUnsupportedRootMultiAgentMode } from "../scripts/migrate-codex-config/multi-agent-mode-guard.mjs"
import { forceDisableMultiAgentV2 } from "../scripts/migrate-codex-config/multi-agent-v2-guard.mjs"
import { ensureCodexReasoningConfig, migrateCodexConfig } from "../scripts/migrate-codex-config.mjs"

function parseTomlWithPython(config) {
  const python = resolvePython()
  const result = spawnSync(
    python,
    ["-c", ["import json, sys, tomllib", "print(json.dumps(tomllib.loads(sys.stdin.read())))"].join("; ")],
    { encoding: "utf8", input: config },
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function resolvePython() {
  for (const command of ["python3", "python"]) {
    const result = spawnSync(command, ["-c", "import tomllib"], { encoding: "utf8" })
    if (result.status === 0) return command
  }
  assert.fail("Python with tomllib is required for TOML parse assertions")
}

test("#given stale root reasoning config #when ensuring config #then replaces stale values without duplicate keys", () => {
  const result = ensureCodexReasoningConfig(
    [
      'model = "gpt-5.5"',
      "model_context_window = 272000",
      'model_reasoning_effort = "low"',
      'plan_mode_reasoning_effort = "medium"',
      "",
      "[features]",
      "plugins = true",
      "",
    ].join("\n"),
  )

  assert.equal(result.match(/^model\s*=/gm)?.length, 1)
  assert.equal(result.match(/^model_context_window\s*=/gm)?.length, 1)
  assert.equal(result.match(/^model_reasoning_effort\s*=/gm)?.length, 1)
  assert.equal(result.match(/^plan_mode_reasoning_effort\s*=/gm)?.length, 1)
  assert.match(result, /model = "gpt-6.3-astra"/)
  assert.match(result, /model_context_window = 600000/)
  assert.match(result, /model_reasoning_effort = "high"/)
  assert.match(result, /plan_mode_reasoning_effort = "xhigh"/)
  assert.doesNotMatch(result, /gpt-5\.2/)
  assert.match(result, /\[features\]/)
})

test("#given section settings reuse managed root keys #when ensuring config #then section settings are preserved", () => {
  const result = ensureCodexReasoningConfig(
    [
      'model = "gpt-5.5"',
      "model_context_window = 272000",
      "",
      "[model_providers.openai]",
      'model = "provider-scoped-value"',
      "model_context_window = 123456",
      "",
      "[profiles.review]",
      'model_reasoning_effort = "medium"',
      'plan_mode_reasoning_effort = "medium"',
      "",
    ].join("\n"),
  )

  assert.match(result, /^model = "gpt-6.3-astra"$/m)
  assert.match(result, /^model_context_window = 600000$/m)
  assert.match(result, /\[model_providers\.openai\]\nmodel = "provider-scoped-value"\nmodel_context_window = 123456/)
  assert.match(result, /\[profiles\.review\]\nmodel_reasoning_effort = "medium"\nplan_mode_reasoning_effort = "medium"/)
})

test("#given project .codex is a symlink #when migrating #then project config is skipped", async (t) => {
  if (!(await canCreateSymlink("dir"))) t.skip("symbolic links are unavailable in this environment")

  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-symlink-dir-"))
  const codexHome = join(root, "codex-home")
  const project = join(root, "project")
  const projectNested = join(project, "nested")
  const projectCodexDirectory = join(root, "project-codex-real")
  const projectConfigTarget = join(projectCodexDirectory, "config.toml")
  const projectConfig = join(project, ".codex", "config.toml")

  await mkdir(codexHome, { recursive: true })
  await mkdir(projectCodexDirectory, { recursive: true })
  await mkdir(dirname(projectConfigTarget), { recursive: true })
  await mkdir(projectNested, { recursive: true })
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')
  await writeFile(projectConfigTarget, 'model = "gpt-5.4"\nmodel_context_window = 272000\n')
  await rm(join(project, ".codex"), { recursive: true, force: true })
  await symlink(projectCodexDirectory, join(project, ".codex"), "dir")

  const result = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
    },
    cwd: projectNested,
  })

  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.match(await readFile(projectConfig, "utf8"), /model = "gpt-5\.4"/)
})

test("#given project config.toml is a symlink #when migrating #then project config is skipped", async (t) => {
  if (!(await canCreateSymlink("file"))) t.skip("symbolic links are unavailable in this environment")

  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-symlink-file-"))
  const codexHome = join(root, "codex-home")
  const project = join(root, "project")
  const projectConfigDirectory = join(project, ".codex")
  const projectConfig = join(projectConfigDirectory, "config.toml")
  const realConfigSource = join(root, "shared-config.toml")

  await mkdir(codexHome, { recursive: true })
  await mkdir(projectConfigDirectory, { recursive: true })
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')
  await writeFile(realConfigSource, 'model = "gpt-5.4"\nmodel_context_window = 272000\n')
  await symlink(realConfigSource, projectConfig, "file")

  const result = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
    },
    cwd: project,
  })

  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.match(await readFile(realConfigSource, "utf8"), /model = "gpt-5\.4"/)
})

test("#given global and project-local stale Codex configs #when migrating #then both configs are forced to current defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-migration-"))
  const codexHome = join(root, "codex-home")
  const project = join(root, "project", "nested")
  const projectConfig = join(root, "project", ".codex", "config.toml")
  await mkdir(codexHome, { recursive: true })
  await mkdir(dirname(projectConfig), { recursive: true })
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')
  await writeFile(projectConfig, 'model = "gpt-5.5"\nmodel_context_window = 272000\n')

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: project,
  })

  assert.deepEqual(result.changed.sort(), [join(codexHome, "config.toml"), projectConfig].sort())
  assert.match(await readFile(join(codexHome, "config.toml"), "utf8"), /model = "gpt-6.3-astra"/)
  assert.match(await readFile(projectConfig, "utf8"), /model_context_window = 600000/)
})

test("#given model catalog is unavailable and stale 272k config #when migrating #then fallback catalog still upgrades it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-fallback-catalog-"))
  const codexHome = join(root, "codex-home")
  const missingCatalog = join(root, "missing-model-catalog.json")
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')

  const result = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_PATH: missingCatalog,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
    },
    cwd: root,
  })

  const content = await readFile(join(codexHome, "config.toml"), "utf8")
  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.match(content, /model = "gpt-6.3-astra"/)
  assert.match(content, /model_context_window = 600000/)
})

test("#given model catalog is malformed and stale config #when migrating #then fallback catalog still upgrades it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-malformed-catalog-"))
  const codexHome = join(root, "codex-home")
  const catalogPath = join(root, "model-catalog.json")
  await mkdir(codexHome, { recursive: true })
  await writeFile(catalogPath, "{not-json")
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')

  const result = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_PATH: catalogPath,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
    },
    cwd: root,
  })

  const content = await readFile(join(codexHome, "config.toml"), "utf8")
  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.match(content, /model = "gpt-6.3-astra"/)
  assert.match(content, /model_context_window = 600000/)
})

for (const catalogSource of ["shipped", "fallback"]) {
  for (const [installedModel, window, expectedModel] of [
    ["gpt-6-astra", 600000, "gpt-6.3-astra"],
    ["gpt-6-astra", 400000, "gpt-6-astra"],
    ["gpt-6.2-astra", 600000, "gpt-6.3-astra"],
    ["gpt-6.2-astra", 400000, "gpt-6.2-astra"],
  ]) {
    test(`#given ${installedModel} at ${window} without managed state and the ${catalogSource} catalog #when migrating #then root model is ${expectedModel}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "lazycodex-config-astra-provenance-"))
      const codexHome = join(root, "codex-home")
      await mkdir(codexHome, { recursive: true })
      const configPath = join(codexHome, "config.toml")
      await writeFile(
        configPath,
        [
          `model = "${installedModel}"`,
          `model_context_window = ${window}`,
          'model_reasoning_effort = "high"',
          'plan_mode_reasoning_effort = "xhigh"',
          "",
        ].join("\n"),
      )

      await migrateCodexConfig({
        env: {
          CODEX_HOME: codexHome,
          LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
          ...(catalogSource === "fallback" ? { LAZYCODEX_MODEL_CATALOG_PATH: join(root, "missing.json") } : {}),
        },
        cwd: root,
      })

      const parsed = parseTomlWithPython(await readFile(configPath, "utf8"))
      assert.equal(parsed.model, expectedModel)
      assert.equal(parsed.model_context_window, window)
    })
  }
}

test("#given user-customized Codex model config #when migrating #then user values are preserved without root multi-agent mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-custom-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  await writeFile(
    join(codexHome, "config.toml"),
    [
      'model = "gpt-5.4"',
      "model_context_window = 123456",
      'model_reasoning_effort = "medium"',
      'plan_mode_reasoning_effort = "medium"',
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "",
    ].join("\n"),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(join(codexHome, "config.toml"), "utf8")
  assert.deepEqual(result.changed, [])
  assert.deepEqual(result.modeChanged, [])
  assert.match(content, /model = "gpt-5\.4"/)
  assert.match(content, /model_context_window = 123456/)
  assert.match(content, /model_reasoning_effort = "medium"/)
  assert.match(content, /plan_mode_reasoning_effort = "medium"/)
  assert.doesNotMatch(content, /^\s*multi_agent_mode\s*=/m)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.match(content, /\[features\.multi_agent_v2\][\s\S]*?enabled = false/)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
})

test("#given managed config state is malformed #when migrating #then migration ignores stale state safely", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-malformed-state-"))
  const codexHome = join(root, "codex-home")
  const statePath = join(root, "model-state.json")
  await mkdir(codexHome, { recursive: true })
  await writeFile(statePath, "[broken-json")
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: statePath },
    cwd: root,
  })

  const content = await readFile(join(codexHome, "config.toml"), "utf8")
  const state = JSON.parse(await readFile(statePath, "utf8"))
  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.match(content, /model_context_window = 600000/)
  assert.equal(state.files[join(codexHome, "config.toml")].managed, true)
})

test("#given managed config state path has surrounding whitespace #when migrating #then trimmed state path is used", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-trimmed-state-"))
  const codexHome = join(root, "codex-home")
  const statePath = join(root, "model-state.json")
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, "config.toml"), 'model = "gpt-5.5"\nmodel_context_window = 272000\n')

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: `  ${statePath}  ` },
    cwd: root,
  })

  const state = JSON.parse(await readFile(statePath, "utf8"))
  assert.deepEqual(result.changed, [join(codexHome, "config.toml")])
  assert.equal(state.files[join(codexHome, "config.toml")].managed, true)
})

test("#given managed catalog state #when catalog version advances #then only previously managed config is updated", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-catalog-state-"))
  const codexHome = join(root, "codex-home")
  const catalogPath = join(root, "catalog.json")
  const statePath = join(root, "model-state.json")
  await mkdir(codexHome, { recursive: true })
  await writeFile(
    catalogPath,
    JSON.stringify(
      {
        version: "test.v1",
        current: {
          model: "gpt-5.4",
          model_context_window: 1000000,
          model_reasoning_effort: "high",
          plan_mode_reasoning_effort: "xhigh",
        },
        managedProfiles: [],
      },
      null,
      2,
    ),
  )

  const first = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_PATH: catalogPath,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: statePath,
    },
    cwd: root,
  })
  await writeFile(
    catalogPath,
    JSON.stringify(
      {
        version: "test.v2",
        current: {
          model: "gpt-5.5",
          model_context_window: 400000,
          model_reasoning_effort: "high",
          plan_mode_reasoning_effort: "xhigh",
        },
        managedProfiles: [],
      },
      null,
      2,
    ),
  )
  const second = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_PATH: catalogPath,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: statePath,
    },
    cwd: root,
  })

  const content = await readFile(join(codexHome, "config.toml"), "utf8")
  assert.deepEqual(first.changed, [join(codexHome, "config.toml")])
  assert.deepEqual(second.changed, [join(codexHome, "config.toml")])
  assert.match(content, /model = "gpt-5\.5"/)
  assert.match(content, /model_context_window = 400000/)
})

test("#given config already matches current catalog #when catalog version advances for role-only changes #then managed state is preserved", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-config-current-managed-"))
  const codexHome = join(root, "codex-home")
  const catalogPath = join(root, "catalog.json")
  const statePath = join(root, "model-state.json")
  const configPath = join(codexHome, "config.toml")
  await mkdir(codexHome, { recursive: true })
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      "model_context_window = 400000",
      'model_reasoning_effort = "high"',
      'plan_mode_reasoning_effort = "xhigh"',
      'multi_agent_mode = "proactive"',
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "",
    ].join("\n"),
  )
  await writeFile(
    catalogPath,
    JSON.stringify(
      {
        version: "test.role-only",
        current: {
          model: "gpt-5.5",
          model_context_window: 400000,
          model_reasoning_effort: "high",
          plan_mode_reasoning_effort: "xhigh",
        },
        roles: { verifier: { model: "gpt-5.5", model_reasoning_effort: "high" } },
        managedProfiles: [],
      },
      null,
      2,
    ),
  )

  const result = await migrateCodexConfig({
    env: {
      CODEX_HOME: codexHome,
      LAZYCODEX_MODEL_CATALOG_PATH: catalogPath,
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: statePath,
    },
    cwd: root,
  })

  const state = JSON.parse(await readFile(statePath, "utf8"))
  assert.deepEqual(result.changed, [configPath])
  assert.deepEqual(result.modeChanged, [configPath])
  assert.equal(state.files[configPath].managed, true)
  assert.equal(state.files[configPath].catalogVersion, "test.role-only")
  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*multi_agent_mode\s*=/m)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
})

test("#given stale Context7 placeholder MCP config #when migrating #then removes it and keeps plugin policy", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-context7-placeholder-cleanup-"))
  const codexHome = join(root, "codex-home")
  const configPath = join(codexHome, "config.toml")
  await mkdir(codexHome, { recursive: true })
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      "model_context_window = 400000",
      'model_reasoning_effort = "high"',
      'plan_mode_reasoning_effort = "xhigh"',
      "",
      "[mcp_servers.context7] # stale npx package from old docs",
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp", "--api-key", "YOUR_API_KEY"]',
      "startup_timeout_sec = 20",
      "",
      '[plugins."omo@sisyphuslabs".mcp_servers.context7]',
      "enabled = true",
      "",
    ].join("\n"),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(configPath, "utf8")
  assert.deepEqual(result.changed, [configPath])
  assert.doesNotMatch(content, /\[mcp_servers\.context7\]/)
  assert.doesNotMatch(content, /@upstash\/context7-mcp/)
  assert.doesNotMatch(content, /YOUR_API_KEY/)
  assert.match(content, /\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\][\s\S]*?enabled = true/)
})

test("#given real Context7 API key and placeholder comment #when migrating #then preserves user server settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-context7-real-key-"))
  const codexHome = join(root, "codex-home")
  const configPath = join(codexHome, "config.toml")
  await mkdir(codexHome, { recursive: true })
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      "model_context_window = 400000",
      'model_reasoning_effort = "high"',
      'plan_mode_reasoning_effort = "xhigh"',
      "",
      "[mcp_servers.context7]",
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp", "--api-key", "ctx7sk_live_example"] # replace YOUR_API_KEY in docs only',
      "startup_timeout_sec = 20",
      "",
      '[plugins."omo@sisyphuslabs".mcp_servers.context7]',
      "enabled = true",
      "",
    ].join("\n"),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(configPath, "utf8")
  assert.deepEqual(result.changed, [configPath])
  assert.match(content, /\[mcp_servers\.context7\]/)
  assert.match(content, /ctx7sk_live_example/)
  assert.match(content, /replace YOUR_API_KEY in docs only/)
  assert.match(content, /\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\][\s\S]*?enabled = true/)
})

test("#given multi_agent_v2 enabled #when forcing disable #then flips the flag to false", () => {
  const config = [
    'model = "gpt-5.5"',
    'model_reasoning_effort = "high"',
    "",
    "[features.multi_agent_v2]",
    "enabled = true",
    "max_concurrent_threads_per_session = 10000",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.match(result, /enabled = false/)
  assert.doesNotMatch(result, /enabled = true/)
  assert.match(result, /max_concurrent_threads_per_session = 10000/)
})

test("#given no multi_agent_v2 section #when forcing disable #then appends a disabled section", () => {
  const config = ['model = "gpt-5.5"', 'model_reasoning_effort = "high"', "", "[features]", "plugins = true", ""].join(
    "\n",
  )

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.match(result, /\[features\.multi_agent_v2\]\nenabled = false\n/)
  assert.match(result, /plugins = true/)
})

test("#given multi_agent_v2 section without enabled key #when forcing disable #then inserts enabled = false", () => {
  const config = [
    'model = "gpt-5.5"',
    "",
    "[features.multi_agent_v2]",
    "max_concurrent_threads_per_session = 10000",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.match(result, /\[features\.multi_agent_v2\]\nenabled = false\n/)
  assert.match(result, /max_concurrent_threads_per_session = 10000/)
})

test("#given [features] boolean shorthand multi_agent_v2 = true #when forcing disable #then removes it and appends a disabled section", () => {
  const config = ['model = "gpt-5.5"', "", "[features]", "plugins = true", "multi_agent_v2 = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.doesNotMatch(result, /^multi_agent_v2\s*=/m)
  assert.match(result, /\[features\.multi_agent_v2\]\nenabled = false\n/)
  assert.match(result, /plugins = true/)
})

test("#given multi_agent_v2 enabled #when forcing disable #then annotates the managed section with the upstream issue and opt-out", () => {
  const config = ['model = "gpt-5.5"', "", "[features.multi_agent_v2]", "enabled = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.match(result, /openai\/codex#26753/)
  assert.match(result, /LAZYCODEX_CONFIG_MIGRATION_DISABLED=1/)
  assert.match(result, /^#[^\n]*\n(?:#[^\n]*\n)*\[features\.multi_agent_v2\]/m)
})

test("#given no multi_agent_v2 section #when forcing disable #then annotates the appended section", () => {
  const config = ['model = "gpt-5.5"', ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.match(result, /openai\/codex#26753/)
  assert.match(result, /^#[^\n]*\n(?:#[^\n]*\n)*\[features\.multi_agent_v2\]\nenabled = false\n/m)
})

test("#given an annotated managed section #when forcing disable runs again #then does not duplicate the comment", () => {
  const config = ['model = "gpt-5.5"', "", "[features.multi_agent_v2]", "enabled = true", ""].join("\n")

  const annotated = forceDisableMultiAgentV2(config, { multiAgentVersion: null })
  const rerun = forceDisableMultiAgentV2(`${annotated.replace("enabled = false", "enabled = true")}`, {
    multiAgentVersion: null,
  })

  const markers = rerun.match(/openai\/codex#26753/g) ?? []
  assert.equal(markers.length, 1)
  assert.match(rerun, /enabled = false/)
})

test("#given [features] boolean shorthand multi_agent_v2 = false #when forcing disable #then rewrites to the non-conflicting disabled table", () => {
  const config = ['model = "gpt-5.5"', "", "[features]", "multi_agent_v2 = false", "plugins = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })
  const parsed = parseTomlWithPython(result)

  assert.doesNotMatch(result, /^\s*multi_agent_v2\s*=/m)
  assert.equal((result.match(/\[features\.multi_agent_v2\]/g) ?? []).length, 1)
  assert.equal(parsed.features.plugins, true)
  assert.equal(parsed.features.multi_agent_v2.enabled, false)
})

test("#given multi_agent_v2 already disabled #when forcing disable #then returns config unchanged", () => {
  const config = [
    'model = "gpt-5.5"',
    'model_reasoning_effort = "high"',
    "",
    "[features.multi_agent_v2]",
    "enabled = false",
    "max_concurrent_threads_per_session = 10000",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null })

  assert.equal(result, config)
})

test("#given global config without multi_agent_v2 section #when full migration runs #then writes a disabled section on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-guard-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(configPath, ['model = "gpt-5.5"', 'model_reasoning_effort = "high"', ""].join("\n"))

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  assert.deepEqual(result.changed, [configPath])
  assert.deepEqual(result.modeChanged, [])
  const content = await readFile(configPath, "utf8")
  assert.match(content, /\[features\.multi_agent_v2\][\s\S]*?enabled = false/)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.doesNotMatch(content, /^\s*multi_agent_mode\s*=/m)
})

test("#given global config starts with inline-comment features table #when full migration runs #then managed root settings stay at TOML root", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-root-settings-inline-features-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(configPath, ["[features] # keep comment", "plugins = true", ""].join("\n"))

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  assert.deepEqual(result.changed, [configPath])
  const content = await readFile(configPath, "utf8")
  const parsed = parseTomlWithPython(content)
  assert.equal("multi_agent_mode" in parsed, false)
  assert.equal(parsed.model, "gpt-6.3-astra")
  assert.equal(parsed.model_context_window, 600000)
  assert.equal(parsed.model_reasoning_effort, "high")
  assert.equal(parsed.plan_mode_reasoning_effort, "xhigh")
  assert.equal(parsed.features.plugins, true)
  assert.equal("multi_agent_mode" in parsed.features, false)
  assert.equal("model" in parsed.features, false)
  assert.equal("model_context_window" in parsed.features, false)
  assert.match(content, /^model = "gpt-6.3-astra"\nmodel_context_window = 600000/m)
  assert.doesNotMatch(content, /^\s*multi_agent_mode\s*=/m)
  assert.match(content, /\[features\] # keep comment\nplugins = true/)
})

test("#given queue multi-agent mode #when removing unsupported root key #then deletes root setting", () => {
  const config = ['multi_agent_mode = "queue"', "", "[features]", "multi_agent = true", ""].join("\n")

  const result = removeUnsupportedRootMultiAgentMode(config)

  assert.doesNotMatch(result, /^\s*multi_agent_mode\s*=/m)
  assert.doesNotMatch(result, /multi_agent_mode = "queue"/)
  assert.match(result, /\[features\]/)
})

test("#given proactive multi-agent mode #when removing unsupported root key #then deletes root setting", () => {
  const config = [
    'multi_agent_mode = "proactive" # user already opted in',
    "",
    "[features]",
    "multi_agent = true",
    "",
  ].join("\n")

  const result = removeUnsupportedRootMultiAgentMode(config)

  assert.doesNotMatch(result, /^\s*multi_agent_mode\s*=/m)
  assert.match(result, /\[features\]/)
})

test("#given inline-comment features table #when removing unsupported root key #then config stays unchanged", () => {
  const config = ["[features] # keep comment", "multi_agent = true", ""].join("\n")

  const result = removeUnsupportedRootMultiAgentMode(config)
  const parsed = parseTomlWithPython(result)

  assert.equal(result, config)
  assert.equal("multi_agent_mode" in parsed, false)
  assert.equal(parsed.features.multi_agent, true)
})

test("#given indented root proactive mode #when removing unsupported root key #then no root setting remains", () => {
  const config = [
    '  multi_agent_mode = "proactive" # user already opted in',
    "",
    "[features] # keep comment",
    "multi_agent = true",
    "",
  ].join("\n")

  const result = removeUnsupportedRootMultiAgentMode(config)

  assert.equal(result.match(/multi_agent_mode\s*=/g)?.length ?? 0, 0)
  assert.match(result, /^\[features\] # keep comment$/m)
})

test("#given global config with forced multi_agent_v2 #when full migration runs #then disables it on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-guard-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      'model_reasoning_effort = "high"',
      "",
      "[features.multi_agent_v2]",
      "enabled = true",
      "max_concurrent_threads_per_session = 10000",
      "",
    ].join("\n"),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  assert.deepEqual(result.changed, [configPath])
  const content = await readFile(configPath, "utf8")
  assert.match(content, /enabled = false/)
  assert.doesNotMatch(content, /enabled = true/)
  assert.match(content, /max_concurrent_threads_per_session = 10000/)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
})

test("#given enabled = true with an inline comment #when forcing disable #then flips to false and preserves the comment", () => {
  const config = ["[features.multi_agent_v2]", "enabled = true # tuned by me", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.match(result, /^enabled = false # tuned by me$/m)
  assert.doesNotMatch(result, /enabled = true/)
  assert.equal((result.match(/^\s*enabled\s*=/gm) ?? []).length, 1)
  assert.equal((result.match(/\[features\.multi_agent_v2\]/g) ?? []).length, 1)
})

test("#given a section header with an inline comment #when forcing disable #then patches in place without duplicating the table", () => {
  const config = ["[features.multi_agent_v2] # pinned by me", "enabled = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.equal((result.match(/\[features\.multi_agent_v2\]/g) ?? []).length, 1)
  assert.match(result, /enabled = false/)
  assert.doesNotMatch(result, /enabled = true/)
  assert.match(result, /# pinned by me/)
})

test("#given an already-guarded commented config #when re-running #then output is byte-identical", () => {
  const configA = ["[features.multi_agent_v2]", "enabled = true # tuned by me", ""].join("\n")
  const configB = ["[features.multi_agent_v2] # pinned by me", "enabled = true", ""].join("\n")

  const firstA = forceDisableMultiAgentV2(configA, { multiAgentVersion: "v1" })
  const rerunA = forceDisableMultiAgentV2(firstA, { multiAgentVersion: "v1" })
  assert.equal(rerunA, firstA)

  const firstB = forceDisableMultiAgentV2(configB, { multiAgentVersion: "v1" })
  const rerunB = forceDisableMultiAgentV2(firstB, { multiAgentVersion: "v1" })
  assert.equal(rerunB, firstB)
})

test("#given user-disabled with an inline comment #when forcing disable #then returns config unchanged", () => {
  const config = ["[features.multi_agent_v2]", "enabled = false # I turned this off myself", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.equal(result, config)
})

test("#given [features] shorthand true with an inline comment #when forcing disable #then removes the shorthand and appends one disabled table", () => {
  const config = ["[features]", "plugins = true", "multi_agent_v2 = true # legacy", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.doesNotMatch(result, /^\s*multi_agent_v2\s*=/m)
  assert.equal((result.match(/\[features\.multi_agent_v2\]/g) ?? []).length, 1)
  assert.match(result, /\[features\.multi_agent_v2\]\nenabled = false\n/)
  assert.match(result, /plugins = true/)
})

test("#given a following section header with an inline comment #when inserting enabled=false #then does not leak into the next section", () => {
  const config = [
    "[features.multi_agent_v2]",
    "max_concurrent_threads_per_session = 2",
    "[mcp_servers.x] # note",
    "enabled = true",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.match(result, /\[features\.multi_agent_v2\]\nenabled = false\n/)
  assert.match(result, /\[mcp_servers\.x\][^\n]*\nenabled = true/)
})

test("#given gpt-5.6-terra with managed disable #when model catalog prefers v2 #then clears enabled=false and managed comments", () => {
  const config = [
    'model = "gpt-5.6-terra"',
    "",
    "# Managed by LazyCodex: multi_agent_v2 is re-disabled on every Codex session start",
    "# because enabling it fails every turn with HTTP 400 (openai/codex#26753).",
    "# Opt out: LAZYCODEX_CONFIG_MIGRATION_DISABLED=1 (or OMO_CODEX_CONFIG_MIGRATION_DISABLED=1).",
    "",
    "[features.multi_agent_v2]",
    "enabled = false",
    "max_concurrent_threads_per_session = 7",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v2" })

  assert.doesNotMatch(result, /^\s*enabled\s*=\s*false/m)
  assert.doesNotMatch(result, /openai\/codex#26753/)
  assert.doesNotMatch(result, /Managed by LazyCodex: multi_agent_v2/)
  assert.match(result, /\[features\.multi_agent_v2\]/)
  assert.match(result, /max_concurrent_threads_per_session = 7/)
})

test("#given gpt-5.6 v2 model with hide_spawn_agent_metadata=false #when clearing #then removes the stale metadata override", () => {
  const config = [
    'model = "gpt-5.6-sol"',
    "",
    "[features.multi_agent_v2]",
    "enabled = false",
    "hide_spawn_agent_metadata = false",
    "max_concurrent_threads_per_session = 7",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v2" })

  assert.doesNotMatch(result, /^\s*enabled\s*=\s*false/m)
  assert.doesNotMatch(result, /^\s*hide_spawn_agent_metadata\s*=/m)
  assert.match(result, /max_concurrent_threads_per_session = 7/)
})

test("#given gpt-5.6 v2 model with hide_spawn_agent_metadata=true #when clearing #then leaves the default-matching value alone", () => {
  const config = [
    'model = "gpt-5.6-sol"',
    "",
    "[features.multi_agent_v2]",
    "enabled = false",
    "hide_spawn_agent_metadata = true",
    "max_concurrent_threads_per_session = 1000",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v2" })

  assert.doesNotMatch(result, /^\s*enabled\s*=\s*false/m)
  assert.match(result, /hide_spawn_agent_metadata = true/)
})

test("#given v1 model with hide_spawn_agent_metadata=false #when forcing disable #then keeps the metadata override", () => {
  const config = [
    'model = "gpt-5.5"',
    "",
    "[features.multi_agent_v2]",
    "hide_spawn_agent_metadata = false",
    "max_concurrent_threads_per_session = 1000",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v1" })

  assert.match(result, /hide_spawn_agent_metadata = false/)
  assert.match(result, /enabled = false/)
})

test("#given gpt-5.6-sol with no multi_agent_v2 section #when model catalog prefers v2 #then does not append a disable", () => {
  const config = ['model = "gpt-5.6-sol"', "", "[features]", "plugins = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: "v2" })

  assert.doesNotMatch(result, /\[features\.multi_agent_v2\]/)
  assert.doesNotMatch(result, /enabled = false/)
  assert.match(result, /plugins = true/)
})

test("#given gpt-5.6-terra managed disable #when full migration sees models_cache v2 #then clears disable and drops agents.max_threads", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-gpt56-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(
    configPath,
    [
      'model = "gpt-5.6-terra"',
      'model_reasoning_effort = "xhigh"',
      "",
      "# Managed by LazyCodex: multi_agent_v2 is re-disabled on every Codex session start",
      "# because enabling it fails every turn with HTTP 400 (openai/codex#26753).",
      "",
      "[agents]",
      "max_threads = 1000",
      "max_depth = 2",
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "max_concurrent_threads_per_session = 1000",
      "",
    ].join("\n"),
  )
  await writeFile(
    join(codexHome, "models_cache.json"),
    JSON.stringify({
      models: [{ slug: "gpt-5.6-terra", multi_agent_version: "v2" }],
    }),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  assert.deepEqual(result.changed, [configPath])
  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*enabled\s*=\s*false/m)
  assert.doesNotMatch(content, /openai\/codex#26753/)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.match(content, /max_depth = 2/)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
})

test("#given config default gpt-5.5 #when SessionStart model is gpt-5.6-terra #then prefers session model and clears disable", () => {
  const config = [
    'model = "gpt-5.5"',
    "",
    "[features.multi_agent_v2]",
    "enabled = false",
    "max_concurrent_threads_per_session = 7",
    "",
  ].join("\n")

  const result = forceDisableMultiAgentV2(config, {
    sessionModel: "gpt-5.6-terra",
    multiAgentVersion: "v2",
  })

  assert.doesNotMatch(result, /^\s*enabled\s*=\s*false/m)
  assert.match(result, /max_concurrent_threads_per_session = 7/)
})

test("#given SessionStart without model #when requireSessionModel is set #then skips legacy force-disable", () => {
  const config = ['model = "gpt-5.5"', "", "[features]", "plugins = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, {
    multiAgentVersion: null,
    requireSessionModel: true,
    sessionModel: null,
  })

  assert.equal(result, config)
  assert.doesNotMatch(result, /\[features\.multi_agent_v2\]/)
})

test("#given legacy [features] shorthand #when requireSessionModel skips force-disable #then still removes the shorthand", () => {
  const config = ['model = "gpt-5.5"', "", "[features]", "plugins = true", "multi_agent_v2 = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, {
    multiAgentVersion: null,
    requireSessionModel: true,
    sessionModel: null,
  })

  assert.doesNotMatch(result, /^\s*multi_agent_v2\s*=/m)
  assert.match(result, /plugins = true/)
  assert.doesNotMatch(result, /\[features\.multi_agent_v2\]/)
})

test("#given legacy [features] shorthand #when session model has no catalog entry #then still removes the shorthand", () => {
  const config = ['model = "gpt-5.5"', "", "[features]", "multi_agent_v2 = false", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, {
    multiAgentVersion: null,
    sessionModel: "gpt-5.7-nova",
  })

  assert.doesNotMatch(result, /^\s*multi_agent_v2\s*=/m)
  assert.doesNotMatch(result, /\[features\.multi_agent_v2\]/)
})

test("#given legacy shorthand and no session model on hook path #when full migration runs #then output stays valid TOML", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-shorthand-hook-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      'model_reasoning_effort = "high"',
      "",
      "[features]",
      "plugins = true",
      "multi_agent_v2 = true",
      "",
    ].join("\n"),
  )

  await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
    sessionModel: null,
    requireSessionModel: true,
  })

  const content = await readFile(configPath, "utf8")
  const parsed = parseTomlWithPython(content)
  assert.doesNotMatch(content, /^\s*multi_agent_v2\s*=\s*(?:true|false)/m)
  assert.equal(parsed.features.plugins, true)
  assert.equal(parsed.features.multi_agent_v2?.max_concurrent_threads_per_session, undefined)
  assert.equal(parsed.features.multi_agent_v2?.enabled, undefined)
})

test("#given SoT migration failure #when hook migration runs #then config.toml repair still happens", async () => {
  const { runAutoUpdateCheck } = await import("../scripts/auto-update.mjs")
  const root = await mkdtemp(join(tmpdir(), "lazycodex-sot-isolation-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(
    configPath,
    ['model = "gpt-5.6-sol"', "", "[features.multi_agent_v2]", "enabled = false", ""].join("\n"),
  )
  await writeFile(
    join(codexHome, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-5.6-sol", multi_agent_version: "v2" }] }),
  )
  // HOME pointing at a FILE makes migrateOmoSotConfig's mkdir(~/.omo) throw.
  const brokenHome = join(root, "not-a-dir")
  await writeFile(brokenHome, "")

  await runAutoUpdateCheck({
    env: {
      CODEX_HOME: codexHome,
      HOME: brokenHome,
      USERPROFILE: brokenHome,
      LAZYCODEX_AUTO_UPDATE_DISABLED: "1",
      LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json"),
      LAZYCODEX_AUTO_UPDATE_STATE_PATH: join(root, "state.json"),
    },
    sessionModel: "gpt-5.6-sol",
    requireSessionModel: true,
  })

  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*enabled\s*=\s*false/m)
})

test("#given config default gpt-5.5 #when full migration gets SessionStart gpt-5.6-terra #then clears disable using session model", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-session-model-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  await writeFile(
    configPath,
    [
      'model = "gpt-5.5"',
      'model_reasoning_effort = "high"',
      "",
      "[agents]",
      "max_threads = 1000",
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "max_concurrent_threads_per_session = 1000",
      "",
    ].join("\n"),
  )
  await writeFile(
    join(codexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "gpt-5.5", multi_agent_version: "v1" },
        { slug: "gpt-5.6-terra", multi_agent_version: "v2" },
      ],
    }),
  )

  const result = await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
    sessionModel: "gpt-5.6-terra",
    requireSessionModel: true,
  })

  assert.deepEqual(result.changed, [configPath])
  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*enabled\s*=\s*false/m)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
})

test("#given no session model and no root model #when forcing disable #then leaves the enable state untouched", () => {
  const config = ["[features]", "plugins = true", "", "[features.multi_agent_v2]", "enabled = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null, sessionModel: null })

  assert.match(result, /enabled = true/)
  assert.doesNotMatch(result, /enabled = false/)
  assert.doesNotMatch(result, /openai\/codex#26753/)
})

test("#given no session model and no root model #when config has no multi_agent_v2 section #then does not append a disable", () => {
  const config = ["[features]", "plugins = true", ""].join("\n")

  const result = forceDisableMultiAgentV2(config, { multiAgentVersion: null, sessionModel: null })

  assert.equal(result, config)
  assert.doesNotMatch(result, /\[features\.multi_agent_v2\]/)
})

test("#given user-modified config without root model #when full non-hook migration runs #then writes no disable and no new agents.max_threads", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-desktop-no-model-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  // Codex Desktop sessions select the model in the UI; config.toml has no root
  // `model`, so migration cannot prove the session is not a GPT-5.6
  // reserved-schema model (#6002).
  await writeFile(configPath, ['model_reasoning_effort = "high"', "", "[features]", "plugins = true", ""].join("\n"))

  await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*enabled\s*=\s*false/m)
  assert.doesNotMatch(content, /openai\/codex#26753/)
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m)
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
})

async function canCreateSymlink(type) {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-symlink-capability-"))
  const target = join(root, "target")
  const link = join(root, "link")

  try {
    if (type === "dir") {
      await mkdir(target, { recursive: true })
      await symlink(target, link, "dir")
    } else {
      await writeFile(target, "")
      await symlink(target, link, "file")
    }

    await rm(link)
    await rm(target, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    return true
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    if (!(error instanceof Error)) throw error
    if (error.code === "EPERM" || error.code === "EEXIST") return false
    return false
  }
}

test("#given model_catalog_json declares a v2 model as v1 #when full migration runs #then keeps the managed disable and max_threads", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-catalog-override-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  const catalogPath = join(root, "custom-catalog.json")
  // Codex Desktop user forces gpt-5.6-sol to v1 via an explicit replacement catalog.
  await writeFile(
    configPath,
    [
      'model = "gpt-5.6-sol"',
      `model_catalog_json = "${catalogPath}"`,
      "",
      "[agents]",
      "max_threads = 1000",
      "max_depth = 2",
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "max_concurrent_threads_per_session = 1000",
      "",
    ].join("\n"),
  )
  // models_cache.json STILL says v2 (stale), but the explicit catalog wins and says v1.
  await writeFile(
    join(codexHome, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-5.6-sol", multi_agent_version: "v2" }] }),
  )
  await writeFile(catalogPath, JSON.stringify({ models: [{ slug: "gpt-5.6-sol", multi_agent_version: "v1" }] }))

  await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(configPath, "utf8")
  assert.match(content, /enabled = false/, "explicit v1 catalog must keep the managed disable")
  assert.doesNotMatch(content, /^\s*max_threads\s*=/m, "managed agents.max_threads must be removed")
  assert.doesNotMatch(content, /max_concurrent_threads_per_session\s*=/)
  assert.match(content, /max_depth = 2/)
})

test("#given model_catalog_json declares a model as v2 #when full migration runs #then clears the managed disable", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazycodex-multi-agent-v2-catalog-v2-"))
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, "config.toml")
  const catalogPath = join(root, "custom-catalog.json")
  await writeFile(
    configPath,
    [
      'model = "custom-model"',
      `model_catalog_json = "${catalogPath}"`,
      "",
      "[features.multi_agent_v2]",
      "enabled = false",
      "",
    ].join("\n"),
  )
  await writeFile(catalogPath, JSON.stringify({ models: [{ slug: "custom-model", multi_agent_version: "v2" }] }))

  await migrateCodexConfig({
    env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
    cwd: root,
  })

  const content = await readFile(configPath, "utf8")
  assert.doesNotMatch(content, /^\s*enabled\s*=\s*false/m, "explicit v2 catalog must clear the disable")
})

const POSIX_MODES = { skip: process.platform === "win32" ? "Windows has no owner, group and other mode bits" : false }

async function migrateHome({ content, mode, project = false }) {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-config-mode-"))
  const codexHome = join(root, "codex-home")
  const configPath = join(project ? join(root, ".codex") : codexHome, "config.toml")
  await mkdir(dirname(configPath), { recursive: true })
  if (content !== undefined) {
    await writeFile(configPath, content)
    await chmod(configPath, mode)
  }
  const migrate = () =>
    migrateCodexConfig({
      env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
      cwd: root,
    })
  await migrate()
  return { root, configPath, migrate, mode: async () => (await stat(configPath)).mode & 0o777 }
}

test("#given no config in the Codex home #when migrating #then the new file is owner-only", POSIX_MODES, async () => {
  const home = await migrateHome({})
  try {
    assert.equal(await home.mode(), 0o600)
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

test(
  "#given an up-to-date config open to others #when migrating #then it is owner-only again and not rewritten",
  POSIX_MODES,
  async () => {
    const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
    try {
      await chmod(home.configPath, 0o644)
      const before = await stat(home.configPath)

      await home.migrate()

      const after = await stat(home.configPath)
      assert.equal(await home.mode(), 0o600)
      assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs])
    } finally {
      await rm(home.root, { recursive: true, force: true })
    }
  },
)

test(
  "#given a config that needs a change #when migrating #then a complete new file replaces it, with the old mode and no leftovers",
  POSIX_MODES,
  async () => {
    const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
    try {
      await writeFile(home.configPath, 'model = "gpt-5.5"\n\n[features.multi_agent_v2]\nenabled = true\n')
      const before = await stat(home.configPath)

      const { changed } = await home.migrate()

      assert.deepEqual(changed, [home.configPath])
      assert.notEqual((await stat(home.configPath)).ino, before.ino)
      assert.equal(await home.mode(), 0o600)
      assert.deepEqual(await readdir(dirname(home.configPath)), ["config.toml"])
    } finally {
      await rm(home.root, { recursive: true, force: true })
    }
  },
)

// Named imports of a built-in follow a mocked method only after a sync.
function mockFs(t, method, implementation) {
  t.mock.method(fsPromises, method, implementation)
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

const NEEDS_CHANGE = 'model = "gpt-5.5"\n\n[features.multi_agent_v2]\nenabled = true\n'

test(
  "#given a config that needs a change #when the superuser migrates #then the owner is set before the new file takes its place",
  POSIX_MODES,
  async (t) => {
    const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
    t.after(() => rm(home.root, { recursive: true, force: true }))
    await writeFile(home.configPath, NEEDS_CHANGE)
    const { uid, gid } = await stat(home.configPath)
    const owned = []
    t.mock.method(process, "getuid", () => 0)
    mockFs(t, "lchown", async (path, ...owner) => {
      owned.push([path.startsWith(join(dirname(home.configPath), ".tmp-config.toml")), ...owner])
    })

    await home.migrate()

    assert.deepEqual(owned, [[true, uid, gid]])
  },
)

test(
  "#given a config that needs a change #when migrating #then the temporary file is owner-only from the start",
  POSIX_MODES,
  async (t) => {
    const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
    t.after(() => rm(home.root, { recursive: true, force: true }))
    await writeFile(home.configPath, NEEDS_CHANGE)
    const created = []
    const original = fsPromises.writeFile
    mockFs(t, "writeFile", async (path, ...rest) => {
      await original(path, ...rest)
      if (path.includes(".tmp-config.toml")) created.push((await stat(path)).mode & 0o777)
    })

    await home.migrate()

    assert.deepEqual(created, [0o600])
  },
)

for (const { nlink, mode, handedOver, backup: outcome } of [
  { nlink: 1, mode: 0o644, handedOver: true, backup: "handed over" },
  { nlink: 1, mode: 0o600, handedOver: false, backup: "kept" },
  { nlink: 2, mode: 0o644, handedOver: false, backup: "not touched" },
]) {
  const files = `${nlink} name(s), mode ${mode.toString(8)}`
  test(
    `#given the superuser's own config and backup, ${files} #when the superuser migrates #then the backup is ${outcome}`,
    POSIX_MODES,
    async (t) => {
      const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
      t.after(() => rm(home.root, { recursive: true, force: true }))
      const folder = dirname(home.configPath)
      const backup = join(folder, "config.toml.backup-2026-12-01T10-11-12-345Z")
      await writeFile(home.configPath, NEEDS_CHANGE)
      await writeFile(backup, NEEDS_CHANGE)
      const { uid, gid } = await stat(folder)
      const owners = new Map()
      t.mock.method(process, "getuid", () => 0)
      for (const method of ["stat", "lstat"]) {
        const original = fsPromises[method]
        mockFs(t, method, async (path) => {
          const stats = await original(path)
          if (path === folder) return stats
          return Object.assign(stats, { uid: 0, gid: 0, nlink, mode: (stats.mode & ~0o777) | mode })
        })
      }
      mockFs(t, "lchown", async (path, ...owner) => {
        owners.set(path.includes(".tmp-") ? "config" : path, owner)
      })

      await home.migrate()

      const owner = handedOver ? [uid, gid] : [0, 0]
      assert.deepEqual(owners.get("config"), owner)
      assert.deepEqual(owners.get(backup), outcome === "not touched" ? undefined : owner)
    },
  )
}

test("#given a config that cannot be replaced #when migrating #then it is written in place", async (t) => {
  const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
  t.after(() => rm(home.root, { recursive: true, force: true }))
  await writeFile(home.configPath, NEEDS_CHANGE)
  mockFs(t, "rename", async () => {
    throw Object.assign(new Error("EBUSY"), { code: "EBUSY" })
  })

  await home.migrate()

  assert.doesNotMatch(await readFile(home.configPath, "utf8"), /^enabled = true$/m)
  assert.deepEqual(await readdir(dirname(home.configPath)), ["config.toml"])
})

test(
  "#given a link whose target does not exist yet #when migrating #then the target is created and the link stays",
  POSIX_MODES,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-link-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const codexHome = join(root, "codex-home")
    const target = join(root, "dotfiles.toml")
    await mkdir(codexHome)
    await symlink(target, join(codexHome, "config.toml"))

    await migrateCodexConfig({
      env: { CODEX_HOME: codexHome, LAZYCODEX_MODEL_CATALOG_STATE_PATH: join(root, "model-state.json") },
      cwd: root,
    })

    assert.equal((await lstat(join(codexHome, "config.toml"))).isSymbolicLink(), true)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
  },
)

test("#given a backup of an earlier clean-up #when migrating #then only its mode changes", POSIX_MODES, async (t) => {
  const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o600 })
  t.after(() => rm(home.root, { recursive: true, force: true }))
  const backup = join(dirname(home.configPath), "config.toml.backup-2026-12-01T10-11-12-345Z")
  const other = join(dirname(home.configPath), "config.toml.backup-mine")
  for (const path of [backup, other]) {
    await writeFile(path, 'model = "gpt-5"\n')
    await chmod(path, 0o644)
  }
  const before = await stat(backup)

  await home.migrate()

  const after = await stat(backup)
  assert.equal(after.mode & 0o777, 0o600)
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs])
  assert.equal((await stat(other)).mode & 0o777, 0o644)
})

test("#given a project's own config #when migrating #then its mode is kept", POSIX_MODES, async () => {
  const home = await migrateHome({ content: 'model = "gpt-5.5"\n', mode: 0o644, project: true })
  try {
    assert.equal(await home.mode(), 0o644)
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})
