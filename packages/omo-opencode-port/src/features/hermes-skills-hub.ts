// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/skills_hub_official.py
// (OptionalSkillSource V03), tools/skills_hub_sources.py +
// skills_hub_github.py + skills_hub_clawhub.py + skills_hub_skillssh.py
// (hub sources + shipped index caches V04/K14), tools/skills_guard.py
// (shouldAllowInstall), tools/gateway_skills.py (GUIDES, JWT flags
// claim, GET /v1/skills/<slug> K12), tools/skills_sync.py (bundled sync
// V02), agent/skill_bundles.py + agent/skills_index_delta.py + slash
// commands (K13), version: passthrough semantics (V07).
// W6 rows H319-H321, H334-H342 (K12-K14, V02-V09 hub parts).
//
// No network of its own: every fetch goes through the injected
// `fetcher` dep; when it is absent the call refuses by that exact
// name. Installs write only under the injected skills root through
// per-file atomic temp+rename. Bundled sync is the V02 manifest
// algorithm over real trees.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { parseFrontmatter, normalizeSkillFrontmatter, type HermesSkillEntry } from "./hermes-skills-index.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"

// ---------------------------------------------------------------------------
// Fetcher contract (injected only) + bundle types
// ---------------------------------------------------------------------------

export interface HermesHubFetchResponse {
  status: number
  text(): Promise<string>
  arrayBuffer?: () => Promise<ArrayBuffer>
}

export type HermesHubFetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<HermesHubFetchResponse>

export interface HermesSkillBundleFile {
  path: string
  content: Buffer
}

export interface HermesSkillBundle {
  id: string
  origin: string
  files: HermesSkillBundleFile[]
  upstream?: { repo: string; path: string }
}

async function fetcherText(fetcher: HermesHubFetcher, url: string, headers?: Record<string, string>): Promise<{ status: number; text: string }> {
  const resp = await fetcher(url, headers !== undefined ? { headers } : undefined)
  return { status: resp.status, text: await resp.text() }
}

async function fetcherBytes(fetcher: HermesHubFetcher, url: string, headers?: Record<string, string>): Promise<{ status: number; bytes: Buffer }> {
  const resp = await fetcher(url, headers !== undefined ? { headers } : undefined)
  if (typeof resp.arrayBuffer === "function") {
    return { status: resp.status, bytes: Buffer.from(await resp.arrayBuffer()) }
  }
  return { status: resp.status, bytes: Buffer.from(await resp.text(), "utf8") }
}

function refusal(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, code, error: `${code}: ${message}`, ...extra }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertSafeRelPath(path: string): string | undefined {
  const rel = path.replace(/\\/g, "/")
  if (rel.startsWith("/") || rel === "" || rel.split("/").some((p) => p === ".." || p === ".")) return undefined
  return rel
}

function readTreeFiles(root: string, excludeTop: ReadonlySet<string> = new Set([".git", "node_modules"])): HermesSkillBundleFile[] {
  const out: HermesSkillBundleFile[] = []
  const walk = (dir: string, rel: string): void => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (rel === "" && excludeTop.has(name)) continue
      const child = join(dir, name)
      const childRel = rel === "" ? name : `${rel}/${name}`
      let st
      try {
        st = lstatSync(child)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(child, childRel)
      else if (st.isFile() || st.isSymbolicLink()) {
        try {
          out.push({ path: childRel, content: readFileSync(child) })
        } catch {
          // Unreadable files are skipped, never fabricated.
        }
      }
    }
  }
  walk(root, "")
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function writeBundleFiles(bundle: HermesSkillBundle, destDir: string): string[] {
  const written: string[] = []
  const destResolved = resolve(destDir)
  for (const file of bundle.files) {
    const rel = assertSafeRelPath(file.path)
    if (rel === undefined) throw new Error(`bundle file path refused (traversal): ${file.path}`)
    const target = join(destDir, ...rel.split("/"))
    if (!resolve(target).startsWith(`${destResolved}${sep}`)) throw new Error(`bundle file path escapes destination: ${file.path}`)
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, file.content, { mode: 0o644 })
    renameSync(tmp, target)
    written.push(rel)
  }
  return written.sort()
}

// ---------------------------------------------------------------------------
// Version semantics (V07)
// ---------------------------------------------------------------------------

/** Gateway payload version shape: echoed after validation, never compared. */
export const GATEWAY_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function validateGatewayVersionShape(version: unknown): string | undefined {
  return typeof version === "string" && GATEWAY_VERSION_RE.test(version) ? version : undefined
}

/**
 * Content-hash version (V07): `sha256:` over sorted (relpath, bytes)
 * pairs. The frontmatter `version:` field is provenance only and is
 * never compared by the loader; updates key on this content hash.
 */
export function contentHashVersion(input: string | readonly HermesSkillBundleFile[]): string {
  const files = typeof input === "string" ? readTreeFiles(input, new Set([".git", "node_modules", ".archive", ".locks"])) : [...input]
  const hash = createHash("sha256")
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(file.path)
    hash.update("\0")
    hash.update(file.content)
    hash.update("\0")
  }
  return `sha256:${hash.digest("hex")}`
}

// ---------------------------------------------------------------------------
// Install guard (V04): shouldAllowInstall
// ---------------------------------------------------------------------------

export interface HermesInstallGuardFinding {
  path: string
  pattern: string
}

export type HermesSkillScanDep = (content: string, path: string) => string[]

/**
 * Install guard: scans every text-decodable bundle file; any threat
 * finding refuses the install. The scan dep is injected (default: the
 * W3 threat scan); a throwing scan dep refuses fail-closed.
 */
