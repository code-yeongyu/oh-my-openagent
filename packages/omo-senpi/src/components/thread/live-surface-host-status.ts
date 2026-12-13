import type { EndpointKind } from "./endpoint-registry"
import { record } from "./live-surface-wire"

/**
 * One endpoint row of `senpi host status --all --include-workers --json` (`{ endpoints: [...] }`),
 * reduced to what addressing reads: where the endpoint listens, whether it answered, the session
 * files it names (listed rows, path claims its `reservations/` still hold after it died, and a
 * terminal's `owner.session.path`), and - from engines that report them - its `endpoint_kind` and
 * liveness verdict (`alive`, and `reason` when not alive).
 */
export type HostEndpointReport = {
  readonly socket: string | null
  readonly reachable: boolean
  readonly session_paths: readonly string[]
  readonly endpoint_kind?: EndpointKind
  readonly alive?: boolean
  readonly reason?: "live_unresponsive" | "dead" | null
}

/** `undefined` means the runner cannot enumerate: the registry on disk is read instead. */
export type HostStatusAllRunner = () => Promise<readonly HostEndpointReport[] | undefined>

function stringsAt(rows: unknown, field: string): string[] {
  if (!Array.isArray(rows)) return []
  return rows.flatMap((row) =>
    record(row) && typeof row[field] === "string" && row[field] !== "" ? [row[field] as string] : [],
  )
}

function ownerSessionPath(owner: unknown): string[] {
  if (!record(owner) || !record(owner.session)) return []
  const path = owner.session.path
  return typeof path === "string" && path !== "" ? [path] : []
}

/** Reads the one JSON line `host status --all` prints; anything without an `endpoints` array cannot enumerate. */
export function parseHostStatusAll(stdout: string | undefined): readonly HostEndpointReport[] | undefined {
  const line = stdout
    ?.trim()
    .split("\n")
    .filter((candidate) => candidate.trim() !== "")
    .pop()
  if (line === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!record(parsed) || !Array.isArray(parsed.endpoints)) return undefined
  return parsed.endpoints.flatMap((endpoint: unknown) =>
    record(endpoint)
      ? [
          {
            socket: typeof endpoint.socket === "string" && endpoint.socket !== "" ? endpoint.socket : null,
            reachable: endpoint.reachable === true,
            session_paths: [
              ...new Set([
                ...stringsAt(endpoint.session_rows, "session_path"),
                ...stringsAt(endpoint.claims, "session_path"),
                ...ownerSessionPath(endpoint.owner),
              ]),
            ],
            ...(endpoint.endpoint_kind === "tui" || endpoint.endpoint_kind === "rpc_host"
              ? { endpoint_kind: endpoint.endpoint_kind }
              : {}),
            ...(typeof endpoint.alive === "boolean" ? { alive: endpoint.alive } : {}),
            ...(endpoint.reason === "live_unresponsive" || endpoint.reason === "dead"
              ? { reason: endpoint.reason }
              : endpoint.reason === null
                ? { reason: null }
                : {}),
          },
        ]
      : [],
  )
}
