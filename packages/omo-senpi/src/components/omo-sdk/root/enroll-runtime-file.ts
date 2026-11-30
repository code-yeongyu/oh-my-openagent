import type { OmoFailure, OmoValue } from "../contract"
import type { EnrollTarget, SshDestination } from "../enroll"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

// The enroll body (enrollDevice, defaultEnrollPorts, the ssh adapter) and devices.revoke's serving are their own lazily
// loaded runtime file, so the root keeps only their declarations and this loader; the file loads on the first enroll,
// revoke or sshTarget call.

export type EnrollRuntime = Pick<
  RuntimeFileExports["enroll"],
  "enrollDevice" | "defaultEnrollPorts" | "sshTarget" | "devicesRevoke"
>

function checkEnroll(file: Readonly<Record<string, unknown>>): EnrollRuntime | string {
  if (typeof file.enrollDevice !== "function") return "it has no enrollDevice function"
  if (typeof file.defaultEnrollPorts !== "function") return "it has no defaultEnrollPorts function"
  if (typeof file.sshTarget !== "function") return "it has no sshTarget function"
  if (typeof file.devicesRevoke !== "function") return "it has no devicesRevoke function"
  return file as unknown as EnrollRuntime
}

/** Loads the enroll runtime file once per caller; a file that cannot load or does not match answers the loader's refusal. */
export const enrollRuntime = (
  load: RuntimeFileLoaders["loadEnrollRuntime"],
  onUnexpected: UnexpectedPort | undefined,
): (() => Promise<EnrollRuntime | OmoFailure>) =>
  runtimeFileAccess("enroll", "enroll", load ?? (() => import("#omo-sdk-enroll-runtime")), checkEnroll, onUnexpected)[0]

let shared: (() => Promise<EnrollRuntime | OmoFailure>) | undefined

/**
 * A devices.enroll target that reaches the machine over the caller's own OpenSSH client, built in the enroll runtime
 * file on first use. A destination that is not a plain host, user, port or host key throws a TypeError, as the adapter
 * itself does.
 */
export async function sshTarget(destination: SshDestination): Promise<OmoValue<EnrollTarget>> {
  const loaded = await (shared ??= enrollRuntime(undefined, undefined))()
  return "kind" in loaded ? loaded : { kind: "ok", value: loaded.sshTarget(destination) }
}
