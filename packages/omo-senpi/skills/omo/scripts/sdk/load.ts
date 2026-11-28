import type { OmoSdkPort } from "./ports.ts"

export type OmoEnv = Readonly<Record<string, string | undefined>>

export class OmoBindError extends Error {
  readonly code: "sdk_shape"
  readonly next_action: string

  constructor(message: string, nextAction: string) {
    super(message)
    this.name = "OmoBindError"
    this.code = "sdk_shape"
    this.next_action = nextAction
  }
}

type Fields = Readonly<Record<string, unknown>>

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const CONFIG_CALLS = ["status", "explain", "check", "modelSwaps", "edit", "revert"] as const

function isSdk(value: unknown): value is OmoSdkPort {
  if (!isFields(value)) return false
  const config = value["config"]
  return isFields(config) && CONFIG_CALLS.every((call) => typeof config[call] === "function")
}

const NEXT_ACTION =
  "in an omo session's eval cell, import sdk.js from OMO_SDK_ROOT and pass that module; update omo if it still fails"

/**
 * The omo SDK from the module the cell imported:
 * `loadOmoSdk(await import(\`${env("OMO_SDK_ROOT")}/sdk.js\`), env())`. The cell does the import so the skill holds
 * no non-literal import(). `env` decides which user configuration is read; `cwd` is the project directory and
 * defaults to the process's own.
 */
export function loadOmoSdk(sdkModule: unknown, env: OmoEnv, cwd?: string): OmoSdkPort {
  const create = isFields(sdkModule) ? sdkModule["createOmoSdk"] : undefined
  if (typeof create !== "function")
    throw new OmoBindError("the module passed in does not export createOmoSdk", NEXT_ACTION)
  const sdk: unknown = create(cwd === undefined ? { env } : { env, cwd })
  if (!isSdk(sdk)) throw new OmoBindError("createOmoSdk answered an SDK without the config calls", NEXT_ACTION)
  return sdk
}
