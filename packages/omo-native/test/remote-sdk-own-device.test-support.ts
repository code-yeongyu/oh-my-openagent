import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ContractHost } from "../../senpi-task/src/runners/rpc-host/testing/contract-host"
import { cleanup, freshStateDir } from "../../device-service-core/test/local-api/support.ts"
import { handleOf, openRemote, type OpenRemoteOptions, type Remote, type RemoteFailure } from "../remote-sdk.ts"

const clients: Remote[] = []
export async function closeClients() {
  for (const client of clients.splice(0)) client.close()
  await cleanup()
}
export const openClient = (engine: OpenRemoteOptions["engine"], stateDir = freshStateDir()) => {
  const remote = openRemote({ stateDir, engine })
  clients.push(remote)
  return remote
}
export const clientOn = (host: ContractHost, stateDir?: string) =>
  openClient({ agentDir: host.root, socket: host.socket }, stateDir)
export const valueOf = async <T>(
  outcome: Promise<{ readonly kind: "ok"; readonly value: T } | RemoteFailure>,
): Promise<T> => {
  const settled = await outcome
  if (settled.kind !== "ok") throw new Error(JSON.stringify(settled))
  return settled.value
}
export const local = handleOf("local", "dur-selected")
export function publish(root: string, socket: string, endpoint_kind = "rpc_host") {
  const registry = join(root, "rpc-host-daemon")
  const dir = join(registry, createHash("sha256").update(socket).digest("hex").slice(0, 16))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(registry, "layout.json"), '{"layout":2}')
  writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ socket, endpoint_kind }))
}
