import {
  callHelper,
  type HelperCall,
  type HelperLease,
  HelperProtocolError,
  type HelperReply,
  type HelperSpawner,
  spawnDetachedHelper,
} from "./client"
import { locateHelper } from "./location"
import { checkPinnedPath, type PinResult, pinVerifiedCopy } from "./pin"
import { processSignatureChecker, type SignatureVerdict } from "./signature"
import { KeychainHelperUnderTestPreload, underTestRun } from "./test-preload"

export type HelperAccess =
  | {
      readonly kind: "ready"
      readonly path: string
      readonly call: (call: HelperCall, lease?: HelperLease) => Promise<HelperReply>
    }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly rejected: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string }

/**
 * The only way the store reaches a helper process. The located copy is pinned (copied into the user's private
 * directory and verified there), and the pinned copy is checked again before EVERY spawn through the process's one
 * checker. So an unsigned, ad-hoc-signed or tampered file is never executed: not at resolution, not after a later
 * swap at the original path (never spawned), and not after a change to the pinned copy (refused). Under the test
 * preload a port that brings no fake spawner is refused before anything is located, pinned, verified or spawned.
 */
export async function resolveHelperAccess(
  candidates: readonly string[],
  options: {
    /** The port this access serves, named in the refusal a test preload gives it. */
    readonly port: string
    readonly verify?: (path: string) => Promise<SignatureVerdict>
    readonly spawn?: HelperSpawner
    readonly pin?: (source: string, verify: (path: string) => Promise<SignatureVerdict>) => Promise<PinResult>
  },
): Promise<HelperAccess> {
  if (underTestRun() && (options.spawn === undefined || options.spawn === spawnDetachedHelper))
    throw new KeychainHelperUnderTestPreload(options.port)
  const verify = options.verify ?? processSignatureChecker()
  let source: string
  let pin: PinResult
  try {
    const location = await locateHelper(candidates, verify)
    if (location.kind !== "found") return location
    source = location.path
    pin = await (options.pin ?? pinVerifiedCopy)(source, verify)
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  }
  if (pin.kind === "invalid") return { kind: "invalid", rejected: [source] }
  if (pin.kind === "unavailable") return { kind: "unavailable", reason: pin.reason }
  const pinned = pin.path
  const spawn = options.spawn ?? spawnDetachedHelper
  return {
    kind: "ready",
    path: pinned,
    call: async (call, lease) => {
      let verdict: SignatureVerdict
      try {
        if (!options.pin || options.pin === pinVerifiedCopy) await checkPinnedPath(pinned)
        verdict = await verify(pinned)
      } catch (error) {
        throw new HelperProtocolError(
          `OmO's keychain helper could not be checked before it ran: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (verdict !== "valid")
        throw new HelperProtocolError(
          "OmO's keychain helper changed on disk and failed its signature check; it was not run.",
        )
      return callHelper(pinned, call, { spawn, ...(lease === undefined ? {} : { lease }) })
    },
  }
}
