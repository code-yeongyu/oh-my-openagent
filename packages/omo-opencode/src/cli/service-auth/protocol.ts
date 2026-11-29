import { z } from "zod"
import { credentialOwnerSchema } from "./credential-owner"
import { isKnownRefusal, type RefusalCode, refusalGuidance, refusalMessage } from "./refusal-guidance"
import { terminalText } from "./terminal-text"

export { type RefusalCode, type RefusalGuidance, refusalGuidance, refusalMessage } from "./refusal-guidance"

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
/** The typed facts a refusal's detail may carry beside its code (the device invite's `reason`, `used`, `limit`). */
export const refusalReasonSchema = z.object({
  reason: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .optional(),
  used: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative().optional(),
})
export type RefusalReason = z.infer<typeof refusalReasonSchema>
export type RefusalContext = {
  readonly machineDevice?: MachineDevice
  readonly replaceMismatch?: boolean
  readonly reason?: RefusalReason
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
  /** The detail's typed reason and counts; empty when the detail carries none. */
  get reason(): RefusalReason {
    return this.#context.reason ?? {}
  }
  /** The `retry-after` header in whole seconds, when it is one. */
  get retryAfterSeconds(): number | undefined {
    return this.#retryAfter !== null && /^\d+$/.test(this.#retryAfter) ? Number(this.#retryAfter) : undefined
  }
  retryDelay(now: number, fallback: number): number {
    const raw = this.#retryAfter
    const delay = raw === null ? Number.NaN : /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now
    return Math.min(60_000, Math.max(fallback, Number.isFinite(delay) ? delay : fallback))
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
