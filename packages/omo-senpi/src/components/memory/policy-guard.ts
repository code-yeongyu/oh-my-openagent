import { lstatSync, readdirSync, realpathSync } from "@oh-my-opencode/memory-core/fs"
import { isDarwinAutomountTriggerPath } from "@oh-my-opencode/utils/path-containment"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

import type { SenpiExtensionAPI } from "../../extension/types"
import type { MemoryIdentityContext } from "./context"
import { isWithin as isWithinPath } from "./guard-foreign-roots"
import { isGrantedProjectMemoryRead } from "./project-memory-grants"
import { TRANSIENT_DIRNAME, isDurableIdentityRoot } from "./transient-identity"

const NODE_PATH = { isAbsolute, relative, resolve }

// Structural mirror of the Senpi filesystem policy API (senpi branch feat/extension-fs-policy:
// pi.registerFilesystemPolicy(policy), deny-wins composition across policies, deniedRoots
// metadata surfaced by the runner). The capability is detected at runtime and these types stay
// local so omo-senpi keeps compiling against Senpi releases that predate the API.
export type FilesystemOperation = "read" | "enumerate" | "write"

export interface FilesystemPolicyRequest {
  operation: FilesystemOperation
  canonicalPath: string
  toolName: string
}

export type FilesystemPolicyDecision = { allow: true } | { allow: false; reason: string }

export interface FilesystemPolicy {
  check(request: Readonly<FilesystemPolicyRequest>): FilesystemPolicyDecision | Promise<FilesystemPolicyDecision>
  /** Walk pruning (senpi#7576): an entry it excludes is left out of find, ls and grep results at the source. */
  excludesEntry?: (canonicalPath: string, toolName: string) => boolean
  /** Whether anything below a walk root could be excluded; false keeps that walk on the host's fast path. */
  prunesBelow?: (canonicalRoot: string, toolName: string) => boolean
  deniedRoots?: readonly string[]
}

/** omo's own policy answers at once. */
export interface SynchronousFilesystemPolicy extends FilesystemPolicy {
  check(request: Readonly<FilesystemPolicyRequest>): FilesystemPolicyDecision
}

interface FilesystemPolicyRegistration {
  /** Older hosts answer nothing; a host that prunes walks answers `{ applied: true, entryPruning: true }`. */
  registerFilesystemPolicy(policy: FilesystemPolicy): unknown
}

export function hasFilesystemPolicySupport(
  api: SenpiExtensionAPI,
): api is SenpiExtensionAPI & FilesystemPolicyRegistration {
  const candidate: { on: SenpiExtensionAPI["on"]; registerFilesystemPolicy?: unknown } = api
  return typeof candidate.registerFilesystemPolicy === "function"
}

export type MemoryPolicyRegistration =
  { readonly status: "registered"; readonly entryPruning: boolean } | { readonly status: "unsupported" }

/**
 * Registers the hard cross-identity filesystem policy when the host exposes the Senpi
 * filesystem policy API.
 *
 * Registration happens once, when the extension loads: Senpi composes the policies its file tools
 * enforce when the runtime is built, before session_start, and a policy registered later is never
 * consulted (#15251). The policy reads the bound identity of this extension instance's own session on
 * every call (each senpi session runtime loads its own instance, so a policy never sees another session's
 * binding). With no bound identity (before the session binds, after it shut down, or a resume-conflict
 * session, which never binds) it fails closed on memory only: both memory areas under `memoryRoot` are
 * denied, since there is no own root to carve out, and everything outside them stays allowed. Hosts without
 * the capability keep the P28 soft guard (guard.ts tool_call hook) as the sole enforcement layer.
 */
export function registerMemoryFilesystemPolicy(
  pi: SenpiExtensionAPI,
  boundContext: () => MemoryIdentityContext | undefined,
  memoryRoot: string,
): MemoryPolicyRegistration {
  if (!hasFilesystemPolicySupport(pi)) return { status: "unsupported" }
  const answer = pi.registerFilesystemPolicy(buildMemoryFilesystemPolicy(boundContext, memoryRoot))
  return { status: "registered", entryPruning: hostPrunesWalks(answer) }
}

function hostPrunesWalks(answer: unknown): boolean {
  return typeof answer === "object" && answer !== null && Reflect.get(answer, "entryPruning") === true
}

/**
 * The verdict is structural - "inside a memory area but outside your own root" - so it never
 * depends on which sibling directories happen to exist. Both areas are denied because a transient
 * run's own root lives under `transient-runs/` (transient-identity.ts) while durable memory stays
 * under `agents/`; for a durable run the two lexical roots collapse into one.
 *
 * `deniedRoots` is metadata only (Senpi: reserved for inherited process sandboxes) and lists the
 * durable sibling identities - the ones that own a `repo/` - so it cannot grow with the number of
 * one-shot runs the machine has executed (#7765).
 *
 * That list is the ONLY part of the policy that reads the filesystem, and `check` never consults
 * it, so it is resolved when a host first asks for it rather than while the session is binding
 * (#8412: one readdir plus one stat per sibling identity, 157 stats on a real agents root, all on
 * the session-start critical path for a value the pinned engine never reads). The first read is
 * memoised, so a host that asks repeatedly - per spawned sandbox, say - still pays one enumeration
 * per bound session, exactly as binding used to.
 */
