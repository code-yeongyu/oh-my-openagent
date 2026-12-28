import { AsyncResource } from "node:async_hooks"
import { spawn } from "node:child_process"
import { stat } from "@oh-my-opencode/memory-core/fs"

import {
  recheckAfterCatalogRefresh,
  type RefreshableModelCatalog,
  type SenpiLauncher,
} from "@oh-my-opencode/senpi-task"

import { OMO_SENPI_DISABLED_ENV } from "../../../extension/disable-env"
import type { MemoryModelChain } from "./memory-model-attempts"
import type { ReflectionModelCandidate } from "./resolve-model"

const PREFLIGHT_TIMEOUT_MS = 10_000
const CATALOG_CACHE_TTL_MS = 2 * 60_000
const EXTENSION_MODEL_LIST_ARGS = [
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--list-models",
] as const
const CATALOG_ARGS = {
  "discovery-disabled": ["--no-extensions", ...EXTENSION_MODEL_LIST_ARGS],
  // A provider an extension registers exists only in a child that loads extensions (#9175).
  extensions: EXTENSION_MODEL_LIST_ARGS,
} as const

type CatalogMode = keyof typeof CATALOG_ARGS

export type ModelPreflightRejection = {
  readonly model: string
  readonly cause: "model_not_visible"
}

export type ModelPreflightResult =
  | {
      readonly kind: "filtered"
      readonly candidates: MemoryModelChain
      readonly rejected: readonly ModelPreflightRejection[]
    }
  | {
      readonly kind: "unavailable"
      readonly candidates: MemoryModelChain
    }

type ModelPreflightInput = {
  readonly candidates: MemoryModelChain
  readonly launch: SenpiLauncher
  readonly env: NodeJS.ProcessEnv
  readonly configSources: readonly { readonly path: string; readonly exists: boolean }[]
  // The parent's live catalog. A candidate both child catalogs omit is re-probed, past the probe cache, after one
  // refresh: an extension persists its refreshed catalog where the child reads it (#16732).
  readonly catalog?: RefreshableModelCatalog
  readonly warn?: (message: string, details?: unknown) => void
  readonly timeoutMs?: number
  readonly now?: () => number
}

type VisibleCatalogs = {
  readonly core: ReadonlySet<string>
  readonly extended: ReadonlySet<string>
}

type CatalogCacheEntry = {
  readonly fingerprint: string
  readonly visible: ReadonlySet<string>
  readonly probedAt: number
}

const catalogCache = new Map<string, CatalogCacheEntry>()
// A reserved reflection belongs to its identity, not its triggering session. Its catalog
// child must keep its kill deadline even if the session stops waiting for the launch.
// Capture the host scope at extension import, before senpi enters a session handler.
const catalogOwner = new AsyncResource("omo-memory-model-catalog")

/**
 * Route each candidate to the cheapest child that can see it. The discovery-disabled catalog is the
 * default; a candidate it omits is looked up in a catalog with extensions loaded and, when listed
 * there, launched in a child that loads extensions, so core-provider models never pay for them.
 */
export async function preflightMemoryModels(input: ModelPreflightInput): Promise<ModelPreflightResult> {
  let visible: VisibleCatalogs
  try {
    visible = await recheckAfterCatalogRefresh({
      check: (afterRefresh) => visibleCatalogs(input, afterRefresh),
      missed: (catalogs) => input.candidates.some((candidate) => !isVisible(catalogs, candidate.model)),
      catalog: input.catalog,
      env: input.env,
      ...(input.warn === undefined ? {} : { warn: input.warn }),
    })
  } catch (error) {
    input.warn?.("memory child model preflight failed; falling back to reactive model retries", {
      error: describe(error),
    })
    return { kind: "unavailable", candidates: input.candidates }
  }
  const { core, extended } = visible
  if (input.candidates.every((candidate) => core.has(candidate.model))) {
    return { kind: "filtered", candidates: input.candidates, rejected: [] }
  }

  const candidates = input.candidates.flatMap((candidate): ReflectionModelCandidate[] => {
    if (core.has(candidate.model)) return [candidate]
    return extended.has(candidate.model) ? [{ ...candidate, loadExtensions: true }] : []
  })
  const rejected = input.candidates
    .filter((candidate) => !core.has(candidate.model) && !extended.has(candidate.model))
    .map((candidate): ModelPreflightRejection => ({ model: candidate.model, cause: "model_not_visible" }))
  if (candidates.length === 0) {
    // A parseable catalog that lists none of the candidates is not proof the child cannot run
    // them: `--list-models` intermittently omits whole providers (#7923). The reactive
    // `model_not_visible` classifier makes the final call after a real spawn, in the most
    // permissive child, so a miss there proves no memory child can see the model.
    input.warn?.("memory child model catalog omits every candidate; falling back to reactive model retries", {
      rejected,
    })
    return {
      kind: "unavailable",
      candidates: asMemoryModelChain(input.candidates.map((candidate) => ({ ...candidate, loadExtensions: true }))),
    }
  }
  return { kind: "filtered", candidates: asMemoryModelChain(candidates), rejected }
}

