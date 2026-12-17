import { z } from "zod"
import { signInHint } from "./accounts-gate"
import { credentialOwnerSchema } from "./credential-owner"
import { terminalText } from "./terminal-text"

export class SignInError extends Error {
  override readonly name = "SignInError"
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message)
  }
}

export class RequestFailure extends SignInError {
  constructor(
    readonly notSent: boolean,
    readonly responseStatus?: number,
  ) {
    super("Unable to complete the service request. Check the connection and retry.", true)
  }
}

export const platformSchema = z.enum(["macos", "linux", "windows"])
export type Platform = z.infer<typeof platformSchema>
export const nonempty = z.string().min(1)
const timestamp = z.string().datetime({ offset: true })
export const tokenSchema = z.object({
  accessToken: nonempty,
  accessTokenExpiresAt: timestamp,
  refreshToken: nonempty,
})
export const grantSchema = tokenSchema.extend({
  device: z.object({ id: nonempty, name: nonempty }),
  offlineGrant: nonempty.optional(),
  owner: credentialOwnerSchema.optional(),
  writerFloor: z.union([z.literal(1), z.literal(2)]).optional(),
  freshAuthorizationProof: nonempty.optional(),
})
/** #14032: the device-token reply, which also names the earlier device a replace sign-in signed out. Never stored. */
export const deviceTokenGrantSchema = grantSchema.extend({ replacedDeviceId: nonempty.optional() })
export const credentialSchema = grantSchema.extend({
  signingPrivateKey: nonempty,
  sealingPrivateKey: nonempty,
  refreshState: z.literal("uncertain").optional(),
  credentialGeneration: nonempty.optional(),
  accountId: nonempty.optional(),
  // Preserve even a malformed journal so the owning transaction fails closed without re-keying.
  refreshAttempt: z.unknown().optional(),
})
export type Credentials = z.infer<typeof credentialSchema>
export const deviceCodeSchema = z.object({
  deviceCode: z.string().regex(/^dc\.[A-Za-z0-9_-]{43}$/),
  userCode: z.string().regex(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
  matchingCode: z.string().regex(/^\d{3} \d{3}$/),
  verificationUri: z.string().transform(terminalText).pipe(z.string().url()),
  expiresAt: timestamp,
  intervalSeconds: z.number().int().min(1).max(60),
})
export const limitSchema = z.object({
  reason: z.literal("device_limit"),
  managementToken: nonempty,
  used: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
})
/** #14032: the earlier device a `machine_exists` refusal names, when the service names it. */
export const machineDeviceSchema = z.object({ deviceId: nonempty.optional(), deviceName: nonempty.optional() })
export type MachineDevice = z.infer<typeof machineDeviceSchema>
/** #14032: a replace sign-in whose approved device is not this computer's (terminal: start a new sign-in). */
export const replaceMismatchSchema = z.object({ reason: z.literal("replace_mismatch") })
/** The service resource a refused request named, so a 404 can say what was not found (#14523). */
export type ServiceResource = "account" | "device"
export type RefusalContext = {
  readonly machineDevice?: MachineDevice
  readonly replaceMismatch?: boolean
  readonly resource?: ServiceResource
  /** The envelope's code and detail as the service sent them, for a caller that reads its own route's answers. */
  readonly wire?: { readonly code: string; readonly detail: unknown }
}
export const deviceListSchema = z.object({
  devices: z.array(z.object({ id: nonempty, name: nonempty, revokedAt: timestamp.nullable() })),
})
export type ListedDevice = z.infer<typeof deviceListSchema>["devices"][number]
const currentDeviceListSchema = z.object({
  devices: z.array(z.object({ id: nonempty, current: z.boolean(), revokedAt: timestamp.nullable() })),
})
/** The one unrevoked device the calling token authenticates, or null when the list does not name exactly one. */
export function currentServiceDevice(body: unknown): string | null {
  const parsed = currentDeviceListSchema.safeParse(body)
  if (!parsed.success) return null
  const current = parsed.data.devices.filter((device) => device.current)
  const only = current.length === 1 ? current[0] : undefined
  return only !== undefined && only.revokedAt === null ? only.id : null
}
export type ChooseDevice = (devices: readonly ListedDevice[]) => Promise<string | null>

const REFUSAL_CODES = [
  "unauthorized",
  "account_deleted",
  "reauth_required",
  "invalid_grant",
  "device_revoked",
  "entitlement_required",
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
  "rate_limited",
  "internal",
  "unavailable",
  "forbidden",
  "invalid_request",
  "not_found",
  "client_upgrade_required",
  "writer_floor_mismatch",
  "service_upgrade_required",
  "refresh_recovery_expired",
  "machine_exists",
  "terms_not_accepted",
] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number] | "unknown"
const isKnownRefusal = (code: string): code is (typeof REFUSAL_CODES)[number] =>
  (REFUSAL_CODES as readonly string[]).includes(code)

/** What a refused request asks of the person; the message keys on this, never on the server's text. */
export type RefusalGuidance =
  | "sign_in_again"
  | "wait"
  | "service_trouble"
  | "update_omo"
  | "account_deleted"
  | "account_refused"
  | "machine_exists"
  | "accept_terms"

