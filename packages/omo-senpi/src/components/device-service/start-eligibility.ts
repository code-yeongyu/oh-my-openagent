import { isAbsolute } from "node:path"
import { isHostWarmupSession, readSessionRole } from "@oh-my-opencode/senpi-task"
import { OMO_SENPI_TASK_RPC_CHILD } from "@oh-my-opencode/senpi-task/rpc-spawn"

import type { SenpiExtensionAPI } from "../../extension/types"
import { launchCarriedPrivateTable } from "../memory/desktop-sync/launchClassification"
import type { TermsDialog } from "./terms-dialog"

type Env = Readonly<Record<string, string | undefined>>

export const isCi = (env: Env): boolean => {
  const ci = env.CI?.trim().toLowerCase()
  return ci !== undefined && ci !== "" && ci !== "0" && ci !== "false"
}

export const skipsDeviceService = (env: Env): boolean => isCi(env) || env[OMO_SENPI_TASK_RPC_CHILD] === "1"

export const absolutePath = (value: unknown): value is string => typeof value === "string" && isAbsolute(value)

const termsStarted = Symbol.for("omo.account.terms-notice")

/** Claim the first attended terminal before deferral. A switch cannot transfer an unanswered question. */
export function claimTermsDialog(
  pi: SenpiExtensionAPI,
  env: Env,
  payload: unknown,
  eventCtx: unknown,
): TermsDialog | undefined {
  const start = payload as { attended?: boolean; sizesOnly?: boolean } | undefined
  const ui = (eventCtx as { ui?: TermsDialog["ui"] } | undefined)?.ui
  if (
    Reflect.has(globalThis, termsStarted) ||
    pi.sessionKind !== "interactive" ||
    start?.attended === false ||
    start?.sizesOnly ||
    typeof ui?.custom !== "function" ||
    typeof ui.notify !== "function" ||
    env.OMO_NATIVE_SURFACE === "desktop" ||
    launchCarriedPrivateTable() ||
    isHostWarmupSession(pi) ||
    readSessionRole(pi, env) !== undefined
  )
    return undefined
  Reflect.set(globalThis, termsStarted, true)
  return { ui, context: eventCtx as TermsDialog["context"], controller: new AbortController() }
}
