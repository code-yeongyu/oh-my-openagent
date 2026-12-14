import { z } from "zod"
import { type EnrollCode, StepRefusal } from "./outcome"

// What enroll reads from the target's account interface: `omo account show` and the JSON lines `omo account sign-in`
// prints (omo-native account-sign-in-events.ts), and the target's refusals in enroll's own codes and words.

export const showSchema = z.union([
  z.object({ signedIn: z.literal(true), device: z.object({ id: z.string().min(1), name: z.string().min(1) }) }),
  z.object({ signedIn: z.literal(false) }),
])

export const signInEventSchema = z.discriminatedUnion("event", [
  // An omo that predates the invite route answers ready with no list of routes.
  z.object({ event: z.literal("ready"), via: z.array(z.string()).optional() }),
  z.object({
    event: z.literal("code"),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    matchingCode: z.string().min(1),
    expiresAt: z.string().min(1),
  }),
  z.object({
    event: z.literal("invite_keys"),
    signingKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    platform: z.enum(["macos", "linux", "windows"]),
    name: z.string().min(1).max(128),
  }),
  z.object({
    event: z.literal("signed_in"),
    device: z.object({ id: z.string().min(1), name: z.string().min(1) }),
    replacedDeviceId: z.string().min(1).optional(),
    deviceService: z.enum(["on", "kept_off", "not_on", "background"]),
  }),
  z.object({
    event: z.literal("refused"),
    code: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
])
export type SignInEvent = z.infer<typeof signInEventSchema>
export type SignedInEvent = Extract<SignInEvent, { event: "signed_in" }>
export type RefusedEvent = Extract<SignInEvent, { event: "refused" }>

// The account interface's exits for a credential store (omo-native account-show.ts ACCOUNT_EXIT).
export const EXIT_KEYCHAIN_LOCKED = 7
export const EXIT_KEYCHAIN_UNAVAILABLE = 8
export const EXIT_STORE_UNAVAILABLE = 9

const parseJson = (line: string): unknown => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

export const linesOf = (text: string): readonly string[] =>
  text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line !== "")

export const firstJson = (lines: readonly string[]): unknown => {
  for (const line of lines) {
    const value = parseJson(line)
    if (value !== undefined) return value
  }
  return undefined
}

/** The sign-in events among a run's lines, in order; a line that is no event is skipped. */
export const eventsOf = (lines: readonly string[]): readonly SignInEvent[] =>
  lines.flatMap((line) => {
    const parsed = signInEventSchema.safeParse(parseJson(line))
    return parsed.success ? [parsed.data] : []
  })

export type RefusalEntry = readonly [EnrollCode, string, string]
export type RefusalTable = Readonly<Record<string, RefusalEntry>>

/** The refusals any target sign-in can answer, whatever its route. */
export const TARGET_REFUSALS: RefusalTable = {
  accounts_unreachable: [
    "accounts_unreachable",
    "the target could not reach OmO accounts",
    "check the target's network",
  ],
  already_signed_in: [
    "signed_in_elsewhere",
    "the target is already signed in",
    "sign the target out, then enroll again",
  ],
  credential_store_locked: [
    "credential_store_locked",
    "the target's credential store is locked",
    "unlock the target's keychain, then enroll again",
  ],
  credential_store_unavailable: [
    "credential_store_unavailable",
    "the target has no usable credential store",
    "make a system keychain available on the target, then enroll again",
  ],
}

/**
 * The target's refusal in enroll's words. Its code comes from the target: only the table's own entries count, never an
 * inherited object member, and only the details named in `kept` pass, each a plain number or string.
 */
export function refusalFrom(event: RefusedEvent, table: RefusalTable, kept: readonly string[] = []): StepRefusal {
  const mapped = Object.hasOwn(table, event.code) ? table[event.code] : undefined
  if (mapped === undefined) return new StepRefusal("internal_error", "the target's sign-in failed", "enroll again")
  const details = Object.fromEntries(
    kept.flatMap((key) => {
      const value = event.details?.[key]
      return typeof value === "number" || typeof value === "string" ? [[key, value]] : []
    }),
  )
  return new StepRefusal(mapped[0], mapped[1], mapped[2], Object.keys(details).length === 0 ? undefined : details)
}
