import { getCACertificates } from "node:tls"
import { dirname } from "node:path"
import {
  applyEngineTrustRestore,
  buildTrustLaunchEnvironment,
  classifyTrustArrival,
  recordAdoptedEngineTrust,
  type EngineTrustMarker,
  type EngineTrustRestore,
} from "@code-yeongyu/senpi/engine-trust"
import { parseExtraCaCertificates } from "./compiled-ca-trust"
import { trustLaunchKind } from "./compile-args"
import { reexecProvisionedRuntime } from "./provisioned-handoff"
import { appendTrustDiagnostic, type TrustDiagnosticEntry, type TrustDiagnosticInput } from "./trust-diagnostics"
import {
  acquireEngineTrust,
  trustAcquisitionBudgetMs,
  type DefaultFileDrop,
  type TrustAcquisition,
  type TrustAcquisitionOptions,
} from "./trust-acquisition"
import {
  certificateSet,
  createTrustDefaults,
  leaseTrustGeneration,
  prepareTrustDirectory,
  recoverUserExtras,
  retainTrustGeneration,
  temporaryTrustDirectory,
  trustDirectory,
  TrustStorageError,
  type UnsafeTrustAncestor,
  verifyTrustDefaults,
  verifyTrustGeneration,
  writeTrustGeneration,
} from "./trust-generation"

type Check = "file" | "loaded-set" | "provenance" | "extras"
type Refusal =
  | "trust-load-mismatch"
  | "trust-exec-loop"
  | "trust-user-extras-unrecoverable"
  | "trust-path-unrepresentable"
  | "trust-userns-unattested"
  | "trust-kind-local-only"
  | "trust-tmpdir-unsafe"
export type TrustStageResult =
  | { readonly action: "static" | "adopt" | "import-exec" | "ensure" | "usage" }
  | { readonly action: "refuse"; readonly code: Refusal; readonly check: Check | null }

export interface TrustStageOptions {
  readonly args: readonly string[]
  /** The launch kind of `args`; the launcher's classifier by default. */
  readonly kind?: ReturnType<typeof trustLaunchKind>
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly directory?: string
  readonly executable?: string
  readonly argv?: string[]
  readonly helper?: TrustAcquisitionOptions["helper"]
  /** Fault seams are options only; no shipped flag or environment variable selects one. */
  readonly acquire?: (options: TrustAcquisitionOptions) => Promise<TrustAcquisition>
  readonly loadedExtra?: () => readonly string[]
  readonly exec?: (file: string, argv: string[], env: NodeJS.ProcessEnv) => Promise<void>
  readonly stdout?: (line: string) => void
  readonly stderr?: (line: string) => void
}

const ENSURE_USAGE = "omo: usage: omo trust ensure --json [--wait] [--lease-pid <pid>]\n"

/** Design 5.2, exactly; any other `trust` argv is a usage error, never a prompt and never an import. */
function parseTrustEnsure(args: readonly string[]): { readonly leasePid: number | null } | undefined {
  if (args[1] !== "ensure") return undefined
  let json = false
  let wait = false
  let leasePid: number | null = null
  for (let index = 2; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--json" && !json) json = true
    else if (arg === "--wait" && !wait) wait = true
    else if (
      arg === "--lease-pid" &&
      leasePid === null &&
      /^[1-9][0-9]{0,9}$/.test(args[index + 1] ?? "") &&
      Number(args[index + 1]) <= 2 ** 31 - 1
    )
      leasePid = Number(args[++index])
    else return undefined
  }
  return json ? { leasePid } : undefined
}

