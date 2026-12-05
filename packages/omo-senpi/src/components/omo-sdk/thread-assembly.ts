import { connectorCreateGate } from "./root/agent-gate"
import { userInfo } from "node:os"

import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import type { OmoPrincipal, OmoSdkRoot } from "./contract"
import type { OmoSdkOptions } from "./options"
import { assembleRoot } from "./root/assemble"
import { boundaryRefusals } from "./root/authority"
import type { RuntimeFileLoaders } from "./root/runtime-file"
import { threadsNamespace } from "./root/threads"
import type { RootRemoteSource } from "../thread/remote/root-remote"
import { processAccountId } from "../process-account"
import { rootPrincipal } from "./root-principal"

// The thread half of the root, on its own: what the standalone thread SDK runtime (plugin/runtime/thread-sdk) reaches.
// It imports no other namespace's core, so that bundle inlines what it did before the root existed.

export function threadsServing(
  options: OmoSdkOptions,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  principal: OmoPrincipal,
  checkModuleUrl = true,
  { loadThreadsRuntime }: RuntimeFileLoaders = {},
  remoteSource?: RootRemoteSource,
) {
  const ports = options.ports ?? {}
  const threads =
    ports.remote !== undefined || remoteSource === undefined ? options.threads : { ...options.threads, remoteSource }
  return threadsNamespace({
    agentDir: options.agentDir ?? resolveAgentHome({ env }),
    cwd,
    uid: options.uid ?? processAccountId(),
    user: options.user ?? userInfo().username,
    env,
    principal,
    checkModuleUrl,
    ...(loadThreadsRuntime === undefined ? {} : { loadThreadsRuntime }),
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    ...(threads === undefined ? {} : { threads }),
    ports: {
      ...(ports.caller === undefined ? {} : { caller: ports.caller }),
      ...(ports.remoteTimers === undefined ? {} : { remoteTimers: ports.remoteTimers }),
      ...(ports.host === undefined ? {} : { host: ports.host }),
      ...(ports.store === undefined ? {} : { store: ports.store }),
      ...(ports.remote === undefined ? {} : { remote: ports.remote }),
      ...(ports.now === undefined ? {} : { now: ports.now }),
      ...(ports.onUnexpected === undefined ? {} : { onUnexpected: ports.onUnexpected }),
    },
  })
}

/** What only the compatibility facades reach besides the root: the thread facade's release of a row it located, and its
 * hand-over, metadata and backlog controls. */
export type FacadeInternals = Pick<
  ReturnType<typeof threadsNamespace>,
  "releaseLocated" | "handOver" | "setMetadata" | "backlog"
>

/**
 * The root the thread facade is a projection of: the threads namespace with every other call answering not_implemented,
 * and the facade's internal member. The public entries export neither this function nor its answer.
 */
export function assembleThreadFacade(options: OmoSdkOptions): { readonly root: OmoSdkRoot } & FacadeInternals {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const principal = rootPrincipal(options)
  const threads = threadsServing(options, env, cwd, principal, false)
  const root = assembleRoot(
    [threads],
    {},
    { env, cwd, principal },
    boundaryRefusals(principal, options),
    connectorCreateGate(principal, options.ports?.remote?.permissionPreset),
  )
  return {
    root,
    releaseLocated: threads.releaseLocated,
    handOver: threads.handOver,
    setMetadata: threads.setMetadata,
    backlog: threads.backlog,
  }
}
