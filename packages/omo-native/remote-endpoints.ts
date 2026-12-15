import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import type { RemoteCommandDependencies } from "./remote-local"
import { REMOTE_EXIT } from "./remote-exit"
import { isHelpFlag, verbUsage } from "./remote-usage"

/** A local registration belongs to this service, independently of whether its account is currently signed in. */
export async function runEndpointVerb(
  dependencies: RemoteCommandDependencies,
  args: readonly string[],
): Promise<number> {
  if (args.some(isHelpFlag)) {
    dependencies.output(verbUsage("endpoints"))
    return REMOTE_EXIT.ok
  }
  const json = args.includes("--json")
  const force = args.includes("--force")
  const words = args.filter((arg) => arg !== "--json" && arg !== "--force")
  if (
    (words.length !== 0 && (words.length !== 2 || words[0] !== "forget")) ||
    (words.length === 0 && force) ||
    words.some((word) => word.startsWith("-"))
  ) {
    dependencies.error(verbUsage("endpoints"))
    return REMOTE_EXIT.usage
  }
  const { createOmoSdk } = await import("./sdk.ts")
  const sdk = createOmoSdk({ env: { ...process.env, OMO_DEVICE_SERVICE_STATE_DIR: dependencies.stateDir } })
  try {
    const agentDir = words[1]
    const answer =
      agentDir === undefined
        ? await sdk.deviceService.endpoints()
        : await sdk.deviceService.unregisterEndpoint({ agentDir, force })
    if (json) dependencies.output(JSON.stringify(answer))
    if (answer.kind === "error") {
      if (!json) {
        dependencies.error(escapeForDisplay(`${answer.error.code}: ${answer.error.message}`))
        dependencies.error(escapeForDisplay(answer.error.next_action))
      }
      return answer.error.code === "device_service_unavailable" ? REMOTE_EXIT.unavailable : REMOTE_EXIT.failed
    }
    if (!json) {
      if (Array.isArray(answer.value)) {
        for (const dir of answer.value) dependencies.output(escapeForDisplay(dir))
      } else {
        dependencies.output("Endpoint registration withdrawn.")
      }
    }
    return REMOTE_EXIT.ok
  } finally {
    sdk.close()
  }
}
