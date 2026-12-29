import { resolve } from "node:path"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { endpointKindOf, type EndpointKind, type RegistryEndpoint } from "./endpoint-registry"
import type { HostStatusAllRunner } from "./live-surface-host-status"

/** How long one endpoint enumeration is reused before it is read again. */
export const HOST_ENDPOINTS_CACHE_TTL_MS = 5_000
/**
 * How long a caller waits behind an enumeration that has not answered before it starts a fresh one (#13009): an
 * enumeration still unsettled past this bound never will be, so its late answer is dropped.
 */
export const HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS = 30_000

type EndpointVerdict = { readonly alive?: boolean; readonly reason?: "live_unresponsive" | "dead" | null }
export type KnownEndpoint = {
  readonly socket: string
  readonly paths: readonly string[]
  /** Registry directories whose `reservations/` claims are read when the endpoint does not answer. */
  readonly claimDirs: readonly string[]
  readonly kind: EndpointKind
  readonly verdict: EndpointVerdict
}

/** One endpoint enumeration, running (`expiresAt` undefined) or answered and reusable until `expiresAt`. */
export type SharedEnumeration = {
  expiresAt: number | undefined
  readonly abandonAt: number
  readonly endpoints: Promise<readonly KnownEndpoint[]>
  /** Each socket's kind as this enumeration answered it; absent until it answers. */
  answered?: ReadonlyMap<string, EndpointKind>
}

/**
 * Enumerations every surface of this process shares, keyed by what decides the answer (#12989): a session that a
 * delivery just created reuses the listing another session of the same agent dir took inside the window.
 */
export const processEnumerations = new Map<string, SharedEnumeration>()

type EnumeratorInput = {
  readonly legacy: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly statusAll: HostStatusAllRunner
  readonly registry: () => Promise<readonly RegistryEndpoint[]>
  readonly now: () => number
  readonly monotonic: () => number
  readonly enumerations: Map<string, SharedEnumeration>
  readonly kinds: Map<string, EndpointKind>
}

export function createEndpointEnumerator({
  legacy,
  env,
  statusAll,
  registry,
  now,
  monotonic,
  enumerations,
  kinds,
}: EnumeratorInput) {
  // The answer depends on the agent dir whose registry is read and the legacy socket merged into it; surfaces agreeing
  // on both share one enumeration. It is read from `env` on every call, as the registry reads it, so an env that moves
  // never files a new answer under the old key.
  const keyOfEnumeration = (): string => JSON.stringify([resolve(resolveAgentHome({ env })), resolve(legacy)])

  const enumerate = async (): Promise<readonly KnownEndpoint[]> => {
    const [reports, recorded] = await Promise.all([
      statusAll().catch(() => undefined),
      registry().catch(() => [] as readonly RegistryEndpoint[]),
    ])
    const found =
      reports === undefined
        ? recorded.flatMap((entry) =>
            entry.socket === null
              ? []
              : [
                  {
                    socket: entry.socket,
                    paths: [] as readonly string[],
                    claimDirs: [entry.dir],
                    kind: entry.endpoint_kind,
                    verdict: {},
                  },
                ],
          )
        : reports.flatMap((report) =>
            report.socket === null
              ? []
              : [
                  {
                    socket: report.socket,
                    paths: report.session_paths,
                    claimDirs: [] as readonly string[],
                    kind: report.endpoint_kind ?? endpointKindOf(report.socket, recorded),
                    verdict: {
                      ...(report.alive === undefined ? {} : { alive: report.alive }),
                      ...(report.reason === undefined ? {} : { reason: report.reason }),
                    },
                  },
                ],
          )
    // The legacy endpoint keeps its own socket name, and the session files its report names: they are
    // the only record of its threads when it stops answering.
    const isLegacy = (endpoint: KnownEndpoint) => resolve(endpoint.socket) === resolve(legacy)
    const legacyPaths = [...new Set(found.filter(isLegacy).flatMap((endpoint) => endpoint.paths))]
    const legacyDirs = [...new Set(found.filter(isLegacy).flatMap((endpoint) => endpoint.claimDirs))]
    return [
      {
        socket: legacy,
        paths: legacyPaths,
        claimDirs: legacyDirs,
        kind: endpointKindOf(legacy, recorded),
        verdict: {},
      },
      ...found.filter((endpoint) => !isLegacy(endpoint)),
    ]
  }

  const endpoints = async (): Promise<readonly KnownEndpoint[]> => {
    // One enumeration at a time, and its window starts when it answers: an enumeration that takes longer than the
    // window (a slow registry read, or a supplied `status --all` report) is shared, not repeated per view (#12989).
    // One that has not answered by its deadline is abandoned: the next caller starts afresh and its late answer is dropped.
    const key = keyOfEnumeration()
    const current = now()
    const elapsed = monotonic()
    let enumeration = enumerations.get(key)
    if (
      enumeration === undefined ||
      (enumeration.expiresAt === undefined ? enumeration.abandonAt <= elapsed : enumeration.expiresAt <= current)
    ) {
      for (const [candidate, entry] of enumerations) {
        if (entry.expiresAt !== undefined && entry.expiresAt <= current) enumerations.delete(candidate)
      }
      const started: SharedEnumeration = {
        expiresAt: undefined,
        abandonAt: elapsed + HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS,
        endpoints: enumerate(),
      }
      enumeration = started
      enumerations.set(key, started)
      started.endpoints.then(
        (found) => {
          started.expiresAt = now() + HOST_ENDPOINTS_CACHE_TTL_MS
          started.answered = new Map(found.map((endpoint) => [resolve(endpoint.socket), endpoint.kind]))
        },
        () => {
          if (enumerations.get(key) === started) enumerations.delete(key)
        },
      )
    }
    const answered = enumeration
    const known = await answered.endpoints
    // A caller still waiting on an abandoned enumeration gets its whole list, but its late answer never replaces a
    // kind the enumeration that took its place recorded: this surface's own record, or, when another surface of the
    // process ran that newer enumeration, the kind its answer names (#13236 review L1).
    const latest = enumerations.get(key)
    const stale = latest !== answered
    for (const endpoint of known) {
      const socket = resolve(endpoint.socket)
      const newer = stale ? latest?.answered?.get(socket) : undefined
      if (newer !== undefined) kinds.set(socket, newer)
      else if (!stale || !kinds.has(socket)) kinds.set(socket, endpoint.kind)
    }
    return known
  }

  return { keyOfEnumeration, endpoints }
}
