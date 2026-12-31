/**
 * One read of a session's history for every component that only looks for its own records in it.
 *
 * The engine memoizes a history fold per reducer object, so each component with a reducer of its own reads the whole
 * file once more when a session opens. The parts created here share one reducer: the first component that asks reads
 * the history, the others are answered from that read, and later reads fold only the entries appended since.
 *
 * Create a part at module level. One created after a session was folded is not in that fold and reads on its own.
 */
export interface FoldPart<S> {
  readonly initial: () => S
  readonly add: (state: S, entry: unknown) => S
}

interface Part {
  readonly start: (fold: object) => void
  readonly step: (fold: object, entry: unknown) => void
}

const parts: Part[] = []

// The fold's state is only a key: each part keeps its own typed state under it.
const sharedFold = {
  withoutImages: true,
  initial: (): object => {
    const fold = {}
    for (const part of parts) part.start(fold)
    return fold
  },
  add: (fold: object, entry: unknown): object => {
    for (const part of parts) part.step(fold, entry)
    return fold
  },
}

/** The data of the newest custom entry of one type, whatever it holds. */
export function latestCustomData(customType: string): (manager: object) => Promise<unknown> {
  return sessionFold<unknown>({
    initial: () => undefined,
    add: (latest, entry) =>
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "type") === "custom" &&
      Reflect.get(entry, "customType") === customType
        ? Reflect.get(entry, "data")
        : latest,
  })
}

/** Answers the part's state for a session manager, or undefined when that manager offers no history read. */
export function sessionFold<S>(part: FoldPart<S>): (manager: object) => Promise<S | undefined> {
  const states = new WeakMap<object, { value: S }>()
  parts.push({
    start: (fold) => {
      states.set(fold, { value: part.initial() })
    },
    step: (fold, entry) => {
      const state = states.get(fold)
      if (state !== undefined) state.value = part.add(state.value, entry)
    },
  })
  return async (manager) => {
    const reduceHistory: unknown = Reflect.get(manager, "reduceHistory")
    if (typeof reduceHistory === "function") {
      const fold: unknown = await Reflect.apply(reduceHistory, manager, [sharedFold])
      const state = typeof fold === "object" && fold !== null ? states.get(fold) : undefined
      if (state !== undefined) return state.value
    }
    const getEntries: unknown = Reflect.get(manager, "getEntries")
    if (typeof getEntries !== "function") return undefined
    const entries: unknown = await Reflect.apply(getEntries, manager, [{ withoutImages: true }])
    return Array.isArray(entries) ? entries.reduce(part.add, part.initial()) : undefined
  }
}
