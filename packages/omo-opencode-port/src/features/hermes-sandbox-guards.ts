// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// S8-X01..X13 sandbox/security floors (W10, rows H924-H936) as pure
// policy functions. These are the canonical floor definitions other
// surfaces consume by reference: the W9 docker backend
// (hermes-terminal-backends.ts dockerRunArgv/dockerMountRefused) and
// the W9 browser supervisor (checkHermesBrowserUrl/scanCodeUrls) keep
// their own implementations; the tests pin equivalence between this
// module's floors and those W9 helpers so the two never drift apart.
// No spawns, no network, no timers: policy only.

import { realpathSync } from "node:fs"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { dockerMountRefused } from "./hermes-terminal-backends.ts"
import { checkHermesBrowserUrl, scanCodeUrls } from "./hermes-browser-supervisor.ts"
import { verifyWebhookSignature, type WebhookSignatureVerdict } from "./hermes-webhooks.ts"
import { isHermesTuiRpcMethod } from "./hermes-tui-gateway.ts"

export type HermesGuardResult = { ok: true; [key: string]: unknown } | { ok: false; code: string; error: string; [key: string]: unknown }

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesGuardResult {
  return { ok: false, code, error, ...extra }
}

// ---------------------------------------------------------------------------
// X01 Docker hardening defaults (canonical shape; W9 dockerRunArgv agrees)
// ---------------------------------------------------------------------------

export const HERMES_DOCKER_HARDENING = {
  capDropAll: true,
  noNewPrivileges: true,
  pidsLimit: 256,
  shmSizeMb: 64,
} as const

export interface HermesDockerHardeningLimits {
  cpus?: number
  memoryMb?: number
  pidsLimit?: number
  /** One-time cgroup probe verdict; false degrades --cpus/--memory with a warning, never silently unlimited. */
  cgroupLimitsAvailable?: boolean
}

/** Flag argv for the hardening defaults, in the same order W9 emits them. */
export function hermesDockerHardeningArgv(limits: HermesDockerHardeningLimits = {}): string[] {
  const argv = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges=true"]
  argv.push("--pids-limit", String(limits.pidsLimit ?? HERMES_DOCKER_HARDENING.pidsLimit))
  if (limits.cgroupLimitsAvailable !== false) {
    if (limits.cpus !== undefined) argv.push("--cpus", String(limits.cpus))
    if (limits.memoryMb !== undefined) argv.push("--memory", `${limits.memoryMb}m`)
  }
  argv.push("--shm-size", `${HERMES_DOCKER_HARDENING.shmSizeMb}m`)
  return argv
}

/** Shape check over a full `docker run` argv: hardening flags present, none weakened. */
export function validateHermesDockerArgv(argv: readonly string[]): { ok: boolean; problems: string[] } {
  const joined = argv.join(" ")
  const problems: string[] = []
  if (!/(^|\s)--cap-drop[=\s]ALL(\s|$)/.test(joined) && !argv.includes("--cap-drop")) {
    problems.push("missing --cap-drop ALL")
  } else if (argv.includes("--cap-drop") && argv[argv.indexOf("--cap-drop") + 1] !== "ALL") {
    problems.push("--cap-drop is not ALL")
  }
  if (!joined.includes("no-new-privileges")) problems.push("missing --security-opt no-new-privileges")
  if (joined.includes("--privileged")) problems.push("--privileged weakens the hardening floor")
  if (argv.includes("--cap-add")) problems.push("--cap-add weakens the hardening floor")
  return { ok: problems.length === 0, problems }
}

// ---------------------------------------------------------------------------
// X02 Mount guard
// ---------------------------------------------------------------------------

function normalizedPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "") || "/"
}

function isAncestorOrEqual(ancestor: string, path: string): boolean {
  const a = normalizedPath(ancestor)
  const b = normalizedPath(path)
  return a === b || b.startsWith(`${a}/`)
}

export interface HermesMountGuardInput {
  source: string
  home?: string
  hermesHome?: string
  profileHomes?: readonly string[]
  installRoot?: string
}

/**
 * Refuses read-write bind sources that are/contain a user home, a
 * Hermes home, any profile home, or the install checkout. Only named
 * work trees (a `workspace`/`workspaces` segment) pass inside a home.
 */