export function shouldAllowInstall(
  bundle: HermesSkillBundle,
  scanDep?: HermesSkillScanDep,
): { allowed: boolean; findings: HermesInstallGuardFinding[] } {
  const scan: HermesSkillScanDep = scanDep ?? ((content) => scanForThreats(content))
  const findings: HermesInstallGuardFinding[] = []
  for (const file of bundle.files) {
    const rel = assertSafeRelPath(file.path)
    if (rel === undefined) {
      findings.push({ path: file.path, pattern: "traversal_path" })
      continue
    }
    let text: string
    try {
      text = file.content.toString("utf8")
    } catch {
      continue
    }
    let patterns: string[]
    try {
      patterns = scan(text, rel)
    } catch {
      findings.push({ path: rel, pattern: "scan_failure" })
      continue
    }
    for (const pattern of patterns) findings.push({ path: rel, pattern })
  }
  return { allowed: findings.length === 0, findings }
}

// ---------------------------------------------------------------------------
// OptionalSkillSource (V03): official/<category>/<skill>
// ---------------------------------------------------------------------------

export const OFFICIAL_SKILL_SOURCE_ID = "official"
export const OFFICIAL_SKILL_TRUST = "builtin"
export const OFFICIAL_SKILL_ID_PREFIX = "official/"

export function parseOfficialSkillId(id: string): { category: string; skill: string } | undefined {
  if (!id.startsWith(OFFICIAL_SKILL_ID_PREFIX)) return undefined
  const rest = id.slice(OFFICIAL_SKILL_ID_PREFIX.length)
  const parts = rest.split("/")
  if (parts.length !== 2) return undefined
  const [category, skill] = parts as [string, string]
  if (category === "" || skill === "" || category === "." || category === ".." || skill === "." || skill === "..") return undefined
  if (category.includes("\\") || skill.includes("\\")) return undefined
  return { category, skill }
}

export interface HermesOfficialSourceDeps {
  localRoot?: string
  fetcher?: HermesHubFetcher
  repo?: string
  branch?: string
  scanDep?: HermesSkillScanDep
}

export interface HermesOfficialListEntry {
  id: string
  name: string
  category: string
  source: "local"
}

export class OptionalSkillSource {
  readonly SOURCE_ID = OFFICIAL_SKILL_SOURCE_ID
  readonly trust = OFFICIAL_SKILL_TRUST
  constructor(private readonly deps: HermesOfficialSourceDeps = {}) {}

