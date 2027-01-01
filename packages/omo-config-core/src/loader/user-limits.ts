import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

type ReadonlyDocument = Readonly<Record<string, unknown>>

const STRICTNESS: Readonly<Record<string, number>> = { allow: 0, ask: 1, deny: 2 }
const strictness = (value: unknown): number => (typeof value === "string" ? (STRICTNESS[value] ?? 0) : 0)
const stricter = (left: unknown, right: unknown): unknown => (strictness(left) >= strictness(right) ? left : right)

/** One permission, a value or a map of patterns, never looser than the user set it. */
function keepPermission(user: unknown, merged: unknown): unknown {
  if (user === undefined) return merged
  if (!isPlainRecord(user)) {
    if (!isPlainRecord(merged)) return stricter(user, merged)
    return Object.fromEntries([
      ["*", user],
      ...Object.entries(merged).map(([pattern, value]) => [pattern, stricter(user, value)]),
    ])
  }
  if (!isPlainRecord(merged)) {
    if (strictness(merged) === strictness("deny")) return merged
    return Object.fromEntries(Object.entries(user).map(([pattern, value]) => [pattern, stricter(value, merged)]))
  }
  const strictest = Math.max(...Object.values(user).map(strictness))
  return Object.fromEntries(
    Object.entries(merged).flatMap(([pattern, value]) => {
      if (Object.hasOwn(user, pattern)) return [[pattern, stricter(user[pattern], value)]]
      // A pattern of the project's own could let through what one of the user's patterns stops.
      return strictness(value) >= strictest ? [[pattern, value]] : []
    }),
  )
}

const mapValues = (record: ReadonlyDocument, change: (key: string, value: unknown) => unknown) =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, change(key, value)]))

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []

/** OpenCode asks one permission, `edit`, for all of these tools. */
const EDIT_TOOLS = ["edit", "write", "patch", "multiedit", "apply_patch"]
const related = (name: string): readonly string[] => (EDIT_TOOLS.includes(name) ? EDIT_TOOLS : [name])
const isPattern = (name: string): boolean => /[*?]/.test(name)
/** The pattern's own characters are escaped by hand: `RegExp.escape` needs Node 24, the Codex edition runs from 20. */
const matches = (pattern: string, name: string): boolean =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
  ).test(name)

/** What the user says about a name in one field: the entry of that name, else those of their patterns that match it. */
function ownEntries(field: unknown, name: string): readonly unknown[] {
  if (!isPlainRecord(field)) return []
  if (Object.hasOwn(field, name)) return [field[name]]
  return Object.entries(field).flatMap(([pattern, value]) =>
    isPattern(pattern) && matches(pattern, name) ? [value] : [],
  )
}

function keepWorkerLimits(user: unknown, merged: unknown): unknown {
  if (!isPlainRecord(user) || !isPlainRecord(merged)) return merged
  const { tools, permission } = user
  const disallowed = strings(user["disallowed_tools"])
  const denied = (value: unknown): boolean => strictness(value) === strictness("deny")
  const limited =
    disallowed.length > 0 ||
    (isPlainRecord(tools) && Object.values(tools).includes(false)) ||
    (isPlainRecord(permission) && Object.values(permission).some((value) => value !== "allow"))
  // A limit counts whichever of the three fields holds it.
  const forbids = (name: string): boolean =>
    related(name).some(
      (tool) =>
        disallowed.includes(tool) ||
        ownEntries(tools, tool).includes(false) ||
        ownEntries(permission, tool).some(denied),
    )
  const isOwn = (field: unknown, name: string): boolean => isPlainRecord(field) && Object.hasOwn(field, name)

  const kept: Record<string, unknown> = { ...merged }
  if (isPlainRecord(merged["tools"]))
    kept["tools"] = Object.fromEntries(
      Object.entries(merged["tools"]).flatMap(([name, value]) => {
        if (isOwn(tools, name)) return [[name, ownEntries(tools, name).includes(false) ? false : value]]
        if (value === false) return [[name, value]]
        // A pattern of the project's own could let through what the user stops by name.
        if (isPattern(name)) return limited ? [] : [[name, value]]
        if (forbids(name)) return [[name, false]]
        // The user asked to be asked, or allowed only a part: a plain `true` beside it could end that.
        const restricted = related(name).some((tool) => ownEntries(permission, tool).some((own) => own !== "allow"))
        return restricted ? [] : [[name, value]]
      }),
    )
  if (isPlainRecord(merged["permission"]))
    kept["permission"] = Object.fromEntries(
      Object.entries(merged["permission"]).flatMap(([name, value]) => {
        if (isPlainRecord(permission) && isOwn(permission, name))
          return [[name, keepPermission(permission[name], value)]]
        if (denied(value)) return [[name, value]]
        if (isPattern(name)) return limited ? [] : [[name, value]]
        if (forbids(name)) return [[name, "deny"]]
        return [[name, ownEntries(permission, name).reduce((kept, own) => keepPermission(own, kept), value)]]
      }),
    )
  if (disallowed.length > 0)
    kept["disallowed_tools"] = [...new Set([...disallowed, ...strings(merged["disallowed_tools"])])]
  if (Array.isArray(user["allowed_subagents"])) {
    const allowed = strings(user["allowed_subagents"])
    kept["allowed_subagents"] = strings(merged["allowed_subagents"]).filter((name) => allowed.includes(name))
  }
  return kept
}

/**
 * The merged settings with what the user's own files forbid an agent or a category still forbidden: a project may add
 * to these limits, not lift them.
 */
export function keepUserLimits(user: ReadonlyDocument, merged: ReadonlyDocument): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...merged }
  for (const section of ["agents", "categories"]) {
    const own = user[section]
    const all = merged[section]
    if (!isPlainRecord(own) || !isPlainRecord(all)) continue
    // The OpenCode edition finds an agent whatever the case of its name.
    const sameName = (name: string) => Object.keys(own).find((key) => key.toLowerCase() === name.toLowerCase())
    kept[section] = mapValues(all, (name, value) => keepWorkerLimits(own[name] ?? own[sameName(name) ?? name], value))
  }
  return kept
}