export function evaluateHermesMount(input: HermesMountGuardInput): HermesGuardResult {
  const source = normalizedPath(input.source)
  if (dockerMountRefused(source)) {
    return refusal("docker_mount_refused", `mount source '${input.source}' is a system directory; refused`)
  }
  const sensitive: Array<{ label: string; path: string }> = []
  if (input.home !== undefined) sensitive.push({ label: "user home", path: input.home })
  if (input.hermesHome !== undefined) sensitive.push({ label: "hermes home", path: input.hermesHome })
  for (const profileHome of input.profileHomes ?? []) sensitive.push({ label: "profile home", path: profileHome })
  if (input.installRoot !== undefined) sensitive.push({ label: "install checkout", path: input.installRoot })
  const segments = source.split("/").filter((s) => s !== "")
  const namedWorktree = segments.includes("workspace") || segments.includes("workspaces")
  for (const entry of sensitive) {
    if (isAncestorOrEqual(source, entry.path) || isAncestorOrEqual(entry.path, source)) {
      if (namedWorktree && !isAncestorOrEqual(source, entry.path)) continue
      return refusal(
        "docker_mount_refused",
        `mount source '${input.source}' ${isAncestorOrEqual(source, entry.path) ? "contains" : "is inside"} the ${entry.label} '${entry.path}'; refused (only named workspace trees may bind)`,
        { sensitive: entry.label },
      )
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// X03 Egress firewall plumbing + X12 env-forwarding guards
// ---------------------------------------------------------------------------

export const HERMES_PROXY_CONTROL_ENV: readonly string[] = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "FTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
]

export function isHermesProxyControlEnv(name: string): boolean {
  const upper = name.toUpperCase()
  if ((HERMES_PROXY_CONTROL_ENV as readonly string[]).includes(upper)) return true
  if (upper.endsWith("_CA_BUNDLE")) return true
  if (/(^|_)(HTTP|HTTPS|FTP|ALL|NO)_PROXY$/.test(upper)) return true
  return false
}

export interface HermesEgressSurfaces {
  dockerForwardEnv?: readonly string[]
  dockerEnv?: Readonly<Record<string, unknown>>
  dockerExtraArgs?: readonly string[]
}

/**
 * The three config surfaces that could weaken egress are
 * collision-checked: a proxy-control name in any surface, or the
 * same name in two surfaces, refuses instead of merging.
 */
export function checkHermesEgressSurfaces(surfaces: HermesEgressSurfaces): { ok: boolean; collisions: string[]; blockedNames: string[] } {
  const seen = new Map<string, string>()
  const collisions: string[] = []
  const blockedNames: string[] = []
  const visit = (surface: string, names: readonly string[]): void => {
    for (const name of names) {
      const upper = name.toUpperCase()
      if (isHermesProxyControlEnv(upper) && !blockedNames.includes(upper)) blockedNames.push(upper)
      const prior = seen.get(upper)
      if (prior !== undefined && prior !== surface && !collisions.includes(upper)) collisions.push(upper)
      seen.set(upper, surface)
    }
  }
  visit("dockerForwardEnv", surfaces.dockerForwardEnv ?? [])
  visit("dockerEnv", Object.keys(surfaces.dockerEnv ?? {}))
  const extraNames: string[] = []
  for (const arg of surfaces.dockerExtraArgs ?? []) {
    const match = /([A-Za-z_][A-Za-z0-9_]*)=/.exec(arg)
    if (match !== null && match[1] !== undefined) extraNames.push(match[1])
  }
  visit("dockerExtraArgs", extraNames)
  return { ok: collisions.length === 0 && blockedNames.length === 0, collisions, blockedNames }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** X12: forward-env names validated by regex; invalid dropped with reasons; proxy-control names never forwarded. */
export function normalizeHermesForwardEnv(names: readonly string[]): { names: string[]; dropped: Array<{ name: string; reason: string }> } {
  const kept: string[] = []
  const dropped: Array<{ name: string; reason: string }> = []
  for (const name of names) {
    if (!ENV_NAME_RE.test(name)) {
      dropped.push({ name, reason: "invalid env name (must match [A-Za-z_][A-Za-z0-9_]*)" })
    } else if (isHermesProxyControlEnv(name)) {
      dropped.push({ name, reason: "proxy-control env name cannot be forwarded into a sandbox (egress floor)" })
    } else if (!kept.includes(name)) {
      kept.push(name)
    }
  }
  return { names: kept, dropped }
}

/** X12: env dicts coerced; non-scalar values dropped with reasons. */
export function coerceHermesEnvDict(dict: Readonly<Record<string, unknown>>): { env: Record<string, string>; dropped: Array<{ name: string; reason: string }> } {
  const env: Record<string, string> = {}
  const dropped: Array<{ name: string; reason: string }> = []
  for (const [name, value] of Object.entries(dict)) {
    if (typeof value === "string") env[name] = value
    else if (typeof value === "number" || typeof value === "boolean") env[name] = String(value)
    else dropped.push({ name, reason: "non-scalar env value dropped" })
  }
  return { env, dropped }
}

// ---------------------------------------------------------------------------
// X04 Sudo stdin guard
// ---------------------------------------------------------------------------

function commandTokens(command: string | readonly string[]): string[] {
  if (typeof command !== "string") return [...command]
  return command.split(/\s+/).filter((t) => t !== "")
}

/** Unwraps one layer of `sh -c <payload>` / `bash -c <payload>` / `env ...` wrappers. */
function unwrapCommand(tokens: readonly string[]): string[] {
  let rest = [...tokens]
  for (let depth = 0; depth < 2; depth += 1) {
    if (rest[0] === "sh" || rest[0] === "bash" || rest[0] === "/bin/sh" || rest[0] === "/bin/bash") {
      const cIndex = rest.indexOf("-c")
      if (cIndex >= 0 && rest[cIndex + 1] !== undefined) {
        rest = commandTokens(rest.slice(cIndex + 1).join(" "))
        continue
      }
    }
    if (rest[0] === "env") {
      let i = 1
      while (i < rest.length && (rest[i] === "-S" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[i] ?? ""))) i += 1
      if (i > 1 || rest[0] === "env") {
        const next = rest.slice(i)
        if (next.length > 0) {
          rest = next
          continue
        }
      }
    }
    break
  }
  return rest
}

/** True when the command invokes sudo in stdin-password mode (`sudo -S` family, `sudoedit`). */
export function hermesCommandUsesSudoStdin(command: string | readonly string[]): boolean {
  const tokens = unwrapCommand(commandTokens(command))
  const start = tokens[0] === "sudo" || tokens[0] === "/usr/bin/sudo" ? 1 : tokens[0] === "sudoedit" ? 1 : -1
  if (start < 0) return false
  if (tokens[0] === "sudoedit") return true
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ""
    if (token === "--") break
    if (!token.startsWith("-")) break
    if (token === "--stdin" || token.startsWith("--stdin=") || token === "--st") return true
    if (!token.startsWith("--") && token.includes("S")) return true
  }
  return false
}

/** Refusal text when sudo-stdin is used without a configured profile SUDO_PASSWORD; null when allowed. */
export function hermesSudoStdinRefusal(command: string | readonly string[], opts: { hasSudoPassword?: boolean } = {}): string | null {
  if (opts.hasSudoPassword === true) return null
  if (!hermesCommandUsesSudoStdin(command)) return null
  return "sudo stdin refused: `sudo -S`/--stdin without a configured SUDO_PASSWORD would pipe a guessed password; refused (configure the profile password ref or run without sudo -S)"
}

// ---------------------------------------------------------------------------
// X05 SSRF floor (fetch clients) + X06 browser URL policy (ordered floors)
// ---------------------------------------------------------------------------

export const HERMES_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "100.100.100.200",
  "fd00:ec2::254",
])