export function buildMemoryFilesystemPolicy(
  boundContext: () => MemoryIdentityContext | undefined,
  memoryRoot: string,
): SynchronousFilesystemPolicy {
  const unboundAreas = stableRoots([join(memoryRoot, "agents"), join(memoryRoot, TRANSIENT_DIRNAME)])
  // Per bound identity, computed on its first call: a rebind to another identity gets its own roots.
  const layouts = new WeakMap<MemoryIdentityContext, IdentityLayout>()
  const layoutOf = (context: MemoryIdentityContext): IdentityLayout => {
    const known = layouts.get(context)
    if (known !== undefined) return known
    const layout = identityLayout(context)
    layouts.set(context, layout)
    return layout
  }

  return {
    get deniedRoots(): readonly string[] {
      const context = boundContext()
      return context === undefined ? unboundAreas : layoutOf(context).deniedRoots()
    },
    check(request: Readonly<FilesystemPolicyRequest>): FilesystemPolicyDecision {
      const context = boundContext()
      const target = resolve(request.canonicalPath)
      if (context === undefined) {
        return unboundAreas.some((area) => isWithin(area, target))
          ? {
              allow: false,
              reason: `cross-identity memory access denied: ${request.operation} ${request.canonicalPath}`,
            }
          : { allow: true }
      }
      const { ownRoots, deniedAreas } = layoutOf(context)
      if (request.operation === "read" && isGrantedProjectMemoryRead(context, target)) return { allow: true }
      if (ownRoots.some((root) => isWithin(root, target))) return { allow: true }
      if (deniedAreas.some((root) => isWithin(root, target))) {
        return {
          allow: false,
          reason: `cross-identity memory access denied: ${request.operation} ${request.canonicalPath}`,
        }
      }
      return { allow: true }
    },
    // Structural, like check: an identity created while a walk runs is pruned as soon as the walk meets it (#12466).
    excludesEntry(canonicalPath: string): boolean {
      const context = boundContext()
      if (context === undefined) return false
      const { ownRoots, deniedAreas } = layoutOf(context)
      const target = resolve(canonicalPath)
      if (ownRoots.some((root) => isWithin(root, target) || isWithin(target, root))) return false
      return deniedAreas.some((area) => isWithin(area, target))
    },
    prunesBelow(canonicalRoot: string): boolean {
      const context = boundContext()
      if (context === undefined) return false
      const { ownRoots, deniedAreas } = layoutOf(context)
      const root = resolve(canonicalRoot)
      if (ownRoots.some((own) => isWithin(own, root))) return false
      return deniedAreas.some((area) => isWithin(root, area) || isWithin(area, root))
    },
  }
}

type IdentityLayout = {
  readonly ownRoots: readonly string[]
  readonly deniedAreas: readonly string[]
  readonly deniedRoots: () => readonly string[]
}

function identityLayout(context: MemoryIdentityContext): IdentityLayout {
  const ownRoot = resolve(context.identityPaths.root)
  const durableAgentsRoot = dirname(resolve(context.durableRoot))
  let resolvedDeniedRoots: readonly string[] | undefined
  return {
    ownRoots: stableRoots([ownRoot]),
    deniedAreas: stableRoots([
      dirname(ownRoot),
      durableAgentsRoot,
      join(dirname(durableAgentsRoot), TRANSIENT_DIRNAME),
    ]),
    deniedRoots: () => {
      resolvedDeniedRoots ??= durableForeignIdentityRoots(durableAgentsRoot, context.identity)
      return resolvedDeniedRoots
    },
  }
}

function durableForeignIdentityRoots(agentsRoot: string, ownIdentity: string): string[] {
  try {
    const entries = readdirSync(agentsRoot, { withFileTypes: true })
    return stableRoots(
      entries
        .filter((entry) => entry.name !== ownIdentity)
        .map((entry) => join(agentsRoot, entry.name))
        .filter((root) => isDurableIdentityRoot(root)),
    )
  } catch (error) {
    if (isMissingPathError(error)) return []
    throw error
  }
}

// Root computation mirrors the P28 soft guard (guard.ts keeps its copy private): lexical roots
// plus canonicalization from the nearest existing ancestor so symlinked memory roots and not
// yet created identity dirs still line up with the host-canonicalized request paths.
function stableRoots(paths: readonly string[]): string[] {
  return uniquePaths(paths.flatMap((path) => [path, canonicalizeFromNearestExisting(path)]))
}

function canonicalizeFromNearestExisting(target: string): string | undefined {
  // A macOS automount trigger stays lexical: lstat/realpath under it can park the host loop (#11545).
  if (isDarwinAutomountTriggerPath(target)) return undefined
  let candidate = target
  const missingSegments: string[] = []
  while (true) {
    try {
      lstatSync(candidate)
      // Native, like senpi's own canonicalization of the request path: on Windows the JS realpath keeps an 8.3
      // short name (RUNNER~1) that the native one expands, so the roots would never contain the target (#15251).
      return resolve(realpathSync.native(candidate), ...missingSegments.reverse())
    } catch (error) {
      if (!isMissingPathError(error)) return undefined
      const parent = dirname(candidate)
      if (parent === candidate) return undefined
      missingSegments.push(basename(candidate))
      candidate = parent
    }
  }
}

function uniquePaths(paths: readonly (string | undefined)[]): string[] {
  return [...new Set(paths.filter((path): path is string => path !== undefined).map((path) => resolve(path)))]
}

function isWithin(root: string, target: string): boolean {
  return isWithinPath(root, target, NODE_PATH)
}

function isMissingPathError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false
  return error.code === "ENOENT" || error.code === "ENOTDIR"
}
