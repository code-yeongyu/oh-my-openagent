import { refuseCallerOptions } from "./assembly"
import type { PublicOmoSdkOptions } from "./options"

const PUBLIC_KEYS = [
  "api",
  "accounts",
  "env",
  "cwd",
  "agentDir",
  "uid",
  "user",
  "threads",
  "home",
  "endpoint",
] as const satisfies readonly (keyof PublicOmoSdkOptions)[]

// Every public option is in the allowlist: a key added to the public options and not here fails to compile.
type Unlisted = Exclude<keyof PublicOmoSdkOptions, (typeof PUBLIC_KEYS)[number]>
const everyKeyListed: [Unlisted] extends [never] ? true : never = true

type WritableOptions = { -readonly [K in keyof PublicOmoSdkOptions]?: PublicOmoSdkOptions[K] }

function copy<K extends keyof PublicOmoSdkOptions>(into: WritableOptions, from: PublicOmoSdkOptions, key: K): void {
  into[key] = from[key]
}

/**
 * The options a public entry assembles from (security design 3, 4.2): a caller's own cores, ports or principal are
 * refused, and a fresh plain object takes only the public keys the caller holds as its own enumerable data, so nothing
 * inherited, no accessor and no other key a proxy answers for reaches the assembler.
 */
export function publicOptions(options: PublicOmoSdkOptions): PublicOmoSdkOptions {
  refuseCallerOptions(options)
  const picked: WritableOptions = {}
  for (const key of PUBLIC_KEYS) {
    const own = Object.getOwnPropertyDescriptor(options, key)
    if (everyKeyListed && own?.enumerable === true && "value" in own && own.value !== undefined)
      copy(picked, options, key)
  }
  return picked
}