function ipv4Octets(host: string): number[] | undefined {
  const parts = host.split(".")
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    octets.push(value)
  }
  return octets
}

function ipv4InCidr(octets: readonly number[], cidr: string): boolean {
  const slash = cidr.indexOf("/")
  if (slash < 0) return false
  const base = ipv4Octets(cidr.slice(0, slash))
  const bitsRaw = Number(cidr.slice(slash + 1))
  if (base === undefined || !Number.isFinite(bitsRaw) || bitsRaw < 0 || bitsRaw > 32) return false
  const toInt = (o: readonly number[]): number => ((o[0] ?? 0) << 24) | ((o[1] ?? 0) << 16) | ((o[2] ?? 0) << 8) | (o[3] ?? 0)
  if (bitsRaw === 0) return true
  const mask = (0xffffffff << (32 - bitsRaw)) >>> 0
  return (toInt(octets) & mask) === (toInt(base) & mask)
}

export type HermesIpClass = "metadata" | "loopback" | "private" | "link_local" | "fake_ip" | "public" | "hostname"

export function classifyHermesHost(hostRaw: string): HermesIpClass {
  const host = hostRaw.toLowerCase().replace(/^\[/, "").replace(/\]$/, "")
  if (HERMES_METADATA_HOSTS.has(host)) return "metadata"
  if (host === "localhost" || host === "::1") return "loopback"
  const octets = ipv4Octets(host)
  if (octets !== undefined) {
    const [a, b] = octets as [number, number, number, number]
    if (a === 127) return "loopback"
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 0) return "private"
    if (a === 169 && b === 254) return "link_local"
    if (a === 100 && b >= 64 && b <= 127) return "fake_ip"
    return "public"
  }
  if (host.startsWith("fc") || host.startsWith("fd")) return "private"
  if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) return "link_local"
  return "hostname"
}

