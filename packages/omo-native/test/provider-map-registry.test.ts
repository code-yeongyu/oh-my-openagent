import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@code-yeongyu/senpi"

import { sameVersion } from "../bin/lib/same-version.js"
import providerMap from "../bin/lib/provider-map.json"
import { senpiPackageRoot as resolveSenpiPackageRoot } from "../../omo-senpi/test-support/senpi-package-root"
import omoNativeManifest from "../package.json"

const senpiPackageRoot = resolveSenpiPackageRoot()
const senpiManifest = JSON.parse(await readFile(join(senpiPackageRoot, "package.json"), "utf8")) as { version: string }
// pi-ai's public provider registry, as the pinned engine resolves it (bundled inside it or installed beside it).
const { builtinProviders } = (await import(
  pathToFileURL(Bun.resolveSync("@earendil-works/pi-ai/providers/all", senpiPackageRoot)).href
)) as {
  builtinProviders(): Array<{ id: string; auth?: { oauth?: unknown } }>
}

/** The oauth providers the engine's own builtin extensions register, read from a real session's model registry. */
async function extensionOauthProviderIds(): Promise<ReadonlySet<string>> {
  const root = mkdtempSync(join(tmpdir(), "omo-provider-map-"))
  const cwd = join(root, "project")
  const agentDir = join(root, "agent")
  try {
    const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "always" })
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    })
    await resourceLoader.reload()
    const modelRegistry = new ModelRegistry(ModelRuntime.createSync({ modelsPath: null }))
    const builtin = new Set(builtinProviders().map(({ id }) => id))
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      modelRegistry,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
      autoTitleSessions: false,
    })
    try {
      await session.bindExtensions({})
      return new Set(
        modelRegistry
          .getRegisteredProviderIds()
          .filter((id) => !builtin.has(id) && modelRegistry.getRegisteredProviderConfig(id)?.oauth !== undefined),
      )
    } finally {
      session.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("#given the installed Senpi pin #when builtin providers are derived #then the provider map is exact", () => {
  expect(sameVersion(senpiManifest.version, omoNativeManifest.dependencies["@code-yeongyu/senpi"])).toBe(true)

  const expectedProviderIds = builtinProviders()
    .map(({ id }) => id)
    .sort()

  expect(providerMap.builtinProviderIds).toEqual(expectedProviderIds)
})

test("#given the installed Senpi pin #when oauth providers are derived #then the login map is exact", async () => {
  const expectedOauthIds = builtinProviders()
    .filter((provider) => provider.auth?.oauth !== undefined)
    .map(({ id }) => id)
    .sort()

  expect(providerMap.oauthProviderIds).toEqual(expectedOauthIds)

  // Every /login target the map names must be a provider the engine can actually sign in to:
  // a builtin oauth provider, or an extension-registered one that ships with the engine.
  // The ids are read from a real engine session, so a rename there fails here instead of shipping a dead /login hint.
  const extensionOauthIds = await extensionOauthProviderIds()
  for (const target of Object.values(providerMap.oauthLogins)) {
    expect(expectedOauthIds.includes(target) || extensionOauthIds.has(target)).toBe(true)
  }
})
