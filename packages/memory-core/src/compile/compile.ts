import { isAgreementLog } from "../memfs/agreement-paths"
import {
  AGREEMENT_RULES_VERSION,
  AGREEMENTS_PATH,
  AGREEMENTS_LOG_PATH,
  DEFAULT_AGREEMENTS_POLICY,
} from "../agreements/types"
import { calculate } from "../agreements/images"
import { agreementSection } from "./agreement-section"
import type { GitMemoryRepo } from "../git"
import { isMemoryExpired, memoryExpiresAtMs } from "../memfs/expiry"
import { parseMemoryFile } from "../memfs/frontmatter"
import { MEMORY_AUTHORITY_RULE } from "../provenance"
import { redactSecretLikeMaterial } from "../sync/redact"
import type { ExternalProjectionInput, ExternalProjectionStats } from "./external-projection"
import { DEFAULT_EXTERNAL_PROJECTION_LIMITS, type ExternalProjectionLimits } from "./external-projection-limits"
import { loadExternalProjectionRenderer } from "./external-projection-loader"
import { renderSystemTree, type CompiledSystemFile } from "./render"

const PERSONA_PATH = "system/persona.md"
const IDENTITY_PATH = "system/identity.md"
const REMINDER =
  "Reminder: <projection> holds local paths of memory projections. <memory> is your persistent memory across conversations. Consult it BEFORE asking the user anything it may already answer. Save durable facts, preferences, decisions, and corrections with the memory tools THE MOMENT they emerge. Route facts about a person to their record under people/ (the primary human's card is system/human.md). Relevant stored memory arrives on its own as <recalled-memory> blocks; there is no recall tool to call. " +
  MEMORY_AUTHORITY_RULE

export interface CompileMemoryBlockOptions {
  agentId: string
  agreementThreshold?: number | undefined
  /** Bounds `<external_projection>`; omitted means `DEFAULT_EXTERNAL_PROJECTION_LIMITS`. */
  projection?: ExternalProjectionLimits
}

export async function compileMemoryBlock(repo: GitMemoryRepo, options: CompileMemoryBlockOptions): Promise<string> {
  return compileMemoryBlockAtRevision(repo, await repo.head(), options)
}

/**
 * `asOfMs` is the instant `expires` is evaluated at (default: now). A session pinned to a revision passes its pin
 * instant so the bytes it injects never change when a file expires mid-session.
 */
export async function compileMemoryBlockAtRevision(
  repo: GitMemoryRepo,
  revision: string | null,
  options: CompileMemoryBlockOptions,
  asOfMs: number = Date.now(),
): Promise<string> {
  return (await compileMemoryBlockWithReads(repo, revision, options, asOfMs)).block
}

/** A projected-or-skipped system file that declares an `expires` instant. */
export interface MemoryExpiry {
  readonly path: string
  readonly expiresAtMs: number
}

/**
 * A compiled block plus why it is degraded: one reason per git read that failed (a timeout, lock contention) and
 * made the compile fall back, so a system file was left out or the projection ordered names without commit times.
 * A degraded block is right for this moment only and must never be persisted as the block of its commit.
 */
interface CompileReads {
  readonly degraded: string[]
}