export interface HermesSsrfFloorOpts {
  allowPrivateUrls?: boolean
  /** Opt-in sentinel/fake-IP CIDR ranges (e.g. "100.64.0.0/10"); empty default blocks them. */
  fakeIpRanges?: readonly string[]
}

export type HermesSsrfVerdict =
  | { ok: true; host: string; ipClass: HermesIpClass }
  | { ok: false; code: string; error: string; floor: string; host: string }

/**
 * X05 SSRF floor for HTTP clients: metadata always blocked (no
 * release), private/loopback/link-local blocked unless
 * allowPrivateUrls, fake-IP sentinel ranges blocked unless opted in
 * per-range. Hostnames that are not IPs pass lexically (DNS
 * revalidation at connect time is the transport's job; this floor
 * owns the URL-level contract).
 */
export function evaluateHermesSsrfFloor(rawUrl: string, opts: HermesSsrfFloorOpts = {}): HermesSsrfVerdict {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, code: "ssrf_url_invalid", error: `ssrf floor: '${rawUrl}' is not a valid URL`, floor: "invalid_url", host: "" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, code: "ssrf_scheme_refused", error: `ssrf floor: scheme '${url.protocol}' refused; only http/https`, floor: "scheme", host: url.hostname }
  }
  const host = url.hostname.toLowerCase()
  const ipClass = classifyHermesHost(host)
  if (ipClass === "metadata") {
    return { ok: false, code: "ssrf_metadata_refused", error: `ssrf floor: '${host}' is a cloud metadata endpoint; refused unconditionally`, floor: "metadata", host }
  }
  if (opensFakeIpRange(host, opts.fakeIpRanges ?? [])) return { ok: true, host, ipClass }
  if (ipClass === "fake_ip" && opts.allowPrivateUrls !== true) {
    return { ok: false, code: "ssrf_fake_ip_refused", error: `ssrf floor: '${host}' is in a fake-IP sentinel range; refused unless the range is opted in via fakeIpRanges`, floor: "fake_ip", host }
  }
  if ((ipClass === "private" || ipClass === "loopback" || ipClass === "link_local") && opts.allowPrivateUrls !== true) {
    return { ok: false, code: "ssrf_private_refused", error: `ssrf floor: '${host}' is ${ipClass}; private targets refused unless allowPrivateUrls is set`, floor: "private", host }
  }
  return { ok: true, host, ipClass }
}

function opensFakeIpRange(host: string, ranges: readonly string[]): boolean {
  const octets = ipv4Octets(host)
  if (octets === undefined) return false
  return ranges.some((cidr) => ipv4InCidr(octets, cidr) && classifyHermesHost(host) === "fake_ip")
}

/** Redirects revalidate per hop through the same floor. */
export function hermesRedirectAllowed(targetUrl: string, opts: HermesSsrfFloorOpts = {}): HermesSsrfVerdict {
  return evaluateHermesSsrfFloor(targetUrl, opts)
}

export interface HermesBrowserUrlPolicyOpts {
  backendLocal?: boolean
  allowPrivateUrls?: boolean
  websiteAllow?: readonly string[]
  websiteDeny?: readonly string[]
}

/**
 * X06 ordered floors: (1) metadata refused unconditionally, (2)
 * private refused unless local backend or allowPrivateUrls,
 * (3) website allow/deny. Delegates floor 2/3 evaluation to the W9
 * supervisor helper so browser and fetch floors cannot drift.
 */