  list(): HermesOfficialListEntry[] {
    const root = this.deps.localRoot
    if (root === undefined || !existsSync(root)) return []
    const out: HermesOfficialListEntry[] = []
    const walk = (dir: string, category: string, depth: number): void => {
      let names: string[]
      try {
        names = readdirSync(dir).sort()
      } catch {
        return
      }
      if (names.includes("SKILL.md")) {
        const skill = basename(dir)
        out.push({ id: `${OFFICIAL_SKILL_SOURCE_ID}/${category}/${skill}`, name: skill, category, source: "local" })
        return
      }
      if (depth >= 3) return
      for (const name of names) {
        if (name.startsWith(".")) continue
        const child = join(dir, name)
        try {
          if (statSync(child).isDirectory()) walk(child, category, depth + 1)
        } catch {
          // Skip unreadable dirs.
        }
      }
    }
    let categories: string[]
    try {
      categories = readdirSync(root).sort()
    } catch {
      return []
    }
    for (const category of categories) {
      const catDir = join(root, category)
      try {
        if (statSync(catDir).isDirectory()) walk(catDir, category, 0)
      } catch {
        continue
      }
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  private localSkillDir(category: string, skill: string): string | undefined {
    const root = this.deps.localRoot
    if (root === undefined) return undefined
    const direct = join(root, category, skill)
    if (existsSync(join(direct, "SKILL.md"))) return direct
    const catDir = join(root, category)
    let containers: string[]
    try {
      containers = readdirSync(catDir).sort()
    } catch {
      return undefined
    }
    for (const container of containers) {
      const nested = join(catDir, container, skill)
      if (existsSync(join(nested, "SKILL.md"))) return nested
    }
    return undefined
  }

  async fetchBundle(id: string): Promise<HermesSkillBundle | Record<string, unknown>> {
    const parsed = parseOfficialSkillId(id)
    if (parsed === undefined) {
      return refusal("invalid_official_skill_id", `skill id '${id}' must have the form official/<category>/<skill>`, { id })
    }
    const localDir = this.localSkillDir(parsed.category, parsed.skill)
    if (localDir !== undefined) {
      const files = readTreeFiles(localDir, new Set([".git", "node_modules"]))
      const skillMd = files.find((f) => f.path === "SKILL.md")
      const upstream = skillMd !== undefined ? upstreamPointerOf(skillMd.content.toString("utf8")) : undefined
      if (upstream !== undefined) {
        const remote = await fetchGitHubDirBundle(this.deps.fetcher, upstream.repo, upstream.path, id)
        if (!("ok" in remote && remote["ok"] === false)) return remote as HermesSkillBundle
        return remote
      }
      return { id, origin: "local", files }
    }
    if (this.deps.fetcher === undefined) {
      return refusal("hermes_skills_hub_fetcher_missing", "official fallback fetch requires the injected dep 'fetcher'; none was provided, so no network call is faked", {
        missingDep: "fetcher",
        id,
      })
    }
    const repo = this.deps.repo ?? "NousResearch/hermes-agent"
    const path = `optional-skills/${parsed.category}/${parsed.skill}`
    return fetchGitHubDirBundle(this.deps.fetcher, repo, path, id, this.deps.branch)
  }

  async install(id: string, skillsDir: string, opts: { overwrite?: boolean; scanDep?: HermesSkillScanDep } = {}): Promise<Record<string, unknown>> {
    const bundleOrRefusal = await this.fetchBundle(id)
    if (!Array.isArray((bundleOrRefusal as HermesSkillBundle).files)) return bundleOrRefusal as Record<string, unknown>
    const bundle = bundleOrRefusal as HermesSkillBundle
    const guard = shouldAllowInstall(bundle, opts.scanDep ?? this.deps.scanDep)
    if (!guard.allowed) {
      return refusal("skill_install_guard_refused", "install guard refused this bundle", { id, findings: guard.findings })
    }
    const parsed = parseOfficialSkillId(id)!
    const destDir = join(skillsDir, parsed.category, parsed.skill)
    if (existsSync(destDir) && opts.overwrite !== true) {
      return refusal("skill_install_exists", `skill '${id}' already exists at ${destDir}; pass overwrite to replace it`, { id, path: destDir })
    }
    try {
      const written = writeBundleFiles(bundle, destDir)
      return { ok: true, id, path: destDir, origin: bundle.origin, files: written, fileCount: written.length }
    } catch (err) {
      return refusal("skill_install_failed", err instanceof Error ? err.message : String(err), { id })
    }
  }
}

export function upstreamPointerOf(skillMdContent: string): { repo: string; path: string } | undefined {
  const { frontmatter } = parseFrontmatter(skillMdContent)
  const meta = isRecord(frontmatter["metadata"]) && isRecord(frontmatter["metadata"]["hermes"]) ? frontmatter["metadata"]["hermes"] : undefined
  const upstream = meta?.["upstream"]
  if (!isRecord(upstream)) return undefined
  const repo = upstream["repo"]
  const path = upstream["path"]
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return undefined
  if (typeof path !== "string" || assertSafeRelPath(path) === undefined) return undefined
  return { repo, path }
}

async function fetchGitHubDirBundle(
  fetcher: HermesHubFetcher | undefined,
  repo: string,
  path: string,
  id: string,
  branch?: string,
): Promise<HermesSkillBundle | Record<string, unknown>> {
  if (fetcher === undefined) {
    return refusal("hermes_skills_hub_fetcher_missing", "GitHub fallback fetch requires the injected dep 'fetcher'", { missingDep: "fetcher", id })
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return refusal("invalid_upstream_repo", `upstream repo '${repo}' must have the form owner/name`, { id })
  }
  const cleanPath = assertSafeRelPath(path)
  if (cleanPath === undefined) return refusal("invalid_upstream_path", `upstream path '${path}' is not a safe relative path`, { id })
  const files: HermesSkillBundleFile[] = []
  const queue: string[] = [cleanPath]
  const seenDirs = new Set<string>()
  while (queue.length > 0) {
    const dir = queue.shift()!
    if (seenDirs.has(dir)) continue
    seenDirs.add(dir)
    const url = `https://api.github.com/repos/${repo}/contents/${dir}${branch !== undefined ? `?ref=${encodeURIComponent(branch)}` : ""}`
    const listing = await fetcherText(fetcher, url, { Accept: "application/vnd.github+json" })
    if (listing.status < 200 || listing.status >= 300) {
      return refusal("hub_fetch_failed", `GitHub contents fetch for ${repo}/${dir} returned status ${listing.status}`, { id, status: listing.status })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(listing.text)
    } catch {
      return refusal("hub_fetch_unparsable", `GitHub contents response for ${repo}/${dir} was not JSON`, { id })
    }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    for (const item of items) {
      if (!isRecord(item)) continue
      const itemPath = typeof item["path"] === "string" ? item["path"] : ""
      const rel = itemPath.startsWith(`${cleanPath}/`) ? itemPath.slice(cleanPath.length + 1) : ""
      const safeRel = rel !== "" ? assertSafeRelPath(rel) : undefined
      if (item["type"] === "dir") {
        if (itemPath !== "" && assertSafeRelPath(itemPath) !== undefined) queue.push(itemPath)
        else return refusal("hub_fetch_traversal_refused", `GitHub listing entry path '${itemPath}' is unsafe`, { id })
      } else if (item["type"] === "file") {
        if (safeRel === undefined) return refusal("hub_fetch_traversal_refused", `GitHub listing entry path '${itemPath}' is unsafe`, { id })
        const downloadUrl = typeof item["download_url"] === "string" ? item["download_url"] : undefined
        if (downloadUrl === undefined) continue
        const got = await fetcherBytes(fetcher, downloadUrl)
        if (got.status < 200 || got.status >= 300) {
          return refusal("hub_fetch_failed", `GitHub file fetch ${itemPath} returned status ${got.status}`, { id, status: got.status })
        }
        files.push({ path: safeRel, content: got.bytes })
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { id, origin: `github:${repo}`, files }
}

// ---------------------------------------------------------------------------
// Hub sources (V04/K14): offline caches + network adapters over the fetcher
// ---------------------------------------------------------------------------

export const HUB_SOURCE_KINDS = ["well-known", "url", "lobehub", "browse-sh", "github", "clawhub", "skillssh", "hermes-index"] as const
export type HermesHubSourceKind = (typeof HUB_SOURCE_KINDS)[number]

export interface HermesHubSearchRow {
  id: string
  name: string
  description: string
  source: string
  url?: string
}

export interface HermesHubSourcesDeps {
  fetcher?: HermesHubFetcher
  /** Offline shipped-index JSON loaders keyed by source kind (K14). */
  indexLoaders?: Partial<Record<HermesHubSourceKind, () => unknown>>
  endpoints?: Partial<Record<HermesHubSourceKind, string>>
}

function rowsFromIndexJson(data: unknown, source: string): HermesHubSearchRow[] {
  const list: unknown[] = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data["skills"]) ? (data["skills"] as unknown[]) : isRecord(data) && Array.isArray(data["items"]) ? (data["items"] as unknown[]) : []
  const out: HermesHubSearchRow[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const name = typeof item["name"] === "string" ? item["name"] : typeof item["id"] === "string" ? item["id"] : ""
    if (name === "") continue
    out.push({
      id: typeof item["id"] === "string" ? item["id"] : name,
      name,
      description: typeof item["description"] === "string" ? item["description"] : "",
      source,
      ...(typeof item["url"] === "string" ? { url: item["url"] } : {}),
    })
  }
  return out
}

export interface HermesHubSourceAdapter {
  kind: HermesHubSourceKind
  search(query: string): Promise<HermesHubSearchRow[] | Record<string, unknown>>
  fetchBundle(id: string): Promise<HermesSkillBundle | Record<string, unknown>>
}

export const HUB_DEFAULT_ENDPOINTS: Record<HermesHubSourceKind, string> = {
  "well-known": "https://hermes-agent.nousresearch.com/.well-known/skills/index.json",
  url: "",
  lobehub: "https://lobehub.com/skills",
  "browse-sh": "https://browse.sh/skills",
  github: "https://api.github.com/repos",
  clawhub: "https://clawhub.ai/api/search",
  skillssh: "https://skills.sh/api/search",
  "hermes-index": "https://hermes-agent.nousresearch.com/skills/index.json",
}

export function createHubSources(deps: HermesHubSourcesDeps = {}): Record<HermesHubSourceKind, HermesHubSourceAdapter> {
  const offlineSearch = (kind: HermesHubSourceKind, query: string): HermesHubSearchRow[] | Record<string, unknown> => {
    const loader = deps.indexLoaders?.[kind]
    if (loader === undefined) {
      return refusal("hub_index_loader_missing", `offline index search for source '${kind}' requires the injected index loader dep 'indexLoaders.${kind}'`, {
        missingDep: `indexLoaders.${kind}`,
      })
    }
    let data: unknown
    try {
      data = loader()
    } catch (err) {
      return refusal("hub_index_loader_failed", err instanceof Error ? err.message : String(err))
    }
    const q = query.toLowerCase()
    return rowsFromIndexJson(data, kind).filter(
      (r) => q === "" || r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q) || r.id.toLowerCase().includes(q),
    )
  }
  const networkSearch = async (kind: HermesHubSourceKind, query: string): Promise<HermesHubSearchRow[] | Record<string, unknown>> => {
    if (deps.fetcher === undefined) {
      return refusal("hermes_skills_hub_fetcher_missing", `hub search for source '${kind}' requires the injected dep 'fetcher'`, { missingDep: "fetcher" })
    }
    const base = deps.endpoints?.[kind] ?? HUB_DEFAULT_ENDPOINTS[kind]
    const url = `${base}?q=${encodeURIComponent(query)}`
    const got = await fetcherText(deps.fetcher, url, { Accept: "application/json" })
    if (got.status < 200 || got.status >= 300) return refusal("hub_fetch_failed", `hub search '${kind}' returned status ${got.status}`, { status: got.status })
    try {
      return rowsFromIndexJson(JSON.parse(got.text), kind)
    } catch {
      return refusal("hub_fetch_unparsable", `hub search '${kind}' returned non-JSON`)
    }
  }
  const offlineKinds: HermesHubSourceKind[] = ["lobehub", "browse-sh", "skillssh", "hermes-index"]
  const make = (kind: HermesHubSourceKind): HermesHubSourceAdapter => ({
    kind,
    async search(query: string) {
      if (offlineKinds.includes(kind)) {
        if (deps.indexLoaders?.[kind] !== undefined) return offlineSearch(kind, query)
        if (deps.fetcher !== undefined) return networkSearch(kind, query)
        return offlineSearch(kind, query)
      }
      if (kind === "github" || kind === "well-known") return networkSearch(kind, query)
      if (kind === "url") return refusal("hub_search_unsupported", "the url source is fetch-by-URL only and has no search index", { source: kind })
      return networkSearch(kind, query)
    },
    async fetchBundle(id: string) {
      if (kind === "url") {
        if (deps.fetcher === undefined) return refusal("hermes_skills_hub_fetcher_missing", "url-source fetch requires the injected dep 'fetcher'", { missingDep: "fetcher", id })
        const got = await fetcherBytes(deps.fetcher, id)
        if (got.status < 200 || got.status >= 300) return refusal("hub_fetch_failed", `url fetch returned status ${got.status}`, { id, status: got.status })
        return { id, origin: "url", files: [{ path: "SKILL.md", content: got.bytes }] } satisfies HermesSkillBundle
      }
      if (kind === "github") {
        const slash = id.indexOf("/")
        const rest = slash === -1 ? "" : id.slice(slash + 1)
        const parts = id.split("/")
        if (parts.length < 3) return refusal("invalid_github_skill_id", `github skill id '${id}' must have the form owner/repo/<path>`, { id })
        void rest
        return fetchGitHubDirBundle(deps.fetcher, `${parts[0]}/${parts[1]}`, parts.slice(2).join("/"), id)
      }
      if (offlineKinds.includes(kind)) return refusal("hub_fetch_requires_online_source", `source '${kind}' is a search-index source; fetch its skills through the github/url sources`, { id, source: kind })
      return refusal("hub_fetch_unsupported", `source '${kind}' has no bundle fetch in this adapter`, { id, source: kind })
    },
  })
  const record = {} as Record<HermesHubSourceKind, HermesHubSourceAdapter>
  for (const kind of HUB_SOURCE_KINDS) record[kind] = make(kind)
  return record
}

/** Hub search over the offline shipped caches (no network) plus opted-in network sources. */
export async function searchHubSkills(
  query: string,
  deps: HermesHubSourcesDeps & { kinds?: readonly HermesHubSourceKind[]; offlineOnly?: boolean } = {},
): Promise<{ ok: boolean; results: HermesHubSearchRow[]; failures: Array<{ source: string; code: string }> }> {
  const sources = createHubSources({ ...deps, fetcher: deps.offlineOnly === true ? undefined : deps.fetcher })
  const kinds = deps.kinds ?? (["lobehub", "browse-sh", "skillssh", "hermes-index"] as const)
  const results: HermesHubSearchRow[] = []
  const failures: Array<{ source: string; code: string }> = []
  for (const kind of kinds) {
    const searched = await sources[kind].search(query)
    if (Array.isArray(searched)) results.push(...searched)
    else failures.push({ source: kind, code: String(searched["code"] ?? "hub_search_failed") })
  }
  results.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { ok: failures.length === 0, results, failures }
}

// ---------------------------------------------------------------------------
// Gateway managed guides (K12)
// ---------------------------------------------------------------------------

export interface HermesGatewayGuide {
  slug: string
  name: string
  gate: string
  loadName: string
}

export const GATEWAY_SKILL_GUIDES: readonly HermesGatewayGuide[] = [{ slug: "hosted-artifacts", name: "hosted-artifacts", gate: "hosted-artifacts", loadName: "gateway:hosted-artifacts" }]
export const GUIDES = GATEWAY_SKILL_GUIDES
export const GATEWAY_GUIDE_MAX_BYTES = 256 * 1024
export const GATEWAY_GUIDE_MAX_FILES = 32

/**
 * Parses the JWT `flags` claim WITHOUT signature verification: the
 * payload is decoded unverified purely to decide which guides the
 * cached token grants. No authenticity claim is made here; the
 * gateway validates the bearer on the fetch itself.
 */
export function parseGatewayJwtFlags(token: string): string[] {
  const parts = token.split(".")
  if (parts.length < 2) return []
  try {
    const payload = parts[1]!
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    const decoded: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    if (!isRecord(decoded)) return []
    for (const key of ["flags", "feature_flags", "gates", "features"]) {
      const value = decoded[key]
      if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string")
      if (isRecord(value)) return Object.keys(value).filter((k) => value[k] === true)
    }
    return []
  } catch {
    return []
  }
}

export interface HermesGatewayGuidesDeps {
  tokenSource?: () => Promise<string | null> | string | null
  fetcher?: HermesHubFetcher
  baseUrl?: string
  config?: unknown
}

function gatewayGateEnabled(config: unknown, gate: string): boolean {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return false
  const rec = config as Record<string, unknown>
  const skills = isRecord(rec["skills"]) ? rec["skills"] : rec
  const guides = skills["gateway_guides"]
  if (isRecord(guides) && guides[gate] === true) return true
  if (Array.isArray(skills["gateway_guide_gates"]) && (skills["gateway_guide_gates"] as unknown[]).includes(gate)) return true
  return false
}

export async function listGatewayGuides(deps: HermesGatewayGuidesDeps = {}): Promise<Record<string, unknown>> {
  if (deps.tokenSource === undefined) {
    return refusal("hermes_gateway_token_source_missing", "gateway guide listing requires the injected dep 'tokenSource' (cached JWT flags claim + config only, no network)", {
      missingDep: "tokenSource",
      guides: [],
    })
  }
  let token: string | null
  try {
    token = await deps.tokenSource()
  } catch {
    token = null
  }
  const flags = token !== null && token !== "" ? parseGatewayJwtFlags(token) : []
  const guides = GATEWAY_SKILL_GUIDES.filter((g) => flags.includes(g.gate) || gatewayGateEnabled(deps.config, g.gate)).map((g) => ({
    slug: g.slug,
    name: g.name,
    load_name: g.loadName,
    gate: g.gate,
  }))
  return { ok: true, guides }
}

/** Delta announcement for granted guides (rides a user/tool message; prompt bytes untouched). */
export function announceGatewayDelta(previousSlugs: readonly string[], nextSlugs: readonly string[]): string {
  const added = nextSlugs.filter((s) => !previousSlugs.includes(s)).sort()
  if (added.length === 0) return ""
  return added.map((s) => `Skill guide available: gateway:${s}`).join("\n")
}

export async function viewGatewayGuide(slug: string, deps: HermesGatewayGuidesDeps & { filePath?: string } = {}): Promise<Record<string, unknown>> {
  const guide = GATEWAY_SKILL_GUIDES.find((g) => g.slug === slug)
  if (guide === undefined) return refusal("gateway_guide_not_found", `no managed gateway guide '${slug}'`, { slug })
  if (deps.tokenSource === undefined) {
    return refusal("hermes_gateway_token_source_missing", "gateway guide fetch requires the injected dep 'tokenSource' (bearer is mandatory)", { missingDep: "tokenSource", slug })
  }
  if (deps.fetcher === undefined) {
    return refusal("hermes_skills_hub_fetcher_missing", "gateway guide fetch requires the injected dep 'fetcher'", { missingDep: "fetcher", slug })
  }
  let token: string | null
  try {
    token = await deps.tokenSource()
  } catch {
    token = null
  }
  if (token === null || token === "") {
    return refusal("gateway_bearer_missing", "gateway guide fetch requires a bearer token from tokenSource", { slug })
  }
  const base = (deps.baseUrl ?? "").replace(/\/$/, "")
  const got = await fetcherText(deps.fetcher, `${base}/v1/skills/${encodeURIComponent(slug)}`, { Authorization: `Bearer ${token}` })
  if (got.status < 200 || got.status >= 300) return refusal("gateway_fetch_failed", `gateway guide fetch returned status ${got.status}`, { slug, status: got.status })
  if (Buffer.byteLength(got.text, "utf8") > GATEWAY_GUIDE_MAX_BYTES) {
    return refusal("gateway_guide_too_large", `gateway guide payload exceeds ${GATEWAY_GUIDE_MAX_BYTES} bytes`, { slug })
  }
  let payload: unknown
  try {
    payload = JSON.parse(got.text)
  } catch {
    return refusal("gateway_payload_unparsable", "gateway guide payload was not JSON", { slug })
  }
  if (!isRecord(payload)) return refusal("gateway_payload_unparsable", "gateway guide payload was not an object", { slug })
  const versionRaw = payload["version"]
  const version = versionRaw === undefined ? undefined : validateGatewayVersionShape(versionRaw)
  if (versionRaw !== undefined && version === undefined) {
    return refusal("gateway_version_invalid", `gateway guide version '${String(versionRaw)}' does not match the expected shape`, { slug })
  }
  const rawFiles = Array.isArray(payload["files"]) ? (payload["files"] as unknown[]) : Array.isArray(payload["linked_files"]) ? (payload["linked_files"] as unknown[]) : []
  const files: Array<{ path: string; content: string }> = []
  const excluded: string[] = []
  for (const item of rawFiles) {
    if (!isRecord(item) || typeof item["path"] !== "string" || typeof item["content"] !== "string") continue
    const rel = assertSafeRelPath(item["path"])
    const eligible = rel !== undefined && rel.endsWith(".md") && (rel.startsWith("references/") || rel.startsWith("examples/"))
    if (!eligible) {
      excluded.push(item["path"])
      continue
    }
    files.push({ path: rel, content: item["content"] })
  }
  if (files.length > GATEWAY_GUIDE_MAX_FILES) {
    return refusal("gateway_guide_too_many_files", `gateway guide carries ${files.length} linked files (max ${GATEWAY_GUIDE_MAX_FILES})`, { slug })
  }
  const content = typeof payload["content"] === "string" ? payload["content"] : typeof payload["body"] === "string" ? payload["body"] : ""
  if (deps.filePath !== undefined) {
    const wanted = files.find((f) => f.path === deps.filePath)
    if (wanted === undefined) return refusal("gateway_file_not_found", `guide file '${deps.filePath}' is not served by this guide`, { slug, available_files: files.map((f) => f.path) })
    return { ok: true, slug, load_name: guide.loadName, file_path: wanted.path, content: wanted.content }
  }
  return {
    ok: true,
    slug,
    name: typeof payload["name"] === "string" ? payload["name"] : guide.name,
    load_name: guide.loadName,
    ...(version !== undefined ? { version } : {}),
    description: typeof payload["description"] === "string" ? payload["description"] : "",
    content,
    linked_files: files.map((f) => f.path),
    files,
    ...(excluded.length > 0 ? { excluded_files: excluded } : {}),
  }
}

// ---------------------------------------------------------------------------
// Bundled sync (V02)
// ---------------------------------------------------------------------------

export type HermesBundledManifest = Map<string, string>

export function parseBundledManifest(text: string): HermesBundledManifest {
  const map: HermesBundledManifest = new Map()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    const colon = trimmed.indexOf(":")
    if (colon <= 0) continue
    map.set(trimmed.slice(0, colon), trimmed.slice(colon + 1).trim())
  }
  return map
}

export function formatBundledManifest(manifest: HermesBundledManifest): string {
  return [...manifest.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, hash]) => `${name}:${hash}`)
    .join("\n")
}