export async function compileMemoryBlockWithReads(
  repo: GitMemoryRepo,
  revision: string | null,
  options: CompileMemoryBlockOptions,
  asOfMs: number = Date.now(),
  loadRenderer = loadExternalProjectionRenderer,
  agreementNow = asOfMs,
): Promise<{
  readonly block: string
  readonly degraded: readonly string[]
  readonly expiries: readonly MemoryExpiry[]
}> {
  const reads: CompileReads = { degraded: [] }
  const paths = revision ? await repo.lsTree(revision) : []
  const persona =
    revision && paths.includes(PERSONA_PATH) ? await readSystemFile(repo, revision, PERSONA_PATH, reads) : undefined
  const identity =
    revision && paths.includes(IDENTITY_PATH) ? await readSystemFile(repo, revision, IDENTITY_PATH, reads) : undefined
  const agreements =
    revision && (paths.includes(AGREEMENTS_PATH) || paths.some(isAgreementLog))
      ? await import("#memory-external-projection")
          .then(async (runtime) => {
            const result = await runtime.readAgreementProjection(
              repo,
              revision,
              options.agreementThreshold,
              agreementNow,
            )
            if (result.rulesVersion !== AGREEMENT_RULES_VERSION || !Array.isArray(result.ends))
              throw new TypeError("Outdated agreement projection")
            return result
          })
          .catch(() => {
            reads.degraded.push("Agreement projection unavailable")
            return {
              relativePath: AGREEMENTS_PATH,
              description: "",
              body: "Working agreements could not be read this turn.",
              ends: [],
              expiresAtMs: undefined,
            }
          })
      : undefined
  const systemFiles = revision ? await readSystemFiles(repo, revision, paths.filter(isOtherSystemMarkdown), reads) : []
  const expiries = [persona, identity, agreements, ...systemFiles].flatMap((file) =>
    file?.expiresAtMs === undefined ? [] : [{ path: file.relativePath, expiresAtMs: file.expiresAtMs }],
  )
  if (agreements) expiries.push(...agreements.ends)
  const externalPaths = paths.filter(isExternalPath)
  const external = await projectionInput(repo, revision, externalPaths, options.projection)
  if (external.recencyUnavailable === true)
    reads.degraded.push(`commit times unavailable: ${external.recencyError ?? "unknown error"}`)
  // The listing renderer is a lazy sidecar in bundles that map `#memory-external-projection` (omo-senpi's omo.js).
  const loaded = externalPaths.length === 0 ? undefined : await loadRenderer()
  if (loaded && "unavailable" in loaded) reads.degraded.push(loaded.unavailable)
  const listing =
    loaded && "renderer" in loaded ? loaded.renderer.renderExternalProjection(externalPaths, external) : ""
  const projection = renderProjection([persona, identity, agreements, ...systemFiles], asOfMs, listing)
  const metadata = renderMetadata(options, revision === null ? undefined : repo.dir)
  return {
    block: projection ? [REMINDER, projection, metadata].join("\n\n") : metadata,
    degraded: reads.degraded,
    expiries,
  }
}

/** What `<external_projection>` would show at `revision` under `limits`, without compiling the block. */
export async function externalProjectionStatsAt(
  repo: GitMemoryRepo,
  revision: string,
  limits: ExternalProjectionLimits = DEFAULT_EXTERNAL_PROJECTION_LIMITS,
): Promise<ExternalProjectionStats> {
  const externalPaths = (await repo.lsTree(revision)).filter(isExternalPath)
  const input = await projectionInput(repo, revision, externalPaths, limits)
  const loaded = await loadExternalProjectionRenderer()
  if ("unavailable" in loaded) throw new Error(loaded.unavailable)
  return loaded.renderer.renderExternalProjectionStats(externalPaths, input)
}

async function projectionInput(
  repo: GitMemoryRepo,
  revision: string | null,
  externalPaths: readonly string[],
  limits: ExternalProjectionLimits = DEFAULT_EXTERNAL_PROJECTION_LIMITS,
): Promise<ExternalProjectionInput> {
  const bounded = limits.maxEntriesPerDirectory > 0 || limits.maxBytes > 0
  if (!bounded || !revision || externalPaths.length === 0) return { times: new Map(), limits }
  try {
    return { times: await repo.pathCommitTimes(revision), limits }
  } catch (error) {
    // Commit times only order names; without them the same limits apply in name order, and the
    // fallback is reported (`/doctor` projection) instead of silently changing the order.
    return {
      times: new Map(),
      limits,
      recencyUnavailable: true,
      recencyError: error instanceof Error ? error.message : String(error),
    }
  }
}

