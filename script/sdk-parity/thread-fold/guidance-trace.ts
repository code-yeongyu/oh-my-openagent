import { join } from "node:path"
import { REPO_ROOT } from "../registry"
import type { ThreadToolSurfaceOptions } from "../../../packages/omo-senpi/src/components/thread/tools/ports"
import { SCENARIOS } from "../scenarios"
import type { GuidanceTrace } from "./vocabulary-outcome"

/** A real registered tool must refuse the bad field before it even reads a host, store or remote port. */
export async function guidanceTraces(tree = REPO_ROOT) {
  const { createThreadTools } = (await import(
    join(tree, "packages/omo-senpi/src/components/thread/tools.ts")
  )) as typeof import("../../../packages/omo-senpi/src/components/thread/tools")
  const traces: GuidanceTrace[] = []
  const ids = new Set([
    "unknown-field-thread_create",
    "unknown-field-thread_handoff",
    "unknown-field-thread_read",
    "unknown-field-thread_send",
    "unknown-field-thread_set_reasoning",
  ])
  for (const s of SCENARIOS) {
    if (s.surface !== "tool" || !ids.has(s.id)) continue
    const ports: string[] = []
    const unreachable = (name: string) =>
      new Proxy(
        {},
        {
          get: (_t, p) => {
            ports.push(name + "." + String(p))
            throw Error("refusal reached " + name)
          },
        },
      )
    const options = {
      host: unreachable("host"),
      remote: unreachable("remote"),
      store: unreachable("store"),
      stateDirectory: "/unused",
      callerSessionId: () => "fixture",
      callerWorkspaceRoot: () => "/fixture",
    } as unknown as ThreadToolSurfaceOptions
    const tool = createThreadTools(options).find((t) => t.name === s.tool)
    if (!tool) throw Error(s.id)
    const raw = await tool.execute(s.id, s.args, undefined, undefined, {} as Parameters<typeof tool.execute>[4])
    traces.push({ id: s.id, input: s.args, answer: Reflect.get(Reflect.get(raw, "details"), "result"), ports })
  }
  return traces
}
