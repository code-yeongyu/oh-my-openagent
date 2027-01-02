const DEFAULT_RETRY_ON_ERRORS = [429, 500, 502, 503, 504] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function getRecordValue(record: Record<string, unknown> | undefined, key: string): unknown {
  try {
    return record?.[key]
  } catch (cause) {
    // Unknown inputs may use hostile Proxy traps, so property-read failures cannot escape this boundary.
    if (!(cause instanceof Error)) {
      void cause
    }
    return undefined
  }
}

function getNestedRecord(
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = getRecordValue(record, key)
  return isRecord(value) ? value : undefined
}

export function getRuntimeFallbackErrorMessage(error: unknown): string {
  if (!error) return ""
  if (typeof error === "string") return error.toLowerCase()

  if (!isRecord(error)) {
    try {
      return JSON.stringify(error).toLowerCase()
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error
      }
      return ""
    }
  }

  const data = getNestedRecord(error, "data")
  const nestedError = getNestedRecord(error, "error")
  const dataError = getNestedRecord(data, "error")
  const records = [data, nestedError, error, dataError].filter(
    (value): value is Record<string, unknown> => value !== undefined,
  )

  for (const record of records) {
    const message = getRecordValue(record, "message")
    if (typeof message === "string" && message.length > 0) {
      return message.toLowerCase()
    }
  }

  const name = getRecordValue(error, "name")
  if (typeof name === "string" && name.length > 0) {
    const nameColonMatch = name.match(/:\s*(.+)/)
    if (nameColonMatch) return nameColonMatch[1]?.trim().toLowerCase() ?? ""
  }

  try {
    return JSON.stringify(error).toLowerCase()
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }
    return ""
  }
}

export function getRuntimeFallbackStatusCode(error: unknown, retryOnErrors?: readonly number[]): number | undefined {
  if (isRecord(error)) {
    const topLevelStatusCode = getRecordValue(error, "statusCode")
    if (typeof topLevelStatusCode === "number") return topLevelStatusCode

    const topLevelStatus = getRecordValue(error, "status")
    if (typeof topLevelStatus === "number") return topLevelStatus
  }

  const root = isRecord(error) ? error : undefined
  const data = getNestedRecord(root, "data")
  const nestedError = getNestedRecord(root, "error")
  const cause = getNestedRecord(root, "cause")

  for (const record of [data, nestedError, cause]) {
    const statusCode = getRecordValue(record, "statusCode")
    if (typeof statusCode === "number") return statusCode
  }

  const retryCodes = retryOnErrors ?? DEFAULT_RETRY_ON_ERRORS
  const pattern = new RegExp(`\\b(${retryCodes.join("|")})\\b`)
  const message = getRuntimeFallbackErrorMessage(error)
  const statusMatch = message.match(pattern)
  if (statusMatch?.[1]) {
    return Number.parseInt(statusMatch[1], 10)
  }

  return undefined
}

export function getRuntimeFallbackErrorName(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined

  const data = getNestedRecord(error, "data")
  const nestedError = getNestedRecord(error, "error")
  const dataError = getNestedRecord(data, "error")
  const records = [error, data, nestedError, dataError].filter(
    (value): value is Record<string, unknown> => value !== undefined,
  )

  for (const record of records) {
    const name = getRecordValue(record, "name")
    if (typeof name === "string" && name.length > 0) {
      return name
    }
  }

  return undefined
}

export function getRuntimeFallbackRetryableSignal(error: unknown): boolean | undefined {
  if (!isRecord(error)) return undefined

  const data = getNestedRecord(error, "data")
  const nestedError = getNestedRecord(error, "error")
  const dataError = getNestedRecord(data, "error")
  const cause = getNestedRecord(error, "cause")
  const records = [error, data, nestedError, dataError, cause].filter(
    (value): value is Record<string, unknown> => value !== undefined,
  )

  for (const record of records) {
    const retryable = getRecordValue(record, "isRetryable")
    if (typeof retryable === "boolean") return retryable
  }

  return undefined
}

const TRANSPORT_FAILURE = [
  /\b(?:ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|EHOST(?:DOWN|UNREACH)|ENET(?:DOWN|UNREACH|RESET)|UND_ERR_(?:SOCKET|CLOSED|(?:CONNECT|HEADERS|BODY)_TIMEOUT))\b/i,
  /\b(?:providerconnectionerror|apiconnection(?:timeout)?error|networkerror|failedtoopensocket)\b/i,
  /socket hang up|fetch failed|failed to fetch|unable to connect|network error|connection error|connection (?:reset|lost|refused|closed)|socket (?:connection (?:was )?closed|disconnected)|DNS (?:lookup|resolution) failed/i,
  /(?:request|connection|connect|network|socket|TLS handshake) (?:timed? out|timeout)|TLS handshake (?:failed|error)|^(?:error:\s*)?timeout(?:error)?[.!]?$/i,
  /unexpected (?:EOF|end of stream)|premature (?:stream )?close|^WebSocket (?:closed (?!100[89]\b)|error$|connect timeout)/i,
  /^(?:The connection to the provider(?: for .+)? dropped before the reply finished|The request to the provider(?: for .+)? timed out|The provider(?: for .+)? refused the connection|Could not (?:connect to|find the network address of) the provider\b|The reply ended before it was complete)/i,
]
const PROVIDER_RESPONSE = [
  /^(?:error:\s*)?(?:[45]\d\d)\b|\b(?:HTTP(?: error)?|status(?: code)?|error code)[:\s]+[45]\d\d\b/i,
  /\b(?:quota(?:_exceeded)?|billing|credits?|rate[ _-]?limit(?:ed|_error)?|too many requests|usage[ _-]limit|overload(?:ed)?|capacity|unauthorized|forbidden|auth(?:entication)?(?:_error)?|sign in|api[ _-]key)\b/i,
  /\b(?:provider not configured|server[ _-]error|internal[ _-]error|bad gateway|gateway timeout|(?:service|provider|model) [^.\n]{0,30}(?:unavailable|not found|not supported)|certificate|x509|self.signed)\b/i,
]
const PROVIDER_ERROR_NAME = /quota|billing|auth|ratelimit|overload|model(?:notfound|unavailable)|contentfilter|loadapikey/i

/** A connection failure without an HTTP response or stronger provider verdict. */
export function isPureNetworkFailure(error: unknown): boolean {
  const name = getRuntimeFallbackErrorName(error) ?? ""
  if (PROVIDER_ERROR_NAME.test(name.replace(/[_-]/g, ""))) return false
  const root = isRecord(error) ? error : undefined
  const data = getNestedRecord(root, "data")
  const cause = getNestedRecord(root, "cause")
  const records = [
    root,
    data,
    getNestedRecord(root, "error"),
    getNestedRecord(data, "error"),
    cause,
    getNestedRecord(data, "cause"),
    getNestedRecord(cause, "data"),
    getNestedRecord(cause, "cause"),
  ]
  const details = [getRuntimeFallbackErrorMessage(error)]
  for (const record of records) {
    const responseStatus = getRecordValue(record, "statusCode") ?? getRecordValue(record, "status")
    if (typeof responseStatus === "number" && responseStatus >= 400) return false
    for (const key of ["message", "code", "name"]) {
      const detail = getRecordValue(record, key)
      if (typeof detail === "string") details.push(detail.trim())
    }
  }
  return (
    !PROVIDER_RESPONSE.some((pattern) => details.some((detail) => pattern.test(detail))) &&
    TRANSPORT_FAILURE.some((pattern) => details.some((detail) => pattern.test(detail)))
  )
}