export function evaluateHermesBrowserUrlPolicy(rawUrl: string, opts: HermesBrowserUrlPolicyOpts = {}): HermesGuardResult {
  let host = ""
  try {
    host = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return refusal("browser_url_invalid", `browser url policy: '${rawUrl}' is not a valid URL`, { floor: 0 })
  }
  if (classifyHermesHost(host) === "metadata") {
    return refusal("browser_url_metadata_refused", `browser url policy: '${host}' is a cloud metadata endpoint; refused unconditionally (floor 1)`, { floor: 1, host })
  }
  const verdict = checkHermesBrowserUrl(rawUrl, {
    allowPrivateUrls: opts.allowPrivateUrls === true,
    allowLoopbackUrls: opts.backendLocal === true,
    websiteAllow: opts.websiteAllow,
    websiteDeny: opts.websiteDeny,
  })
  if (!verdict.ok) return refusal(verdict.code, verdict.error, { floor: 2, host })
  return { ok: true, host }
}

/** X06: pre-scan URL literals inside browser_exec JS through the same floors. */
export function scanHermesBrowserJsUrls(code: string, opts: HermesBrowserUrlPolicyOpts = {}): { urls: string[]; refusals: Array<{ url: string; error: string }> } {
  const urls = scanCodeUrls(code)
  const refusals: Array<{ url: string; error: string }> = []
  for (const url of urls) {
    const verdict = evaluateHermesBrowserUrlPolicy(url, opts)
    if (!verdict.ok) refusals.push({ url, error: verdict.error })
  }
  return { urls, refusals }
}

// ---------------------------------------------------------------------------
// X07 Archive/path traversal
// ---------------------------------------------------------------------------

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/

function lexicalParts(p: string): string[] {
  const out: string[] = []
  for (const segment of p.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      out.pop()
      continue
    }
    out.push(segment)
  }
  return out
}

/**
 * Normalizes an archive member name: refuses absolute POSIX/Windows
 * paths, empty names, any `..`, and control/NEL/LS/PS characters
 * (they forge log lines and protocol tags).
 */
export function normalizeHermesArchiveEntry(name: string): { ok: true; parts: string[]; path: string } | { ok: false; code: string; error: string } {
  if (name === "") return { ok: false, code: "archive_entry_empty", error: "archive entry name is empty; refused" }
  if (CONTROL_CHARS_RE.test(name)) {
    return { ok: false, code: "archive_entry_control_chars", error: `archive entry '${JSON.stringify(name)}' contains control characters; refused` }
  }
  const unified = name.replace(/\\/g, "/")
  if (unified.startsWith("/") || /^[A-Za-z]:\//.test(unified) || unified.startsWith("//")) {
    return { ok: false, code: "archive_entry_absolute", error: `archive entry '${name}' is absolute; refused` }
  }
  const rawParts = unified.split("/").filter((s) => s !== "" && s !== ".")
  if (rawParts.includes("..")) {
    return { ok: false, code: "archive_entry_traversal", error: `archive entry '${name}' contains '..' traversal; refused` }
  }
  if (rawParts.length === 0) return { ok: false, code: "archive_entry_empty", error: `archive entry '${name}' has no path segments; refused` }
  return { ok: true, parts: rawParts, path: rawParts.join("/") }
}

/** Lexical containment: resolves `.`/`..` segments without touching the fs. */
export function isHermesPathWithinDir(root: string, target: string): boolean {
  const rootParts = lexicalParts(root)
  const targetParts = lexicalParts(target)
  if (targetParts.length < rootParts.length) return false
  return rootParts.every((part, i) => targetParts[i] === part)
}

/** Resolved containment: realpath (symlinks included) when the paths exist, lexical otherwise. */
export function resolveHermesPathWithinDir(root: string, target: string, realpath: (p: string) => string = (p) => realpathSync(p)): boolean {
  let resolvedRoot = root
  let resolvedTarget = target
  try {
    resolvedRoot = realpath(root)
  } catch {
    // Root may not exist yet: lexical check below still applies.
  }
  try {
    resolvedTarget = realpath(target)
  } catch {
    // Target may not exist yet: lexical check below still applies.
  }
  return isHermesPathWithinDir(resolvedRoot, resolvedTarget)
}

// ---------------------------------------------------------------------------
// X08 Webhook HMAC (single source: hermes-webhooks.ts)
// ---------------------------------------------------------------------------

