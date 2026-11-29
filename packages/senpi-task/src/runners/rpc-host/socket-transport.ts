import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { win32 } from "node:path"

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\senpi-rpc-"
const WINDOWS_SECRET_BYTES = 32

/**
 * How a client reaches an engine endpoint: the socket path itself, or on win32 the pipe named from `<endpoint>.secret`.
 * Undefined when that record is missing or cannot be read whole.
 */
export async function resolveRpcSocketTransport(
  endpoint: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly address: string; readonly secret?: Buffer } | undefined> {
  if (platform !== "win32") return { address: endpoint }
  let secret: Buffer
  try {
    secret = await readFile(`${endpoint}.secret`)
  } catch {
    return undefined
  }
  if (secret.length !== WINDOWS_SECRET_BYTES) return undefined
  const canonical = win32.normalize(endpoint).toLowerCase()
  const name = createHash("sha256")
    .update(Buffer.concat([Buffer.from(canonical, "utf8"), secret]))
    .digest("hex")
    .slice(0, 32)
  return { address: `${WINDOWS_PIPE_PREFIX}${name}`, secret }
}
