import { isAbsolute } from "node:path"

/**
 * The agent state directory the ENGINE resolved for this session, as reported by the host.
 *
 * The adapter's own `resolveAgentHome` detection cannot reproduce that answer: the engine reads
 * its brand env prefix before the legacy ones, then walks up from the parent's cwd looking for a
 * project config dir, and only then falls back to a home default. A re-derived directory is what
 * leaves the reflection child locking its credentials outside the sandbox grant.
 *
 * The host exposes it as a getter that throws once its runner is stale, and the reflection sandbox
 * is built lazily at launch - long after the handler that produced this context returned - so the
 * read is guarded and an unusable context answers `undefined` instead of failing the launch.
 */
export function resolveSessionAgentDir(eventContext: unknown): string | undefined {
  if (!isRecord(eventContext)) return undefined
  let agentDir: unknown
  try {
    agentDir = eventContext.agentDir
  } catch {
    return undefined
  }
  if (typeof agentDir !== "string") return undefined
  const trimmed = agentDir.trim()
  return trimmed.length > 0 && isAbsolute(trimmed) ? trimmed : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