async function readSystemFiles(
  repo: GitMemoryRepo,
  revision: string,
  paths: readonly string[],
  reads: CompileReads,
): Promise<SystemFileRead[]> {
  const files = await Promise.all(paths.map((path) => readSystemFile(repo, revision, path, reads)))
  return files
    .filter((file): file is SystemFileRead => file !== undefined)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

async function readSystemFile(
  repo: GitMemoryRepo,
  revision: string,
  relativePath: string,
  reads: CompileReads,
): Promise<SystemFileRead | undefined> {
  let content: string
  try {
    content = await repo.show(revision, relativePath)
  } catch (error) {
    reads.degraded.push(`${relativePath} unread: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  return parseSystemFile(relativePath, content)
}

function parseSystemFile(relativePath: string, content: string): SystemFileRead | undefined {
  try {
    const parsed = parseMemoryFile(content)
    const expiresAtMs = memoryExpiresAtMs(parsed.frontmatter)
    return {
      relativePath,
      body: redactSecretLikeMaterial(parsed.body),
      description: redactSecretLikeMaterial(parsed.frontmatter.description),
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    }
  } catch {
    return undefined
  }
}

/** Only the sections contributed by system/, without the shared reminder, external listing or agent metadata. */
export function measureSystemProjection(
  sources: readonly { path: string; content: string }[],
  asOfMs = Date.now(),
  agreementNow = asOfMs,
) {
  const picture = sources.find((file) => file.path === AGREEMENTS_PATH)?.content
  const log = sources.find((file) => file.path === AGREEMENTS_LOG_PATH)?.content
  const files = sources
    .filter(({ path }) => path !== AGREEMENTS_PATH && path !== AGREEMENTS_LOG_PATH)
    .map(({ path, content }) => ({ path, file: parseSystemFile(path, content) }))
  if (picture !== undefined || log !== undefined) {
    const view = calculate({ picture, log }, DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold)
    const section = agreementSection(view, agreementNow)
    files.push({ path: AGREEMENTS_PATH, file: { ...section, hasEnd: section.ends.length > 0 } })
  }
  const sections = files.map(({ file }) => file)
  return {
    totalBytes: Buffer.byteLength(renderProjection(sections, asOfMs, "")),
    hasExpiry: sections.some((file) => file?.hasEnd || file?.expiresAtMs !== undefined),
    // Standalone sizes include each file's wrappers. The combined projection shares them.
    fileSizes: () =>
      files.map(({ path, file }) => ({ path, bytes: Buffer.byteLength(renderProjection([file], asOfMs, "")) })),
  }
}

function renderProjection(
  files: readonly (SystemFileRead | undefined)[],
  asOfMs: number,
  externalListing: string,
): string {
  const live = files.filter(
    (file): file is SystemFileRead => file !== undefined && !isMemoryExpired(file.expiresAtMs, asOfMs),
  )
  const persona = live.find((file) => file.relativePath === PERSONA_PATH)
  const identity = live.find((file) => file.relativePath === IDENTITY_PATH)
  const agreements = live.find((file) => file.relativePath === AGREEMENTS_PATH)
  const systemFiles = live.filter((file) => isOtherSystemMarkdown(file.relativePath))
  const agreementsSection = agreements?.body ?? ""
  const sections: string[] = []
  if (persona || identity) {
    const lines = ["<self>"]
    if (persona) {
      lines.push("<projection>$MEMORY_DIR/system/persona.md</projection>", persona.body.trimEnd())
    }
    if (identity) {
      lines.push("<projection>$MEMORY_DIR/system/identity.md</projection>", identity.body.trimEnd())
    }
    lines.push("</self>")
    sections.push(lines.join("\n"))
  }
  if (agreementsSection) sections.push(agreementsSection)
  if (systemFiles.length > 0 || externalListing.length > 0) {
    const lines = ["<memory>"]
    if (systemFiles.length > 0) lines.push(renderSystemTree(systemFiles))
    if (externalListing.length > 0) lines.push(externalListing)
    lines.push("</memory>")
    sections.push(lines.join("\n"))
  }
  return sections.join("\n\n")
}

interface SystemFileRead extends CompiledSystemFile {
  readonly hasEnd?: boolean
  readonly expiresAtMs?: number
}

function isOtherSystemMarkdown(path: string): boolean {
  return (
    path.startsWith("system/") &&
    path !== PERSONA_PATH &&
    path !== IDENTITY_PATH &&
    path !== AGREEMENTS_PATH &&
    path.endsWith(".md")
  )
}

function isExternalPath(path: string): boolean {
  return !isAgreementLog(path) && !path.startsWith("system/") && !path.startsWith("skills/")
}

/** Without a commit there is no note to open, and a one-shot run's directory is a throwaway: `memoryDir` is absent. */
function renderMetadata(options: CompileMemoryBlockOptions, memoryDir: string | undefined): string {
  return [
    "<memory_metadata>",
    `- AGENT_ID: ${options.agentId}`,
    ...(memoryDir === undefined ? [] : [`- MEMORY_DIR: ${memoryDir} (not set in the shell; use this path)`]),
    "</memory_metadata>",
  ].join("\n")
}
