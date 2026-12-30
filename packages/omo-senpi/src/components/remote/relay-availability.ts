import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { failed, THREAD_CLIENT_UNAVAILABLE_TEXT } from "../thread/errors"
import { loadRefusalTexts } from "../thread/refusal-texts"
import type { RemoteThreadSurface } from "../thread/remote/ports"
import { remoteAvailable } from "../thread/remote/remote-ops"

/**
 * The relay-first check every `omo remote` session verb and attach answers before it resolves anything (#14305 delta
 * review H1): a device service that is off, signed out, not set up or on a plan without the relay is device_unavailable
 * (relay_requires_paid_plan) naming its state. Only a connected relay needs the thread client. The typed address
 * resolver can render a refusal before the first sessions.* call gets a chance to load its templates (#17333).
 */
export async function relayUnavailable(
  surface: RemoteThreadSurface,
  packageRoot?: string,
): ReturnType<typeof remoteAvailable> {
  const unavailable = await remoteAvailable(surface)
  if (unavailable !== undefined) return unavailable
  try {
    // A compiled launcher has no package import map inside $bunfs. Use the sidecar it provisioned on disk.
    await loadRefusalTexts(
      packageRoot === undefined
        ? undefined
        : pathToFileURL(join(packageRoot, "plugin/extensions/omo-thread-client.js")).href,
    )
    return undefined
  } catch {
    return failed("internal_error", THREAD_CLIENT_UNAVAILABLE_TEXT.message, THREAD_CLIENT_UNAVAILABLE_TEXT.next_action)
  }
}
