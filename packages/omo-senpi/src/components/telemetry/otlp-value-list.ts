import { KNOWN_PROVIDERS } from "./model-vocabulary"

const PROVIDER_KINDS: ReadonlySet<string> = new Set([...KNOWN_PROVIDERS, "custom"])
const COUNT = /^(0|[1-9][0-9]{0,6})(_plus)?$/u
const MAX_ITEMS = 64

/** Wire keys that carry a comma list of provider kinds; true when each item is kind:count. */
const LIST_WIRE_KEYS: Readonly<Record<string, boolean>> = {
  "omo.providers": false,
  "omo.connected_account_count": true,
}

export const isValueListWireKey = (wire: string): boolean => Object.hasOwn(LIST_WIRE_KEYS, wire)

/**
 * The collector's value-list shape, applied before anything leaves the machine: only shipped provider kinds (and
 * well-formed counts) are kept, each kind once; undefined when nothing known is left, so the attribute is left out.
 */
export function knownValueList(wire: string, raw: string): string | undefined {
  const counted = LIST_WIRE_KEYS[wire] === true
  const seen = new Set<string>()
  const kept: string[] = []
  for (const item of raw.split(",")) {
    const [name = "", count, extra] = item.trim().split(":")
    if (!PROVIDER_KINDS.has(name) || seen.has(name) || extra !== undefined) continue
    if (counted ? count === undefined || !COUNT.test(count) : count !== undefined) continue
    seen.add(name)
    kept.push(counted ? `${name}:${count}` : name)
    if (kept.length === MAX_ITEMS) break
  }
  return kept.length === 0 ? undefined : kept.join(",")
}
