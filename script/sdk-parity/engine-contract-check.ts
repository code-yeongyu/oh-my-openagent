import {
  AUTH_ACCOUNT_CHECK_CODES,
  RESULT_FREE_FIELDS,
  type SessionAuthAccount,
  type SessionAuthStatus,
} from "@code-yeongyu/senpi/engine"

import type { FreeField } from "../../packages/omo-senpi/src/components/omo-sdk/contract"

// Slice P1a-s (#14949): omo's engine.auth.check contract against the engine's own (senpi#7463), imported from the
// pinned engine. These checks map it to omo's table and session answer in both directions.

export type EngineFreeField = FreeField & { readonly call: string }
export type EngineContract = {
  readonly free_fields: readonly EngineFreeField[]
  readonly check_codes: readonly string[]
  readonly session_answer: Readonly<Record<string, string | readonly string[]>>
  readonly session_required: readonly string[]
}

// The session answer's leaves in omo's notation. The engine exports SessionAuthStatus only as a type, so the checks
// below hold this table equal to it at compile time: a field, a value or a required flag the engine changes fails
// `bun run typecheck:script`.
const SESSION_STATUS = ["ready", "not_ready", "invalid"] as const
const SESSION_REASON = [
  "provider_not_found",
  "credentials_not_configured",
  "credential_not_available",
  "invalid_state",
] as const
const SESSION_AUTH_TYPE = ["api_key", "oauth"] as const

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T]
const sessionShapeHolds: [
  Same<keyof SessionAuthStatus, "provider" | "status" | "reason" | "auth_type" | "accounts">,
  Same<RequiredKeys<SessionAuthStatus>, "provider" | "status" | "accounts">,
  Same<SessionAuthStatus["provider"], string>,
  Same<SessionAuthStatus["status"], (typeof SESSION_STATUS)[number]>,
  Same<NonNullable<SessionAuthStatus["reason"]>, (typeof SESSION_REASON)[number]>,
  Same<NonNullable<SessionAuthStatus["auth_type"]>, (typeof SESSION_AUTH_TYPE)[number]>,
  Same<keyof SessionAuthAccount, "signed_in" | "check">,
  Same<RequiredKeys<SessionAuthAccount>, "signed_in">,
  Same<SessionAuthAccount["signed_in"], boolean>,
  Same<NonNullable<SessionAuthAccount["check"]>, "ok" | (typeof AUTH_ACCOUNT_CHECK_CODES)[number]>,
] = [true, true, true, true, true, true, true, true, true, true]
void sessionShapeHolds

/** The pinned engine's engine.auth.check contract: its free-field table and check codes, and its session answer. */
export const engineContract = (): EngineContract => ({
  free_fields: RESULT_FREE_FIELDS.filter((entry) => entry.call === "auth.check"),
  check_codes: AUTH_ACCOUNT_CHECK_CODES,
  session_answer: {
    provider: "string",
    status: SESSION_STATUS,
    reason: SESSION_REASON,
    auth_type: SESSION_AUTH_TYPE,
    "accounts[].signed_in": "boolean",
    "accounts[].check": ["ok", "AuthAccountCheckCode"],
  },
  session_required: ["provider", "status", "accounts", "accounts[].signed_in"],
})

/** The engine's field notation (`value.accounts.[].email`, `provider_text.*`) in omo's (`accounts[].email`). */
const omoPath = (field: string): string => field.replace(/^value\./, "").replace(/\.\[\]/g, "[]")

const covers = (pattern: string, field: string): boolean =>
  pattern.endsWith(".*") ? field.startsWith(pattern.slice(0, -1)) : pattern === field

export function freeFieldMappingProblems(engine: readonly EngineFreeField[], omo: readonly FreeField[]): string[] {
  const problems: string[] = []
  const same = (a: FreeField, b: FreeField): boolean => a.origin === b.origin && a.may_embed === b.may_embed
  for (const entry of engine) {
    const pattern = omoPath(entry.field)
    const matched = omo.filter((field) => covers(pattern, field.field))
    if (matched.length === 0) problems.push(`engine ${entry.call} ${entry.field}: no omo field maps to it`)
    for (const field of matched)
      if (!same(field, entry))
        problems.push(
          `engine ${entry.call} ${entry.field}: omo ${field.field} is ${field.origin}/${field.may_embed}, the engine says ${entry.origin}/${entry.may_embed}`,
        )
  }
  for (const field of omo)
    if (!engine.some((entry) => covers(omoPath(entry.field), field.field)))
      problems.push(`omo ${field.field}: no entry of the engine's table maps to it`)
  return problems
}

type SchemaNode = {
  readonly properties?: Readonly<Record<string, SchemaNode>>
  readonly required?: readonly string[]
  readonly items?: SchemaNode
  readonly anyOf?: readonly SchemaNode[]
  readonly enum?: readonly string[]
  readonly const?: string
  readonly type?: string
}

// The leaves of omo's session schema as the snapshot writes them: a closed set as its values, otherwise the type.
function leaves(
  node: SchemaNode,
  path: string,
  out: Map<string, string | readonly string[]>,
  required: string[],
): void {
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    const at = path === "" ? name : `${path}.${name}`
    if (node.required?.includes(name) === true) required.push(at)
    if (child.items !== undefined) {
      leaves(child.items, `${at}[]`, out, required)
      continue
    }
    const values =
      child.enum ??
      child.anyOf?.flatMap((variant) => variant.enum ?? (variant.const === undefined ? [] : [variant.const]))
    out.set(at, values !== undefined && values.length > 0 ? values : (child.type ?? "unknown"))
  }
}

export function sessionShapeProblems(contract: EngineContract, sessionSchema: unknown): string[] {
  const session = sessionSchema as SchemaNode
  const problems: string[] = []
  const omo = new Map<string, string | readonly string[]>()
  const required: string[] = []
  leaves(session, "", omo, required)
  const expand = (value: string | readonly string[]): string =>
    JSON.stringify(
      typeof value === "string"
        ? value
        : value.flatMap((v) => (v === "AuthAccountCheckCode" ? contract.check_codes : [v])),
    )
  for (const [path, value] of Object.entries(contract.session_answer)) {
    const mine = omo.get(path)
    if (mine === undefined) problems.push(`engine session ${path}: omo's session answer has no such field`)
    else if (expand(mine) !== expand(value))
      problems.push(`engine session ${path}: omo has ${expand(mine)}, the engine ${expand(value)}`)
  }
  for (const path of omo.keys())
    if (!(path in contract.session_answer))
      problems.push(`omo session ${path}: the engine's session answer has no such field`)
  const want = JSON.stringify([...contract.session_required].toSorted())
  const have = JSON.stringify(required.toSorted())
  if (want !== have) problems.push(`session required fields: omo ${have}, the engine ${want}`)
  return problems
}