function md5TreeHash(root: string, excludeRelPaths: ReadonlySet<string> = new Set()): string {
  const hash = createHash("md5")
  const files = readTreeFiles(root, new Set([".git", "node_modules"])).filter((f) => !excludeRelPaths.has(f.path))
  for (const file of files) {
    hash.update(file.path)
    hash.update("\0")
    hash.update(file.content)
    hash.update("\0")
  }
  return hash.digest("hex")
}

export function bundledTreeHash(root: string): string {
  return md5TreeHash(root)
}

export interface HermesBundledSourceEntry {
  name: string
  dir: string
  relPath: string
}

export type HermesBundledSourceDep = { root: string } | { listBundled(): HermesBundledSourceEntry[] }

function listBundledEntries(dep: HermesBundledSourceDep): HermesBundledSourceEntry[] {
  if ("listBundled" in dep) return dep.listBundled()
  const root = dep.root
  const out: HermesBundledSourceEntry[] = []
  const walk = (dir: string, rel: string, depth: number): void => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    if (names.includes("SKILL.md")) {
      let name = basename(dir)
      try {
        const fm = parseFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8")).frontmatter
        const normalized = normalizeSkillFrontmatter(fm)
        if (normalized.name !== undefined && normalized.name !== "") name = normalized.name
      } catch {
        // Fall back to the directory basename.
      }
      out.push({ name, dir, relPath: rel })
      return
    }
    if (depth >= 3) return
    for (const name of names) {
      if (name.startsWith(".")) continue
      const child = join(dir, name)
      try {
        if (statSync(child).isDirectory()) walk(child, rel === "" ? name : `${rel}/${name}`, depth + 1)
      } catch {
        continue
      }
    }
  }
  walk(root, "", 0)
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function copyTreeFiles(fromDir: string, toDir: string): string[] {
  const files = readTreeFiles(fromDir, new Set([".git", "node_modules"]))
  const written: string[] = []
  for (const file of files) {
    const target = join(toDir, ...file.path.split("/"))
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, file.content, { mode: 0o644 })
    renameSync(tmp, target)
    written.push(file.path)
  }
  return written.sort()
}