export type HermesWebhookHmacInput = Parameters<typeof verifyWebhookSignature>[0]

/** Verifies a webhook HMAC through the canonical W8 verifier (auth-before-body is the caller's pipeline). */
export function verifyHermesWebhookHmac(input: HermesWebhookHmacInput): WebhookSignatureVerdict {
  return verifyWebhookSignature(input)
}

// ---------------------------------------------------------------------------
// X09 Retired venv-scan compat shim fails closed
// ---------------------------------------------------------------------------

export function hermesVenvBlockerScan(): { retired: true; blocked: false; pausableGateway: false; processes: never[] } {
  return { retired: true, blocked: false, pausableGateway: false, processes: [] }
}

/** The retired shim's terminate-safe mode can never report a kill. */
export function hermesVenvTerminateSafe(): { ok: false; exitCode: 1; error: string } {
  return { ok: false, exitCode: 1, error: "no processes were stopped" }
}

// ---------------------------------------------------------------------------
// X10 Plugin install scan + X11 plugin isolation refusals
// ---------------------------------------------------------------------------

export interface HermesPluginScanFinding {
  severity: "caution" | "dangerous"
  rule: string
  path: string
  detail: string
}

export interface HermesPluginScanInput {
  manifest?: Record<string, unknown>
  files?: readonly { path: string; content?: string }[]
}

const HOSTILE_MANIFEST_KEYS = new Set([
  "postinstall",
  "preinstall",
  "install_script",
  "installscript",
  "exec",
  "command",
  "shell",
  "run_script",
  "setup_command",
  "bootstrap_command",
])

