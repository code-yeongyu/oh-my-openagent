import { createLazyRemoteSurface, type RemoteSender } from "../../remote/lazy"
import type { AliasRegistry, HolderMemory, RemoteThreadSurface, SessionProjector } from "./ports"

/** The agent dir's holder memory (#15277), from the thread client sidecar on first use, so `omo.js` carries none of it. */
function agentHolderMemory(env: SignIn["env"], log?: (line: string) => void): HolderMemory {
  let memory: Promise<HolderMemory> | undefined
  const open = () =>
    (memory ??= import("#omo-thread-client-runtime").then((runtime) => runtime.agentHolderMemory(env, log)))
  return { load: async () => (await open()).load(), save: (rows) => void open().then((opened) => opened.save(rows)) }
}

type SignIn = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly log?: (line: string) => void
}

/** The account's alias registry over the CLI sign-in, from the thread client and device-account sidecars. */
async function loadServiceAliasRegistry(signIn: SignIn): Promise<AliasRegistry> {
  const [{ createServiceAliasRegistry }, { cliServiceAccess }] = await Promise.all([
    import("#omo-thread-client-runtime"),
    import("#omo-device-account-runtime"),
  ])
  return createServiceAliasRegistry(cliServiceAccess(signIn))
}

/**
 * The remote surface every launch builds (on by default): the device-service client and the alias registry client ship
 * in the thread client sidecar (`#omo-thread-client-runtime`), the CLI sign-in in the device-account sidecar
 * (`#omo-device-account-runtime`), and both load on first use, so `omo.js` carries none of them.
 */
export function createDefaultRemoteSurface(options: {
  readonly version: string
  readonly sender: RemoteSender
  readonly log?: (line: string) => void
  readonly permissionPreset?: () => string | undefined
  /** The engine's own projector (`senpi-projector.ts`), passed in so this module, which the thread SDK also imports, loads no senpi. */
  readonly loadProjector?: () => Promise<SessionProjector>
}): RemoteThreadSurface {
  const surface = createLazyRemoteSurface({
    version: options.version,
    sender: options.sender,
    loadRuntime: () => import("#omo-thread-client-runtime"),
    loadAliasRegistry: () =>
      loadServiceAliasRegistry({
        env: process.env,
        cwd: process.cwd(),
        ...(options.log === undefined ? {} : { log: options.log }),
      }),
    ...(options.permissionPreset === undefined ? {} : { permissionPreset: options.permissionPreset }),
    ...(options.loadProjector === undefined ? {} : { loadProjector: options.loadProjector }),
  })
  return { ...surface, lastHolders: agentHolderMemory(process.env, options.log) }
}

/**
 * The account surface of a thread SDK whose caller passed none (#14616): this device's device service and the account's
 * alias registry, each loaded from the plugin's sidecars on its first use, so a script that only reads this device's
 * threads loads neither. Without it a script saw only its own daemon and read another device's live thread as not_found.
 */
export function createAccountRemoteSurface(
  options: SignIn & { readonly version: string; readonly sender: RemoteSender },
): RemoteThreadSurface {
  const { version, sender, ...signIn } = options
  const surface = createLazyRemoteSurface({
    version,
    sender,
    loadRuntime: () => import("#omo-thread-client-runtime"),
    loadAliasRegistry: () => loadServiceAliasRegistry(signIn),
  })
  return { ...surface, lastHolders: agentHolderMemory(signIn.env, signIn.log) }
}
