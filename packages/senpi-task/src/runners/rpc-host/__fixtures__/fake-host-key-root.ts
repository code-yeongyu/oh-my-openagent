import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The engine host's launch key, mirrored for the fake host (senpi `RpcPublicEndpoint`): each listener publishes
 * `<key root>/rpc/keys/<launch id>` as `{ version: 1, launch_id, key }` and removes it when it closes. A client proves
 * the host by reading that record under the key root it was given, so every client of a fake host names
 * `host.keyRoot`. The engine refuses a key directory that is not 0700 or a record that is not 0600 on POSIX.
 */
export interface FakeHostLaunchKey {
  readonly launchId: string
  readonly key: Buffer
  remove(): void
}

/** A client whose socket no host listens on never reads a key; it names this root, which holds no record. */
export const NO_HOST_KEY_ROOT = "/nonexistent/omo-no-host-key-root"

export function createFakeHostKeyRoot(root: string): string {
  mkdirSync(join(root, "rpc", "keys"), { recursive: true, mode: 0o700 })
  return root
}

export function publishLaunchKey(root: string): FakeHostLaunchKey {
  const launchId = randomUUID()
  const key = randomBytes(32)
  const record = join(root, "rpc", "keys", launchId)
  writeFileSync(record, JSON.stringify({ version: 1, launch_id: launchId, key: key.toString("hex") }), {
    mode: 0o600,
    flag: "wx",
  })
  return { launchId, key, remove: () => rmSync(record, { force: true }) }
}