export function refusalGuidance(code: RefusalCode, status: number): RefusalGuidance {
  switch (code) {
    case "unauthorized":
    case "reauth_required":
    case "invalid_grant":
    case "device_revoked":
    case "expired_token":
      return "sign_in_again"
    case "rate_limited":
    case "slow_down":
      return "wait"
    case "internal":
    case "unavailable":
      return "service_trouble"
    case "invalid_request":
    case "not_found":
      return "update_omo"
    case "account_deleted":
      return "account_deleted"
    case "machine_exists":
      return "machine_exists"
    case "terms_not_accepted":
      return "accept_terms"
    case "entitlement_required":
    case "forbidden":
    case "access_denied":
    case "authorization_pending":
      return "account_refused"
    case "client_upgrade_required":
    case "writer_floor_mismatch":
    case "service_upgrade_required":
    case "refresh_recovery_expired":
    case "unknown":
      if (status === 401) return "sign_in_again"
      if (status === 429) return "wait"
      if (status >= 500) return "service_trouble"
      return "account_refused"
  }
}

export function refusalMessage(guidance: RefusalGuidance): string {
  switch (guidance) {
    case "sign_in_again":
      return `Your OmO sign-in ended. ${signInHint("again")}`
    case "wait":
      return "OmO accounts got too many requests from this computer. Wait a minute, then try again."
    case "service_trouble":
      return "OmO accounts are having trouble right now. Try again in a few minutes."
    case "update_omo":
      return "This version of omo can't complete that request. Update omo with omo update, then try again."
    case "account_deleted":
      return "This OmO account was deleted. Sign in with another account to keep using OmO."
    case "account_refused":
      return "OmO accounts refused this request for your account. Check your account and its devices, then try again."
    case "machine_exists":
      return "This computer already has an OmO device. Use its existing sign-in, or remove or replace that device on the Devices page of your OmO account, then try again."
    case "accept_terms":
      return "Your OmO account has not accepted the current Terms. Accept them on your OmO account page, then try again."
  }
}

export class ApiRefusal extends SignInError {
  readonly code: RefusalCode
  readonly #detail: z.infer<typeof limitSchema> | undefined
  readonly #retryAfter: string | null
  readonly #context: RefusalContext
  constructor(
    code: string,
    readonly status: number,
    detail?: z.infer<typeof limitSchema>,
    retryAfter: string | null = null,
    context: RefusalContext = {},
  ) {
    const known: RefusalCode = isKnownRefusal(code) ? code : "unknown"
    // Server messages and unknown codes can contain credentials; never echo either.
    super(refusalMessage(refusalGuidance(known, status)), status === 429 || status >= 500)
    this.code = known
    this.#detail = detail
    this.#retryAfter = retryAfter
    this.#context = context
  }
  get detail() {
    return this.#detail
  }
  /** The earlier device a `machine_exists` refusal names; empty when the service names none. */
  get machineDevice(): MachineDevice {
    return this.#context.machineDevice ?? {}
  }
  get replaceMismatch(): boolean {
    return this.#context.replaceMismatch === true
  }
  get wire(): RefusalContext["wire"] {
    return this.#context.wire
  }
  get retryAfter(): string | null {
    return this.#retryAfter
  }
  get resource(): ServiceResource | undefined {
    return this.#context.resource
  }
  retryDelay(now: number, fallback: number): number {
    const raw = this.#retryAfter
    const delay = raw === null ? Number.NaN : /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now
    return Math.min(60_000, Math.max(fallback, Number.isFinite(delay) ? delay : fallback))
  }
}

/**
 * A caught service error as plain data, for code that holds a session another bundle built (the SDK's enroll file reads
 * the root's session, whose classes are not its own): a typed refusal's status, the service's code as sent, its detail
 * and a numeric retry-after; a request that got no typed answer has only its response status and no code. Anything
 * else is undefined.
 */
export type ServiceRefusal = {
  readonly status: number | undefined
  readonly code: string | undefined
  readonly detail: unknown
  readonly retryAfterSeconds: number | undefined
}

export function serviceRefusal(error: unknown): ServiceRefusal | undefined {
  if (error instanceof RequestFailure)
    return { status: error.responseStatus, code: undefined, detail: undefined, retryAfterSeconds: undefined }
  if (!(error instanceof ApiRefusal)) return undefined
  const retry = error.retryAfter
  return {
    status: error.status,
    code: error.wire?.code ?? error.code,
    detail: error.wire?.detail,
    retryAfterSeconds: retry !== null && /^\d+$/.test(retry) ? Number(retry) : undefined,
  }
}

export function parseReply<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new SignInError("The service returned an invalid response.")
  return result.data
}

export function serviceOrigin(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new SignInError("Invalid service URL.")
  }
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== ""
  if (
    (url.protocol !== "https:" && !loopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new SignInError("Service URLs must be HTTPS origins, or http://127.0.0.1:<port> for local testing.")
  }
  return url.origin
}

export const jsonRequest = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})