function value(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  const entries = Object.entries(env).filter(
    ([key, val]) => val !== undefined && (platform === "win32" ? key.toUpperCase() === name : key === name),
  )
  return entries.length === 1 ? entries[0]?.[1] : undefined
}
function present(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): boolean {
  return Object.keys(env).some(
    (key) => env[key] !== undefined && (platform === "win32" ? key.toUpperCase() === name : key === name),
  )
}
const systemOption = (text: string | undefined) => /(?:^|[\s"'])--use-system-ca(?:$|[\s"'])/.test(text ?? "")
function optedIn(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return (
    ["NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR"].some((name) => present(env, name, platform)) ||
    systemOption(value(env, "BUN_OPTIONS", platform))
  )
}
function server(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return present(env, "T3CODE_OMO_AGENT_DIR", platform) || present(env, "OMO_EXTRA_CA_CERTIFICATES", platform)
}
function restoreArrival(
  env: NodeJS.ProcessEnv,
  owner: EngineTrustMarker["owner"],
  platform: NodeJS.Platform,
): EngineTrustRestore {
  const restore: EngineTrustRestore = {}
  for (const name of ["NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const) {
    restore[name] = value(env, name, platform) ?? null
  }
  if (owner === "server") restore.BUN_OPTIONS = value(env, "BUN_OPTIONS", platform) ?? null
  return restore
}
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify(certificateSet(a)) === JSON.stringify(certificateSet(b))
}

async function adoptionCheck(
  marker: EngineTrustMarker,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extras: readonly string[],
  loaded: () => readonly string[],
): Promise<Check | null> {
  let parsed: Awaited<ReturnType<typeof verifyTrustGeneration>>
  try {
    parsed = await verifyTrustGeneration(marker)
  } catch {
    return "file"
  }
  if (marker.owner !== "server" && server(env, platform)) return "provenance"
  if (marker.defaults === null) {
    if (marker.owner !== "standalone" || !optedIn(env, platform)) return "provenance"
  } else {
    if (
      value(env, "SSL_CERT_FILE", platform) !== marker.defaults.file ||
      value(env, "SSL_CERT_DIR", platform) !== marker.defaults.dir ||
      present(env, "NODE_USE_SYSTEM_CA", platform) ||
      systemOption(value(env, "BUN_OPTIONS", platform))
    )
      return "provenance"
    try {
      await verifyTrustDefaults(marker.defaults, platform)
    } catch {
      return "provenance"
    }
  }
  if (marker.owner === "server" && present(env, "BUN_OPTIONS", platform)) return "provenance"
  const selected = new Set(certificateSet(parsed.certificates))
  if (certificateSet(extras).some((identity) => !selected.has(identity))) return "extras"
  if (parsed.malformed || !sameSet(parsed.certificates, loaded())) return "loaded-set"
  return null
}

const writableByOthers = ({ problem }: UnsafeTrustAncestor): boolean =>
  problem === "group-writable" || problem === "world-writable"

/** Design 5.2: hop is independent of marker classification, and only adoption bypasses it. */
export async function runTrustStage(options: TrustStageOptions): Promise<TrustStageResult> {
  const kind = options.kind ?? trustLaunchKind(options.args)
  if (kind === "static") return { action: "static" }
  const ensure = options.args[0] === "trust" ? parseTrustEnsure(options.args) : null
  if (ensure === undefined) {
    ;(options.stderr ?? ((line) => process.stderr.write(line)))(ENSURE_USAGE)
    return { action: "usage" }
  }
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arrival = classifyTrustArrival(env, platform)
  const addressed = arrival.marker.kind === "addressed" ? arrival.marker.marker : undefined
  const loaded = options.loadedExtra ?? (() => getCACertificates("extra"))
  const rawExtras = value(env, "OMO_EXTRA_CA_CERTIFICATES", platform)
  const extras = rawExtras ? parseExtraCaCertificates(rawExtras) : []
  // 5.2: the decision table does not apply to ensure, so its marker is never classified as foreign.
  const codes: TrustDiagnosticEntry[] =
    ensure === null && arrival.marker.kind === "foreign" ? [{ code: "trust-marker-foreign" }] : []
  let directory = options.directory ?? trustDirectory(env, platform)
  const record = async (input: TrustDiagnosticInput) => {
    // Diagnostics cannot widen trust or turn a safe refusal into dispatch.
    const unique = [...new Map(input.codes.map((entry) => [JSON.stringify(entry), entry])).values()]
    try {
      await appendTrustDiagnostic(directory, { ...input, codes: unique })
    } catch {}
  }
  let unsafe: UnsafeTrustAncestor | undefined
  const refuse = async (code: Refusal, check: Check | null = null): Promise<TrustStageResult> => {
    await record({ kind, action: "refuse", generation: addressed?.sha256 ?? null, codes: [...codes, { code }], check })
    if (code === "trust-tmpdir-unsafe" && unsafe !== undefined) {
      const remedy = writableByOthers(unsafe)
        ? `run chmod go-w ${unsafe.path}, or set TMPDIR to a private directory, and start omo again`
        : "set TMPDIR to a private directory you own and start omo again"
      ;(options.stderr ?? ((line) => process.stderr.write(line)))(
        `omo: ${code}: ${unsafe.path} is ${unsafe.problem}; ${remedy}\n`,
      )
      return { action: "refuse", code, check }
    }
    const action =
      code === "trust-user-extras-unrecoverable"
        ? "point NODE_EXTRA_CA_CERTS at your own CA file, or unset it, and start omo again"
        : code === "trust-path-unrepresentable"
          ? "set TMPDIR to a writable private path without the directory-list separator and start omo again"
          : code === "trust-userns-unattested"
            ? "omo cannot see who owns the directories above its trust directory inside this user namespace (bwrap, flatpak or a rootless container); start omo outside that sandbox, or through omo's own memory sandbox"
            : code === "trust-kind-local-only"
              ? "a local-only omo remote command never reaches the engine trust stage; run it again with OMO_REMOTE_STAGED=1 and report this"
              : "if SENPI_ENGINE_TRUST or SENPI_ENGINE_TRUST_HOP is saved in an environment you reuse, remove both and start omo again"
    ;(options.stderr ?? ((line) => process.stderr.write(line)))(
      `omo: ${code}${check ? ` (${check})` : ""}; ${action}\n`,
    )
    return { action: "refuse", code, check }
  }
  // Design v7 section 2 (M6): a local-only argv is dispatched before this stage, so reaching it is a dispatch mistake;
  // refuse instead of importing and exec'ing.
  if (kind === "local-only") return refuse("trust-kind-local-only")
  // Create only the diagnostic sink before refusing; a hop never acquires or executes.
  const prepare = async (): Promise<Refusal | null> => {
    try {
      const prepared = await prepareTrustDirectory(directory, platform)
      directory = prepared.directory
      codes.push(...prepared.codes)
      if (prepared.unsafe !== undefined) {
        // The path goes to stderr only: diagnostics.jsonl never holds one.
        const { path, problem } = prepared.unsafe
        const remedy = writableByOthers(prepared.unsafe)
          ? `run chmod go-w ${path}`
          : "it must be a real directory owned by you or root"
        ;(options.stderr ?? ((line) => process.stderr.write(line)))(
          `omo: trust-dir-unsafe: ${path} is ${problem}, so omo keeps its trust files in a temporary directory on every start; ${remedy}\n`,
        )
      }
      return null
    } catch (error) {
      if (error instanceof TrustStorageError) {
        unsafe = error.unsafe
        return error.code
      }
      throw error
    }
  }
  /**
   * 5.3 order: U, the bounded import, the closure, the immutable generation, its lease, then the
   * retention sweep. The lease precedes the sweep so no sweep sees the new generation unpinned.
   */
  let defaultFileDrop: DefaultFileDrop | undefined
  const generate = async (closure: boolean, leasePid: number | null) => {
    const incoming = value(env, "NODE_EXTRA_CA_CERTS", platform)
    // Multiple Windows spellings are ambiguous, not an absent extra path.
    if (incoming === undefined && present(env, "NODE_EXTRA_CA_CERTS", platform))
      return "trust-user-extras-unrecoverable"
    let user: Awaited<ReturnType<typeof recoverUserExtras>>
    try {
      user = await recoverUserExtras(incoming, loaded, addressed !== undefined)
    } catch (error) {
      if (error instanceof TrustStorageError) return error.code
      throw error
    }
    if (user.recognized) codes.push({ code: "trust-generation-recognized" })
    const imported = await (options.acquire ?? acquireEngineTrust)({
      deadlineMs: trustAcquisitionBudgetMs(kind, platform),
      environment: env,
      platform,
      helper: options.helper,
    })
    codes.push(...imported.codes)
    defaultFileDrop = imported.defaultFileDrop
    if (imported.fallbackReason !== null) codes.push({ code: imported.fallbackReason })
    let defaults: EngineTrustMarker["defaults"] = null
    if (closure) {
      try {
        defaults = await createTrustDefaults(directory)
      } catch {
        try {
          directory = await temporaryTrustDirectory(platform)
          codes.push({ code: "trust-dir-unsafe" })
          defaults = await createTrustDefaults(directory)
        } catch (fallback) {
          // A temporary directory refused for an unsafe ancestor keeps its own typed refusal and its named
          // directory; folding it into trust-path-unrepresentable would print the TMPDIR-separator remedy instead.
          if (fallback instanceof TrustStorageError) {
            unsafe = fallback.unsafe
            return fallback.code
          }
          return "trust-path-unrepresentable" as const
        }
      }
    } else {
      codes.push({ code: "trust-standalone-opt-in" })
    }
    const { codes: written, ...file } = await writeTrustGeneration(
      directory,
      imported.fallbackReason === null ? imported.certificates : [],
      extras,
      user.certificates,
    )
    codes.push(...written)
    const generation = {
      ...file,
      automatic: imported.fallbackReason === null ? ("os" as const) : ("fallback" as const),
      fallbackReason: imported.fallbackReason,
      defaults,
    }
    if (leasePid !== null) codes.push(...(await leaseTrustGeneration(generation, leasePid)))
    await retainTrustGeneration(generation)
    return generation
  }

  if (ensure !== null) {
    // 5.2: never loads the engine, opens TLS or execs, and a hop plays no part. Its output feeds
    // server launches only, so it always carries the closure (5.4, 5.8).
    const prepared = await prepare()
    if (prepared !== null) return refuse(prepared)
    const generation = await generate(true, ensure.leasePid)
    if (typeof generation === "string") return refuse(generation)
    const diagnostics = [...new Map(codes.map((entry) => [JSON.stringify(entry), entry])).values()]
    await record({ kind, action: "ensure", generation: generation.sha256, codes: diagnostics })
    const { file, sha256, automatic, fallbackReason, user, defaults } = generation
    ;(options.stdout ?? ((line) => process.stdout.write(line)))(
      `${JSON.stringify({ v: 1, file, sha256, automatic, fallbackReason, user, defaults, diagnostics, defaultFileDrop })}\n`,
    )
    return { action: "ensure" }
  }

  const check = addressed === undefined ? null : await adoptionCheck(addressed, env, platform, extras, loaded)
  if (addressed !== undefined && check === null) {
    directory = dirname(addressed.file)
    codes.push(...(await leaseTrustGeneration(addressed)))
    recordAdoptedEngineTrust(addressed)
    applyEngineTrustRestore(env, addressed.restore, platform)
    if (codes.length) await record({ kind, action: "adopt", generation: addressed.sha256, codes })
    return { action: "adopt" }
  }
  const prepared = await prepare()
  if (prepared !== null) return refuse(prepared)
  if (arrival.hop) return refuse(addressed === undefined ? "trust-exec-loop" : "trust-load-mismatch", check)

  const owner = addressed?.owner ?? (server(env, platform) ? "server" : "standalone")
  const restore = addressed?.restore ?? restoreArrival(env, owner, platform)
  // Failed addressed adoption must use the writer's original opt-in, not its closure variables.
  const originals =
    addressed === undefined
      ? env
      : { ...env, ...Object.fromEntries(Object.entries(restore).map(([k, v]) => [k, v ?? undefined])) }
  const generation = await generate(owner === "server" || !optedIn(originals, platform), process.pid)
  if (typeof generation === "string") return refuse(generation)
  const marker: EngineTrustMarker = { v: 1, ...generation, owner, restore }
  await record({ kind, action: "import-exec", generation: marker.sha256, codes })
  const next = buildTrustLaunchEnvironment(env, { marker, hop: true, platform })
  const exec =
    options.exec ?? ((file, argv, environment) => reexecProvisionedRuntime(file, { argv, env: environment, platform }))
  await exec(options.executable ?? process.execPath, options.argv ?? process.argv.slice(2), next)
  return { action: "import-exec" }
}
