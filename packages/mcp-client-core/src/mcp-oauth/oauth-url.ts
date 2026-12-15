const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

/** OAuth URLs must be https; plain http is allowed only on loopback hosts, for local development. */
export function parseOAuthUrl(value: string, label: string): URL {
  const parsed = new URL(value)
  if (parsed.protocol === "https:") return parsed
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) return parsed
  throw new Error(`${label} must use https (http is allowed only on localhost, 127.0.0.1 or [::1])`)
}
