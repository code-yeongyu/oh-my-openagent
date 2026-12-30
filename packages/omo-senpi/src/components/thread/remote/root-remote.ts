import type { AccountAccess } from "../../omo-sdk/access"
import { createLazyRemoteSurface, type RemoteSender } from "../../remote/lazy"
import type { RemoteThreadSurface } from "./ports"

/**
 * What the SDK root hands its thread core so the core reaches the account's other devices when the caller passed no
 * remote port (#15689): the client version, the root's own account access (origin and signed-in session) and the root's
 * device-service state dir rule (root/shipped.ts rootStateDir), the one deviceService.status and devices.list read.
 */
export type RootRemoteSource = {
  readonly version: string
  readonly origin: string
  readonly signedIn: AccountAccess["signedIn"]
  readonly stateDir: () => string | undefined
}

/**
 * The SDK root's remote surface: the device-service client and the alias registry from the thread client sidecar
 * (`#omo-thread-client-runtime`), loaded on first use, the client connected to the service under the root's state dir
 * and never to this process's own, the registry signed in through the root's account access. A root whose environment
 * names no device service gets none, so a call that needs another device answers device_service_unavailable.
 */
export function createRootRemoteSurface(
  source: RootRemoteSource,
  sender: RemoteSender,
): RemoteThreadSurface | undefined {
  const stateDir = source.stateDir()
  if (stateDir === undefined) return undefined
  const runtime = () => import("#omo-thread-client-runtime")
  return createLazyRemoteSurface({
    version: source.version,
    sender,
    loadRuntime: async () => {
      const { remoteSessionsPort, remoteClient } = await runtime()
      return { remoteSessionsPort, remoteClient: (version, from) => remoteClient(version, from, { stateDir }) }
    },
    loadAliasRegistry: async () =>
      (await runtime()).createServiceAliasRegistry({
        origin: source.origin,
        accessToken: async () => {
          const token = await source.signedIn(({ session }) => session.accessToken())
          if (token.kind === "error") throw new Error(token.error.message)
          return token.value
        },
      }),
  })
}
