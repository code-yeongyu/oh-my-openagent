import type { AxCut, AxEvidence, AxNode, AxSnapshot } from "../types"
import {
  bounds,
  INVALID,
  isAbsent,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  isStringList,
  optional,
  parseList,
} from "./primitives"

const EVIDENCE_STATES: ReadonlySet<unknown> = new Set(["known", "absent", "unknown"])
const EVIDENCE_FIELDS = ["title", "value", "description", "enabled", "focused", "bounds"] as const

function parseEvidence(value: unknown): AxEvidence | null | undefined {
  if (isAbsent(value)) return null
  if (!isRecord(value) || !EVIDENCE_FIELDS.every((field) => EVIDENCE_STATES.has(value[field]))) return undefined
  return value as unknown as AxEvidence
}

export function parseAxNode(value: unknown): AxNode | undefined {
  if (!isRecord(value) || !isString(value.ref) || !isString(value.role) || !isString(value.nativeRole)) return undefined
  if (!isBoolean(value.enabled) || !isBoolean(value.focused) || !isNumber(value.childCount)) return undefined
  const title = optional(value.title, isString)
  const text = optional(value.value, isString)
  const description = optional(value.description, isString)
  const actions = optional(value.actions, isStringList)
  const evidence = parseEvidence(value.evidence)
  const { x, y, width, height } = value
  const coordinates = [x, y, width, height]
  const box = coordinates.every(isNumber) ? bounds(value) : null
  if (box === undefined || (box === null && !coordinates.every((field) => isAbsent(field) || isNumber(field)))) {
    return undefined
  }
  if (
    title === INVALID ||
    text === INVALID ||
    description === INVALID ||
    actions === INVALID ||
    evidence === undefined
  ) {
    return undefined
  }
  const subtreeTruncated = optional(value.subtreeTruncated, isBoolean)
  const secure = optional(value.secure, isBoolean)
  if (subtreeTruncated === INVALID || secure === INVALID) return undefined
  return {
    ref: value.ref,
    role: value.role,
    nativeRole: value.nativeRole,
    title,
    value: text,
    description,
    enabled: value.enabled,
    focused: value.focused,
    bounds: box,
    actions: actions ?? [],
    childCount: value.childCount,
    evidence,
    subtreeTruncated: subtreeTruncated ?? false,
    secure: secure ?? false,
  }
}

function parseCut(value: unknown): AxCut | undefined {
  return isRecord(value) && isString(value.ref) && isNumber(value.childCount)
    ? { ref: value.ref, childCount: value.childCount }
    : undefined
}

/** An `ax.snapshot` reply, or the `ax`/`nodeCount`/`truncated` members of an `observe` reply. */
export function parseAxSnapshot(value: unknown, textField = "text"): AxSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const text = value[textField]
  if (!isString(text) || !isNumber(value.nodeCount) || !isBoolean(value.truncated)) return undefined
  const generation = optional(value.generation, isNumber)
  const parent = optional(value.parent, isNumber)
  const complete = optional(value.complete, isBoolean)
  const nodesObserved = optional(value.nodesObserved, isNumber)
  const cuts = isAbsent(value.cuts) ? [] : parseList(value.cuts, parseCut)
  if (
    generation === INVALID ||
    parent === INVALID ||
    complete === INVALID ||
    nodesObserved === INVALID ||
    cuts === undefined
  ) {
    return undefined
  }
  return {
    text,
    nodeCount: value.nodeCount,
    truncated: value.truncated,
    generation,
    parent,
    complete,
    nodesObserved,
    cuts,
  }
}
