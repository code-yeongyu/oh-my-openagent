import type { TaskRecordStore } from "../store"
import type { TaskRecord } from "../state"

export type NameRegistration = {
  readonly name: string
  readonly warning?: string
}

// Unique-per-parent name registry. A collision keeps the requested stem and appends the lowest free
// numeric suffix (-2, -3, ...), returning a warning so the caller can surface the rename.
export class NameRegistry {
  readonly #byParent = new Map<string, Map<string, string | undefined>>()

  register(parentSessionId: string, requested: string | undefined, fallback?: string): NameRegistration {
    const taken = this.#byParent.get(parentSessionId) ?? new Map<string, string | undefined>()
    this.#byParent.set(parentSessionId, taken)

    const desired = normalize(requested) ?? normalize(fallback) ?? `task-${taken.size + 1}`
    if (!taken.has(desired)) {
      taken.set(desired, undefined)
      return { name: desired }
    }

    let suffix = 2
    while (taken.has(`${desired}-${suffix}`)) suffix += 1
    const resolved = `${desired}-${suffix}`
    taken.set(resolved, undefined)
    return { name: resolved, warning: `Task name "${desired}" already exists in this session; using "${resolved}".` }
  }

  isAvailable(parentSessionId: string, name: string): boolean {
    return !this.#byParent.get(parentSessionId)?.has(name)
  }

  bind(parentSessionId: string, name: string, taskId: string): void {
    this.#byParent.get(parentSessionId)?.set(name, taskId)
  }

  release(parentSessionId: string, name: string): void {
    const taken = this.#byParent.get(parentSessionId)
    taken?.delete(name)
    if (taken?.size === 0) this.#byParent.delete(parentSessionId)
  }

  releaseTask(record: TaskRecord): void {
    const name = record.name ?? record.task_id
    if (this.#byParent.get(record.parent_session_id)?.get(name) === record.task_id)
      this.release(record.parent_session_id, name)
  }
}

// The manager and its TTL lifecycle share the same store port.
const registries = new WeakMap<TaskRecordStore, NameRegistry>()

export function namesForStore(store: TaskRecordStore): NameRegistry {
  let registry = registries.get(store)
  if (registry === undefined) {
    registry = new NameRegistry()
    registries.set(store, registry)
  }
  return registry
}

export function releaseDeletedTaskName(store: TaskRecordStore, record: TaskRecord): void {
  registries.get(store)?.releaseTask(record)
}

function normalize(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}