const PLUGIN_CONTENT_PATTERNS: Array<{ rule: string; severity: "caution" | "dangerous"; re: RegExp; detail: string }> = [
  { rule: "eval_call", severity: "dangerous", re: /\beval\s*\(/, detail: "eval() call in plugin file" },
  { rule: "function_constructor", severity: "dangerous", re: /new\s+Function\s*\(/, detail: "Function constructor in plugin file" },
  { rule: "shell_true_exec", severity: "dangerous", re: /shell\s*:\s*true/, detail: "shell:true spawn in plugin file (argv-only discipline)" },
  { rule: "curl_pipe_shell", severity: "dangerous", re: /curl[^|\n]*\|\s*(sh|bash)/, detail: "curl piped to a shell in plugin file" },
  { rule: "env_secret_read", severity: "caution", re: /process\.env\[[^\]]*(KEY|TOKEN|SECRET|PASSWORD)/, detail: "plugin file reads secret-shaped env vars" },
]

function scanPathSkipped(path: string): boolean {
  return path.includes("/.git/") || path.includes("/node_modules/") || path.includes("/.venv/") || path.startsWith(".git/")
}

/**
 * Install scan over a plugin manifest + file contents. Verdicts:
 * safe / caution / dangerous. A dangerous verdict is NOT overridable
 * by force; the only upstream bypass is a catalog maintainer review
 * at the exact pin, which this port represents as a non-overridable
 * finding (no local force path exists).
 */
export function scanHermesPluginInstall(input: HermesPluginScanInput, _opts: { force?: boolean } = {}): {
  verdict: "safe" | "caution" | "dangerous"
  findings: HermesPluginScanFinding[]
  forceCanOverride: boolean
} {
  void _opts
  const findings: HermesPluginScanFinding[] = []
  const manifest = input.manifest ?? {}
  for (const [key, value] of Object.entries(manifest)) {
    const lower = key.toLowerCase()
    if (HOSTILE_MANIFEST_KEYS.has(lower) && typeof value === "string" && value.trim() !== "") {
      findings.push({ severity: "dangerous", rule: "hostile_manifest_field", path: `manifest.${key}`, detail: `manifest field '${key}' carries an install/exec command; refused` })
    }
  }
  const text = JSON.stringify(manifest)
  if (/:\/\/[^/\s"@]+:[^/\s"@]+@/.test(text)) {
    findings.push({ severity: "dangerous", rule: "credentialed_url", path: "manifest", detail: "manifest embeds credentials in a URL; refused" })
  }
  for (const file of input.files ?? []) {
    if (scanPathSkipped(file.path)) continue
    const content = file.content ?? ""
    if (content.length > 1_048_576) {
      findings.push({ severity: "caution", rule: "oversized_file", path: file.path, detail: `file exceeds the 1MiB structural scan limit (${content.length} bytes)` })
    }
    for (const pattern of PLUGIN_CONTENT_PATTERNS) {
      if (pattern.re.test(content)) {
        findings.push({ severity: pattern.severity, rule: pattern.rule, path: file.path, detail: pattern.detail })
      }
    }
  }
  const verdict: "safe" | "caution" | "dangerous" = findings.some((f) => f.severity === "dangerous")
    ? "dangerous"
    : findings.length > 0
      ? "caution"
      : "safe"
  return { verdict, findings, forceCanOverride: verdict !== "dangerous" }
}

/** X11: plugin isolation refusals, checked before any import/load. */
export function checkHermesPluginIsolation(input: { kind: string; isolation?: string; viaHostProxy?: boolean }): string | null {
  if (input.kind === "secret-store" && input.viaHostProxy === true) {
    return "plugin isolation refused: secret-store providers run in-process only and are policy-checked before import; a host proxy cannot carry caller scope"
  }
  if (input.kind === "terminal" && input.isolation === "host") {
    return "plugin isolation refused: host-isolated terminal plugin backends are refused because execute() would run outside interrupt/scope state; declare isolation: sandbox"
  }
  return null
}

// ---------------------------------------------------------------------------
// X13 Isolation statement (doctrine, honest scope)
// ---------------------------------------------------------------------------

export const HERMES_ISOLATION_STATEMENT =
  "Terminal-backend sandboxing confines shell/file tools only; code-execution subprocesses, MCP subprocesses, plugin loading, hooks, and skill imports run in the agent process and are not confined. Whole-process wrapping (the host's own container/process boundary) is the supported posture for untrusted input surfaces."

export function hermesIsolationScope(): { statement: string; confined: string[]; notConfined: string[] } {
  return {
    statement: HERMES_ISOLATION_STATEMENT,
    confined: ["shell/file terminal tools via the selected sandbox backend"],
    notConfined: ["code-execution subprocesses", "MCP subprocesses", "plugin loading", "hooks", "skill imports"],
  }
}

// ---------------------------------------------------------------------------
// RPC method-not-found floor (shared with hermes-tui-gateway)
// ---------------------------------------------------------------------------

export function hermesRpcMethodKnown(method: string): boolean {
  return isHermesTuiRpcMethod(method)
}

export function hermesRpcMethodNotFound(method: string): { code: "method_not_found"; message: string } {
  return { code: "method_not_found", message: `unknown method: ${method}` }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesSandboxGuardsService {
  dockerHardeningArgv: typeof hermesDockerHardeningArgv
  validateDockerArgv: typeof validateHermesDockerArgv
  evaluateMount: typeof evaluateHermesMount
  checkEgressSurfaces: typeof checkHermesEgressSurfaces
  sudoStdinRefusal: typeof hermesSudoStdinRefusal
  ssrfFloor: typeof evaluateHermesSsrfFloor
  browserUrlPolicy: typeof evaluateHermesBrowserUrlPolicy
  normalizeArchiveEntry: typeof normalizeHermesArchiveEntry
  scanPluginInstall: typeof scanHermesPluginInstall
  checkPluginIsolation: typeof checkHermesPluginIsolation
  isolationScope: typeof hermesIsolationScope
}

export function createHermesSandboxGuardsFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-sandbox-guards",
    apiVersion: 1,
    provides: ["hermes-sandbox-guards"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesSandboxGuardsService = {
        dockerHardeningArgv: hermesDockerHardeningArgv,
        validateDockerArgv: validateHermesDockerArgv,
        evaluateMount: evaluateHermesMount,
        checkEgressSurfaces: checkHermesEgressSurfaces,
        sudoStdinRefusal: hermesSudoStdinRefusal,
        ssrfFloor: evaluateHermesSsrfFloor,
        browserUrlPolicy: evaluateHermesBrowserUrlPolicy,
        normalizeArchiveEntry: normalizeHermesArchiveEntry,
        scanPluginInstall: scanHermesPluginInstall,
        checkPluginIsolation: checkHermesPluginIsolation,
        isolationScope: hermesIsolationScope,
      }
      ctx.services.set("hermes-sandbox-guards", service)
      ctx.log("hermes-sandbox-guards ready", {})
      return {}
    },
  })
}