async function visibleCatalogs(input: ModelPreflightInput, bypassCache: boolean): Promise<VisibleCatalogs> {
  const core = await visibleModels(input, "discovery-disabled", bypassCache)
  if (input.candidates.every((candidate) => core.has(candidate.model))) return { core, extended: new Set() }
  return { core, extended: await extensionModels(input, bypassCache) }
}

function isVisible(catalogs: VisibleCatalogs, model: string): boolean {
  return catalogs.core.has(model) || catalogs.extended.has(model)
}

async function extensionModels(input: ModelPreflightInput, bypassCache: boolean): Promise<ReadonlySet<string>> {
  try {
    return await visibleModels(input, "extensions", bypassCache)
  } catch (error) {
    input.warn?.("memory child model preflight with extensions failed; extension-registered models stay unrouted", {
      error: describe(error),
    })
    return new Set()
  }
}

async function visibleModels(
  input: ModelPreflightInput,
  mode: CatalogMode,
  bypassCache: boolean,
): Promise<ReadonlySet<string>> {
  const cacheKey = JSON.stringify([
    mode,
    input.launch.command,
    input.launch.prefixArgs,
    input.configSources.map((source) => source.path),
  ])
  const fingerprint = await modelCatalogFingerprint(input.configSources)
  const now = (input.now ?? Date.now)()
  const cached = catalogCache.get(cacheKey)
  if (!bypassCache && cached?.fingerprint === fingerprint && now - cached.probedAt < CATALOG_CACHE_TTL_MS)
    return cached.visible
  const visible = await probeChildModels(input.launch, mode, input.env, input.timeoutMs ?? PREFLIGHT_TIMEOUT_MS)
  catalogCache.set(cacheKey, { fingerprint, visible, probedAt: now })
  return visible
}

function probeChildModels(...args: Parameters<typeof runCatalogProbe>): Promise<ReadonlySet<string>> {
  return catalogOwner.runInAsyncScope(runCatalogProbe, undefined, ...args)
}

async function runCatalogProbe(
  launch: SenpiLauncher,
  mode: CatalogMode,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ReadonlySet<string>> {
  const child = spawn(launch.command, [...launch.prefixArgs, ...CATALOG_ARGS[mode]], {
    // Same child shape as the reflection spawn: extensions load, omo's own components stay off.
    env: mode === "extensions" ? { ...env, [OMO_SENPI_DISABLED_ENV]: "1" } : env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
  let timedOut = false
  const killChild = () => child.kill("SIGKILL")
  // An explicit host exit can precede the watchdog. Never leave the probe behind then.
  process.once("exit", killChild)
  const timeout = setTimeout(() => {
    timedOut = true
    killChild()
  }, timeoutMs)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", resolve)
  }).finally(() => {
    clearTimeout(timeout)
    process.off("exit", killChild)
  })
  const stdoutText = Buffer.concat(stdout).toString("utf8")
  const stderrText = Buffer.concat(stderr).toString("utf8")
  if (timedOut) throw new Error(`model catalog probe timed out after ${timeoutMs}ms`)
  if (code !== 0)
    throw new Error(`model catalog probe exited with code ${code}: ${stderrText.trim() || stdoutText.trim()}`)
  const models = parseModelCatalog(stdoutText)
  if (models.size === 0) throw new Error("model catalog probe returned no parseable model ids")
  return models
}

function parseModelCatalog(output: string): ReadonlySet<string> {
  const models = new Set<string>()
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const headerIndex = lines.findIndex((line) => /^provider\s{2,}model(?:\s{2,}|$)/i.test(line))
  if (headerIndex >= 0) {
    for (const line of lines.slice(headerIndex + 1)) {
      const columns = line.split(/\s{2,}/)
      if (columns.length >= 2 && isProviderPart(columns[0] ?? "") && isModelIdPart(columns[1] ?? "")) {
        models.add(`${columns[0]}/${columns[1]}`)
      }
    }
    return models
  }
  for (const line of lines) {
    if (/^[^\s/]+\/[^\s]+$/.test(line)) models.add(line)
  }
  return models
}

async function modelCatalogFingerprint(
  sources: readonly { readonly path: string; readonly exists: boolean }[],
): Promise<string> {
  const sourceMtimes = await Promise.all(
    sources.map(async (source) => {
      if (!source.exists) return null
      try {
        return (await stat(source.path)).mtimeMs
      } catch {
        return null
      }
    }),
  )
  return JSON.stringify(sourceMtimes)
}

function asMemoryModelChain(candidates: readonly ReflectionModelCandidate[]): MemoryModelChain {
  const first = candidates[0]
  if (first === undefined) throw new Error("model preflight requires at least one visible candidate")
  return [first, ...candidates.slice(1)]
}

// A provider name never contains a slash, so the first column stays strict. A model id routinely does
// (`z-ai/glm-5.2-ultrafast-unlocked`, `deepseek-ai/deepseek-v4-pro`, most OpenRouter ids), and senpi
// resolves `<provider>/<model-id>` by splitting on the FIRST slash only, so the model column must keep
// everything after it verbatim.
function isProviderPart(value: string): boolean {
  return value.length > 0 && !/\s|\//.test(value)
}

function isModelIdPart(value: string): boolean {
  return value.length > 0 && !/\s/.test(value)
}

function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
