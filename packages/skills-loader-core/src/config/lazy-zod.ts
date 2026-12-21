import { createRequire } from "node:module"
import type * as ZodNS from "zod"

const LAZY_UNWRAP = Symbol.for("omo.configCore.unwrapLazySchema")
const requireFromHere = createRequire(import.meta.url)
let cachedZod: typeof ZodNS | undefined

export function loadZod(): typeof ZodNS {
  if (cachedZod === undefined) {
    cachedZod = (typeof require === "function" ? require("zod") : requireFromHere("zod")) as typeof ZodNS
  }
  return cachedZod
}

export function createLazyZodSchema<T extends object>(factory: () => T): T {
  let instance: T | undefined
  const resolve = (): T => {
    if (instance === undefined) instance = factory()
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
      const d = Reflect.getOwnPropertyDescriptor(resolve(), prop)
      return d ? { ...d, configurable: true } : undefined
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve())
    },
  })
}