export interface HermesBundledSyncReport {
  seeded: string[]
  updated: string[]
  unchanged: string[]
  skippedCustomized: string[]
  skippedDeleted: string[]
  skippedSuppressed: string[]
  skippedExists: string[]
  manifestDropped: string[]
  essentialOnly: boolean
}

/**
 * Bundled sync (V02): manifest `.bundled_manifest` v2 `name:<md5-tree>`.
 * A skill updates only when the bundled copy changed AND the user copy
 * still matches the manifest origin hash apart from local-only
 * `references/` additions; customized copies SKIP. User-deleted and
 * curator-suppressed skills are never re-seeded. Upstream-removed
 * skills leave the manifest once no active/archived copy remains.
 * `.no-bundled-skills` seeds the essential skill only.
 */
export function syncBundledSkills(profileDir: string, bundledSource: HermesBundledSourceDep): HermesBundledSyncReport {
  const report: HermesBundledSyncReport = {
    seeded: [],
    updated: [],
    unchanged: [],
    skippedCustomized: [],
    skippedDeleted: [],
    skippedSuppressed: [],
    skippedExists: [],
    manifestDropped: [],
    essentialOnly: false,
  }
  const manifestPath = join(profileDir, ".bundled_manifest")
  const manifest: HermesBundledManifest = existsSync(manifestPath) ? parseBundledManifest(readFileSync(manifestPath, "utf8")) : new Map()
  const suppressed = new Set<string>()
  const suppressedPath = join(profileDir, ".curator_suppressed")
  if (existsSync(suppressedPath)) {
    for (const line of readFileSync(suppressedPath, "utf8").split("\n")) {
      const trimmed = line.trim()
      if (trimmed !== "") suppressed.add(trimmed)
    }
  }
  const essentialOnly = existsSync(join(profileDir, ".no-bundled-skills"))
  report.essentialOnly = essentialOnly
  const bundled = listBundledEntries(bundledSource).filter((e) => !essentialOnly || e.name === "hermes-agent")
  const bundledNames = new Set(bundled.map((e) => e.name))
  const nextManifest: HermesBundledManifest = new Map()
  for (const entry of bundled) {
    const bundledHash = md5TreeHash(entry.dir)
    const dest = join(profileDir, ...entry.relPath.split("/"))
    const manifested = manifest.get(entry.name)
    if (manifested !== undefined) {
      if (!existsSync(dest)) {
        report.skippedDeleted.push(entry.name)
        nextManifest.set(entry.name, manifested)
        continue
      }
      if (bundledHash === manifested) {
        report.unchanged.push(entry.name)
        nextManifest.set(entry.name, manifested)
        continue
      }
      const originFiles = new Set(readTreeFiles(entry.dir, new Set([".git", "node_modules"])).map((f) => f.path))
      const userFiles = readTreeFiles(dest, new Set([".git", "node_modules"])).map((f) => f.path)
      const localOnly = new Set(userFiles.filter((p) => !originFiles.has(p)))
      const onlyLocalReferences = [...localOnly].every((p) => p.startsWith("references/"))
      const userOriginHash = md5TreeHash(dest, localOnly)
      if (onlyLocalReferences && userOriginHash === manifested) {
        copyTreeFiles(entry.dir, dest)
        report.updated.push(entry.name)
        nextManifest.set(entry.name, bundledHash)
      } else {
        report.skippedCustomized.push(entry.name)
        nextManifest.set(entry.name, manifested)
      }
      continue
    }
    if (suppressed.has(entry.name)) {
      report.skippedSuppressed.push(entry.name)
      continue
    }
    if (existsSync(dest)) {
      report.skippedExists.push(entry.name)
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    copyTreeFiles(entry.dir, dest)
    report.seeded.push(entry.name)
    nextManifest.set(entry.name, bundledHash)
  }
  for (const [name, hash] of manifest.entries()) {
    if (bundledNames.has(name)) continue
    const relPaths = [`${name}`, ...bundled.map((b) => b.relPath).filter((r) => basename(r) === name)]
    const anyCopy = relPaths.some((rel) => existsSync(join(profileDir, ...rel.split("/")))) || existsSync(join(profileDir, ".archive", name))
    if (!anyCopy) {
      report.manifestDropped.push(name)
      continue
    }
    nextManifest.set(name, hash)
  }
  mkdirSync(profileDir, { recursive: true })
  const tmp = `${manifestPath}.tmp-${process.pid}`
  writeFileSync(tmp, formatBundledManifest(nextManifest) + (nextManifest.size > 0 ? "\n" : ""), { mode: 0o644 })
  renameSync(tmp, manifestPath)
  for (const key of ["seeded", "updated", "unchanged", "skippedCustomized", "skippedDeleted", "skippedSuppressed", "skippedExists", "manifestDropped"] as const) {
    report[key].sort()
  }
  return report
}

// ---------------------------------------------------------------------------
// Bundles / preload / index delta / slash commands (K13)
// ---------------------------------------------------------------------------

export class HermesSkillBundleRegistry {
  private readonly bundles = new Map<string, string[]>()

  register(name: string, skills: readonly string[]): { ok: boolean; code?: string; error?: string } {
    if (name === "" || name.includes("/") || name.includes("\\")) {
      return { ok: false, code: "invalid_bundle_name", error: `invalid_bundle_name: bundle name '${name}' must be a single segment` }
    }
    this.bundles.set(name, [...skills])
    return { ok: true }
  }

  resolve(name: string, seen: ReadonlySet<string> = new Set()): { ok: boolean; code?: string; error?: string; skills?: string[] } {
    const members = this.bundles.get(name)
    if (members === undefined) return { ok: false, code: "bundle_not_found", error: `bundle_not_found: no bundle named '${name}'` }
    if (seen.has(name)) return { ok: false, code: "bundle_cycle", error: `bundle_cycle: bundle '${name}' expands to itself` }
    const nextSeen = new Set(seen)
    nextSeen.add(name)
    const out: string[] = []
    for (const member of members) {
      if (this.bundles.has(member)) {
        const nested = this.resolve(member, nextSeen)
        if (!nested.ok) return nested
        for (const s of nested.skills ?? []) if (!out.includes(s)) out.push(s)
      } else if (!out.includes(member)) {
        out.push(member)
      }
    }
    return { ok: true, skills: out }
  }

  list(): Array<{ name: string; skills: string[] }> {
    return [...this.bundles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([name, skills]) => ({ name, skills: [...skills] }))
  }
}

export interface HermesPreloadMessage {
  role: "user"
  text: string
}

/** Preload resolver: skill bodies ride as user messages, never system text. */
export async function resolveSkillPreload(
  names: readonly string[],
  loadBody: (nameOrLoadName: string) => Promise<string | undefined>,
  bundleRegistry?: HermesSkillBundleRegistry,
): Promise<{ ok: boolean; messages: HermesPreloadMessage[]; missing: string[] }> {
  const expanded: string[] = []
  for (const name of names) {
    if (bundleRegistry?.list().some((b) => b.name === name) === true) {
      const resolved = bundleRegistry.resolve(name)
      if (resolved.ok) expanded.push(...(resolved.skills ?? []))
    } else {
      expanded.push(name)
    }
  }
  const messages: HermesPreloadMessage[] = []
  const missing: string[] = []
  for (const target of [...new Set(expanded)]) {
    const body = await loadBody(target)
    if (body === undefined || body === "") missing.push(target)
    else messages.push({ role: "user", text: body })
  }
  return { ok: missing.length === 0, messages, missing }
}

export interface HermesIndexDeltaEntry {
  name: string
  loadName: string
  description?: string
}

export interface HermesIndexDelta {
  added: HermesIndexDeltaEntry[]
  removed: string[]
  text: string
}

/**
 * Index-delta composer (K13): added/removed skill rows ride a user/tool
 * message so the frozen system prompt bytes never change. Pure fn over
 * two index snapshots.
 */
export function composeIndexDelta(
  previous: readonly HermesIndexDeltaEntry[],
  next: readonly HermesIndexDeltaEntry[],
  opts: { descLimit?: number } = {},
): HermesIndexDelta {
  const prevByLoad = new Map(previous.map((e) => [e.loadName, e]))
  const nextByLoad = new Map(next.map((e) => [e.loadName, e]))
  const added = next.filter((e) => !prevByLoad.has(e.loadName)).sort((a, b) => (a.loadName < b.loadName ? -1 : 1))
  const removed = previous.filter((e) => !nextByLoad.has(e.loadName)).map((e) => e.loadName).sort()
  const limit = opts.descLimit ?? 60
  const lines: string[] = []
  if (added.length > 0) {
    lines.push("[skills updated]")
    for (const entry of added) {
      const desc = (entry.description ?? "").replace(/\s+/g, " ").trim()
      const clipped = desc.length > limit ? desc.slice(0, limit) : desc
      lines.push(clipped !== "" ? `- ${entry.loadName}: ${clipped}` : `- ${entry.loadName}`)
    }
  }
  if (removed.length > 0) {
    lines.push("[skills removed]")
    for (const loadName of removed) lines.push(`- ${loadName}`)
  }
  return { added, removed, text: lines.join("\n") }
}

export interface HermesSlashCommandDef {
  command: string
  skill: string
  loadName: string
  description: string
}

/** Slash command table with signature over (loadName, hash) pairs; duplicates refuse. */
export function buildSkillSlashCommands(entries: readonly HermesSkillEntry[]): { commands: Record<string, HermesSlashCommandDef>; signature: string; conflicts: string[] } {
  const commands: Record<string, HermesSlashCommandDef> = {}
  const conflicts: string[] = []
  for (const entry of entries) {
    const command = `/${entry.loadName}`
    if (commands[command] !== undefined) {
      conflicts.push(command)
      continue
    }
    commands[command] = { command, skill: entry.name, loadName: entry.loadName, description: entry.description }
  }
  const signature = createHash("sha256")
    .update(entries.map((e) => `${e.loadName}@${e.hash}`).sort().join("\n"))
    .digest("hex")
  return { commands, signature, conflicts: [...new Set(conflicts)].sort() }
}

export function summarizeEntriesForDelta(entries: readonly HermesSkillEntry[]): HermesIndexDeltaEntry[] {
  return entries.map((e) => ({ name: e.name, loadName: e.loadName, description: e.description }))
}

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

export function parseHermesSkillsHubConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesSkillsHubDeps {
  home?: string
  skillsDir?: string
  fetcher?: HermesHubFetcher
  optionalRoot?: string
  bundledSource?: HermesBundledSourceDep
  indexLoaders?: Partial<Record<HermesHubSourceKind, () => unknown>>
  tokenSource?: HermesGatewayGuidesDeps["tokenSource"]
  gatewayBaseUrl?: string
  endpoints?: Partial<Record<HermesHubSourceKind, string>>
  scanDep?: HermesSkillScanDep
  config?: unknown
}

/**
 * hermes-skills-hub microlith (services-only). Provides
 * `hermes-skills-hub`: official source installs, hub adapters/search,
 * the install guard, gateway guides, bundled sync, bundles/preload/
 * delta/slash helpers, and content-hash versioning.
 */
export function createHermesSkillsHubFeature(deps: HermesSkillsHubDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-skills-hub",
    apiVersion: 1,
    provides: ["hermes-skills-hub"],
    configSchema: { parse: parseHermesSkillsHubConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const homeOf = (): string => deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes")
      const skillsDirOf = (): string => deps.skillsDir ?? join(homeOf(), "skills")
      const optionalSource = new OptionalSkillSource({
        localRoot: deps.optionalRoot,
        fetcher: deps.fetcher,
        scanDep: deps.scanDep,
      })
      const sources = createHubSources({ fetcher: deps.fetcher, indexLoaders: deps.indexLoaders, endpoints: deps.endpoints })
      const bundleRegistry = new HermesSkillBundleRegistry()
      const gatewayDeps = (): HermesGatewayGuidesDeps => ({
        tokenSource: deps.tokenSource,
        fetcher: deps.fetcher,
        baseUrl: deps.gatewayBaseUrl,
        config: deps.config ?? ctx.config,
      })
      const service = {
        optionalSource,
        sources,
        bundleRegistry,
        search: (query: string, opts?: { offlineOnly?: boolean; kinds?: readonly HermesHubSourceKind[] }) =>
          searchHubSkills(query, { fetcher: deps.fetcher, indexLoaders: deps.indexLoaders, endpoints: deps.endpoints, ...opts }),
        installOfficial: (id: string, opts: { overwrite?: boolean } = {}) => optionalSource.install(id, skillsDirOf(), opts),
        fetchOfficialBundle: (id: string) => optionalSource.fetchBundle(id),
        listOfficial: () => optionalSource.list(),
        shouldAllowInstall,
        listGatewayGuides: () => listGatewayGuides(gatewayDeps()),
        viewGatewayGuide: (slug: string, filePath?: string) => viewGatewayGuide(slug, { ...gatewayDeps(), ...(filePath !== undefined ? { filePath } : {}) }),
        announceGatewayDelta,
        syncBundledSkills: () => {
          if (deps.bundledSource === undefined) {
            return refusal("hermes_bundled_source_missing", "bundled sync requires the injected dep 'bundledSource' ({root} or {listBundled})", { missingDep: "bundledSource" }) as unknown as HermesBundledSyncReport
          }
          return syncBundledSkills(skillsDirOf(), deps.bundledSource)
        },
        contentHashVersion,
        composeIndexDelta,
        resolvePreload: resolveSkillPreload,
        buildSkillSlashCommands,
      }
      ctx.services.set("hermes-skills-hub", service)
      ctx.services.set("hermes-skills-hub-service", service)
      ctx.log("hermes-skills-hub ready", {})
      return {}
    },
  })
}
