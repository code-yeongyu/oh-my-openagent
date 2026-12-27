const LAZY_UNWRAP = Symbol.for("omo.configCore.unwrapLazySchema")

type LazyTagged<T extends object> = T & { readonly [LAZY_UNWRAP]?: () => T }

/**
 * Unwraps a lazy schema proxy into its underlying Zod schema instance so identity-keyed
 * registries (such as Zod v4 `toJSONSchema`'s `seen` map) always observe the concrete object.
 */
export function unwrapLazySchema<T extends object>(schema: T): T {
  const getter = (schema as LazyTagged<T>)[LAZY_UNWRAP]
  return typeof getter === "function" ? getter() : schema
}

/**
 * Defers Zod schema construction until first property/method access at runtime.
 */
export function createLazySchema<T extends object>(factory: () => T): T {
  let instance: T | undefined
  const resolve = (): T => {
    if (instance === undefined) {
      instance = factory()
    }
    return instance
  }
  const target: object = {}
  return new Proxy(target as T, {
    get(_t, prop) {
      if (prop === LAZY_UNWRAP) return resolve
      const real = resolve()
      const value = Reflect.get(real, prop, real)
      return typeof value === "function" ? value.bind(real) : value
    },
    has(_t, prop) {
      return prop === LAZY_UNWRAP || Reflect.has(resolve(), prop)
    },
    ownKeys() {
      return Reflect.ownKeys(resolve())
    },
    getOwnPropertyDescriptor(_t, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(resolve(), prop)
      return desc ? { ...desc, configurable: true } : undefined
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve())
    },
  })
}
