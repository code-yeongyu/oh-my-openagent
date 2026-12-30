import { resolveCallerDurableId } from "../resolution"
import { hostView } from "../../tools/internals"
import { type ThreadToolSurfaceOptions } from "../../tools/ports"

export async function sessionCaller(options: ThreadToolSurfaceOptions, runtimeId: string): Promise<string | undefined> {
  await options.ensureHost?.()
  return resolveCallerDurableId(options, await hostView(options, { offline: true }), runtimeId)
}
